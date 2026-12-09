// ===========================================================================
// ArrDeck — Sonarr, Radarr, Lidarr, Prowlarr, Seerr (and Readarr, Bazarr,
// Jellyseerr) in one window.
//
// Layout: the window shows our title bar with a tab per app (titlebar.html).
// Each app's web UI runs in its own WebContentsView under it, with its own
// saved session (partition), so every app keeps its own sign-in between runs.
// Home (home.html) is a dashboard built from the apps' APIs. Settings open as
// an overlay view on top.
// ===========================================================================

const {
  app, BrowserWindow, WebContentsView, ipcMain, shell, session, nativeTheme, safeStorage, screen,
  Tray, Menu, Notification, dialog, webFrameMain, nativeImage,
} = require("electron");
const path = require("path");
const fs = require("fs");
const { APPS, STYLE_FOR_KIND, TYPES, CUSTOM_COLORS } = require("./apps");
const { fetchDashboard, isUp, queueAction, requestAction, searchMissing, fetchWanted, FULL_LIST } = require("./dashboard");
const createUpdater = require("./update");
const { findKeys } = require("./keyfinder");
const { findServerDir, serverStatus, runServer } = require("./server");

// ---- data folder -----------------------------------------------------------
// Fully portable: settings and sign-ins live in "ArrDeck-data" next to ArrDeck.exe
// (the single .exe unpacks itself to Temp and says where it really is in
// PORTABLE_EXECUTABLE_DIR). "--data-dir=<folder>" uses another folder (tests).
// Started with "electron ." while developing: the project's own ArrDeck-data.
const dataArg = process.argv.find((a) => a.startsWith("--data-dir="));
const exeHome = process.env.PORTABLE_EXECUTABLE_DIR
  || (app.isPackaged ? path.dirname(process.execPath) : __dirname);
const DATA = dataArg ? path.resolve(dataArg.slice(11)) : path.join(exeHome, "ArrDeck-data");
app.setPath("userData", DATA);
app.setPath("sessionData", DATA);
app.setPath("crashDumps", path.join(DATA, "Crashpad"));
app.setPath("logs", path.join(DATA, "logs"));
const CONFIG_FILE = path.join(DATA, "config.json");

const DEFAULTS = {
  apps: {},              // id -> { on, url, path }
  keys: {},              // id -> { enc, v } (API keys, encrypted with Windows' DPAPI)
  zoom: {},              // id -> zoom level
  highContrast: true,    // the High contrast look inside the apps
  homeDays: 7,
  refreshSecs: 60,
  updateCheck: true,     // look for a new ArrDeck on GitHub now and then
  custom: [],            // apps you added: { id, name, url, type }
  order: [],             // your tab order (app ids)
  minimizeToTray: false, // minimise = into the tray instead of the taskbar
  closeToTray: false,    // ✕ = into the tray instead of quitting
  startWithWindows: false,
  startMenu: false,      // a Start menu entry (outside ArrDeck's folder, so opt-in)
  notifyDownloads: true, // "Downloaded: …" when something leaves the queue finished
  notifyHealth: true,    // new health warnings / errors, an app that stops answering
  notifyRequests: true,  // a new Seerr request waiting for approval
  keyDirs: [],           // extra folders to look for API keys in
  lastTab: "home",
  window: null,
};
function readConfig() {
  try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) }; } catch { return { ...DEFAULTS }; }
}
let config = readConfig();
// 1.5.17: minimise goes to the taskbar and ✕ quits, like any app (the tray was in the way: a
// pinned shortcut had to start ArrDeck again to get a tray-hidden window back). Once, for
// settings saved by older versions; the tray options can still be switched on in Settings.
if (!config.trayDefaults2) {
  config.minimizeToTray = false;
  config.closeToTray = false;
  config.trayDefaults2 = true;
}
let saveTimer = null;
function saveConfig(now = false) {
  clearTimeout(saveTimer);
  const write = () => {
    try {
      fs.mkdirSync(DATA, { recursive: true });
      fs.writeFileSync(CONFIG_FILE + ".tmp", JSON.stringify(config, null, 2));
      fs.renameSync(CONFIG_FILE + ".tmp", CONFIG_FILE);
    } catch (err) { console.error("config", err); }
  };
  if (now) write(); else saveTimer = setTimeout(write, 500);
}

// ArrDeck ignores the Windows theme. A Windows contrast theme would make Chromium swap
// every page colour for Windows' own ("forced colours"): switch that off for good, so
// ArrDeck's and the apps' own colours always show. (See also ignoreWindowsTheme.)
app.commandLine.appendSwitch("disable-blink-features", "ForcedColors");

// Look like plain Chrome: Google refuses sign-in in "embedded" browsers (it reads "Electron" in
// the browser id), as in PlexDeck.
app.userAgentFallback = app.userAgentFallback
  .replace(/\s*Electron\/\S+/, "")
  .replace(/\s*ArrDeck\/\S+/i, "");

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
// Windows app id (taskbar button, pinning, notifications). Windows remembers, per app id, which
// .exe the taskbar icon comes from — the first time it sees the id — and keeps showing a blank
// page once that file is gone. A portable app can run from anywhere (and test copies come and
// go), so each ArrDeck.exe location gets its own id: "Farathim.ArrDeck.<8 hex of its path>".
function appIdFor(exe) {
  if (!exe) return "Farathim.ArrDeck.dev";
  const h = require("crypto").createHash("sha1").update(path.resolve(exe).toLowerCase()).digest("hex").slice(0, 8);
  return `Farathim.ArrDeck.${h}`;
}
const APP_ID = appIdFor(app.isPackaged ? (process.env.PORTABLE_EXECUTABLE_FILE || process.execPath) : null);
const isOurAppId = (id) => typeof id === "string" && (/^Farathim\.ArrDeck(\.|$)/.test(id) || id === "com.farathim.arrdeck");
app.setAppUserModelId(APP_ID);
// Started by Windows at sign-in ("Start with Windows"): straight to the tray.
const startHidden = process.argv.includes("--hidden");
let isQuitting = false;

const ICON = path.join(__dirname, "build", "icon.ico");
const PRELOAD = path.join(__dirname, "preload.js");
const TITLE_H = 38;
const BG = "#000000";
const OWN = { preload: PRELOAD, contextIsolation: true, nodeIntegration: false, sandbox: true };

// ---- apps ------------------------------------------------------------------
// The built-in apps, then the ones you added yourself (config.custom: { id, name, url, type }).
function appList() {
  const custom = (config.custom || []).filter((c) => TYPES[c.type]).map((c, i) => ({
    id: c.id, name: c.name, url: c.url, kind: TYPES[c.type].kind, media: TYPES[c.type].media,
    on: true, color: CUSTOM_COLORS[i % CUSTOM_COLORS.length], custom: true, type: c.type,
  }));
  const list = APPS.concat(custom).map((a) => {
    const c = config.apps[a.id] || {};
    return {
      ...a, on: c.on ?? a.on, url: (c.url || a.url).replace(/\/+$/, ""), path: c.path || "",
      name: (c.name || "").trim() || a.name, defaultName: a.name,
    };
  });
  // Your order (Settings > Apps arrows, or drag a tab); apps not in it keep their place after.
  const order = config.order || [];
  const rank = (a) => { const i = order.indexOf(a.id); return i < 0 ? order.length + list.indexOf(a) : i; };
  return list.sort((a, b) => rank(a) - rank(b));
}
// Move a tab: before another one (dragging), or one place up / down (the arrows).
function moveApp(id, { before, dir } = {}) {
  const ids = appList().map((a) => a.id);
  const from = ids.indexOf(id);
  if (from < 0) return;
  ids.splice(from, 1);
  let to = from;
  if (dir) {
    // Skip the switched-off apps, so one click moves one tab.
    const all = appList();
    const on = (x) => (all.find((a) => a.id === x) || {}).on;
    to = from + (dir < 0 ? -1 : 0);
    if (dir < 0) { while (to > 0 && !on(ids[to])) to--; } else { while (to < ids.length && !on(ids[to])) to++; to++; }
    to = Math.max(0, Math.min(ids.length, to));
  } else if (before === null) to = ids.length;
  else if (ids.includes(before)) to = ids.indexOf(before);
  ids.splice(to, 0, id);
  config.order = ids;
  saveConfig();
}
function cleanUrl(u) {
  u = String(u || "").trim().replace(/\/+$/, "");
  if (!u) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u) && !/^https?:\/\//i.test(u)) return null;   // ftp://, file://…
  if (!/^https?:\/\//i.test(u)) u = "http://" + u;
  try { if (!new URL(u).hostname) return null; } catch { return null; }
  return u;
}
// Websites (AniList, Nyaa, a web page you added that isn't on this PC or your network) get a bar of
// their own under the title bar; they come after the apps (Ctrl+1…9, Ctrl+Tab, the tray menu).
function isLocalUrl(u) {
  try {
    const h = new URL(u).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return h === "localhost" || h === "::1" || !h.includes(".") || /\.(local|lan|home|internal)$/.test(h)
      || /^(127\.|10\.|192\.168\.|169\.254\.)/.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h);
  } catch { return true; }
}
const isSiteTab = (a) => !!a && (a.site || (a.custom && a.kind === "web" && !isLocalUrl(a.url)));
const enabledApps = () => {
  const on = appList().filter((a) => a.on);
  return on.filter((a) => !isSiteTab(a)).concat(on.filter(isSiteTab));
};
const SITES_H = 31;   // the websites' bar
const hasSiteTabs = () => enabledApps().some(isSiteTab);
const appById = (id) => appList().find((a) => a.id === id);
function setAppConfig(id, patch) {
  config.apps[id] = { ...(config.apps[id] || {}), ...patch };
  saveConfig();
}

function getKey(id) {
  const k = config.keys[id];
  if (!k) return "";
  try { return k.enc ? safeStorage.decryptString(Buffer.from(k.v, "base64")) : k.v; } catch { return ""; }
}
function setKey(id, key) {
  key = String(key || "").trim();
  if (!key) delete config.keys[id];
  else if (safeStorage.isEncryptionAvailable()) config.keys[id] = { enc: true, v: safeStorage.encryptString(key).toString("base64") };
  else config.keys[id] = { enc: false, v: key };
  saveConfig();
}

// ---- High contrast styles ---------------------------------------------------
// The .user.css files are Stylus user styles: drop the ==UserStyle== header and
// the @-moz-document wrapper, keep the rules.
function userStyleBody(text) {
  text = text.replace(/\/\*\s*==UserStyle==[\s\S]*?==\/UserStyle==\s*\*\//, "");
  const m = /@-moz-document[^{]*\{/.exec(text);
  if (!m) return text;
  return text.slice(m.index + m[0].length, text.lastIndexOf("}"));
}
const styleCache = {};
// An app's own style file (Cleanuparr's), else the one for its kind.
function styleFor(app) {
  const file = app.style || STYLE_FOR_KIND[app.kind];
  if (!file) return "";
  if (!(file in styleCache)) {
    try { styleCache[file] = userStyleBody(fs.readFileSync(path.join(__dirname, "themes", file), "utf8")); } catch { styleCache[file] = ""; }
  }
  return styleCache[file];
}
// Bits the shared style files don't cover yet (Seerr's eye button by the password box).
const EXTRA_STYLE = {
  seerr: ".input-action { background-color: #332b00 !important; border-color: #ffd700 !important; color: #ffd700 !important; }",
};
const NO_FORCED_COLORS = ":root, *, *::before, *::after { forced-color-adjust: none !important; }";

// ---- window & views ----------------------------------------------------------
let win = null;
let settingsView = null;
const views = new Map();   // id -> { view, app, loaded, failed, css: [], retry }
let active = null;
let dash = null;           // last dashboard result
let dashTimer = null;
const status = {};         // id -> "up" | "down" | "warn" | "error" | ""

const wc = (id = active) => (views.get(id) ? views.get(id).view.webContents : null);

// ---- keeping the tabs drawn ----------------------------------------------------
// After a long time minimised, a tab could come back black: its page process gone or hung, or its
// picture dropped and never drawn again. ArrDeck now notices and repairs that on its own, and writes
// what happened to ArrDeck-data\arrdeck.log (kept small).
const LOG_FILE = path.join(DATA, "arrdeck.log");
function logEvent(msg) {
  try {
    fs.mkdirSync(DATA, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 256 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + ".old");
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()}  ${msg}\n`);
  } catch {}
}
const onScreen = () => !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();

// A tab's page process died or hangs: start it again (now if it's showing, else when it's shown).
function watchView(entry, id) {
  const c = entry.view.webContents;
  c.on("render-process-gone", (_e, d) => {
    logEvent(`${id}: page process gone (${d.reason}, exit code ${d.exitCode})`);
    entry.dead = true;
    if (id === active && onScreen()) reviveView(id);
  });
  c.on("did-finish-load", () => { entry.loadedAt = Date.now(); });
  c.on("unresponsive", () => { if (!entry.hung) logEvent(`${id}: page not responding`); entry.hung = entry.hung || Date.now(); });
  c.on("responsive", () => { if (entry.hung) logEvent(`${id}: page responding again`); entry.hung = 0; });
}
function reviveView(id) {
  const entry = views.get(id);
  if (!entry) return;
  const c = entry.view.webContents;
  if (entry.hung && !entry.dead) { try { c.forcefullyCrashRenderer(); } catch {} }
  entry.dead = false; entry.hung = 0;
  logEvent(`${id}: reloading the tab`);
  if (entry.app) {
    const url = c.getURL();
    loadApp(entry, sameOrigin(url, entry.app.url) ? url : undefined);
  } else c.reload();
}
// Make the tab draw itself again: take it off the window and put it back (a new picture), and repaint.
function redraw(entry) {
  const b = entry.view.getBounds();
  win.contentView.removeChildView(entry.view);
  win.contentView.addChildView(entry.view);
  if (settingsView) win.contentView.addChildView(settingsView);   // keep on top
  entry.view.setBounds({ ...b, height: Math.max(0, b.height - 1) });
  entry.view.setBounds(b);
  entry.view.setVisible(true);
  try { entry.view.webContents.invalidate(); } catch {}
}
// Last resort, and what F5 does: a brand-new view for the tab, at the page it was on (what a restart of
// ArrDeck does for every tab). The sign-in stays: it lives in the tab's saved session, not in the view.
function rebuildView(id, auto = false) {
  const old = views.get(id);
  if (!old || !win) return;
  logEvent(`${id}: building the tab anew${auto ? "" : " (F5)"}`);
  const url = old.app ? old.view.webContents.getURL() : null;
  clearInterval(old.retry);
  win.contentView.removeChildView(old.view);
  views.delete(id);
  if (id === "home") createHomeView(); else createAppView(old.app);
  const entry = views.get(id);
  if (auto) entry.autoRebuilt = Date.now();
  if (settingsView) win.contentView.addChildView(settingsView);   // keep on top
  layout();
  entry.view.setVisible(id === active);
  if (entry.app && old.loaded) loadApp(entry, url && sameOrigin(url, entry.app.url) ? url : undefined);
  try { old.view.webContents.close(); } catch {}
  if (id === active && !settingsView) entry.view.webContents.focus();
}
// Is there anything on the tab's picture? (all one colour, or no picture at all = blank)
async function looksBlank(entry) {
  try {
    const img = await Promise.race([entry.view.webContents.capturePage(), new Promise((r) => setTimeout(() => r(null), 4000))]);
    if (!img || img.isEmpty()) return true;
    const small = img.resize({ width: 48 });
    const px = small.toBitmap();
    for (let i = 4; i < px.length; i += 4) {
      if (Math.abs(px[i] - px[0]) + Math.abs(px[i + 1] - px[1]) + Math.abs(px[i + 2] - px[2]) > 24) return false;
    }
    return true;
  } catch { return true; }
}
// Back on screen (restored, shown, focused): check the tab that shows.
let drawCheck = null;
function checkDrawn(why) {
  clearTimeout(drawCheck);
  drawCheck = setTimeout(async () => {
    if (!onScreen() || settingsView) return;
    const id = active, entry = views.get(id);
    if (!entry) return;
    const c = entry.view.webContents;
    if (entry.dead || c.isCrashed()) { logEvent(`${id}: found dead after ${why}`); return reviveView(id); }
    if (entry.hung && Date.now() - entry.hung > 5000) { logEvent(`${id}: found hanging after ${why}`); return reviveView(id); }
    if (/restore|show|graphics/.test(why)) {
      redraw(entry);
      if (win.isFocused() && !settingsView) c.focus();
    }
    // Only a page that has had time to draw (the apps paint a few seconds after loading), and at most
    // one automatic rebuild per tab every 2 minutes (F5 is always there).
    if (entry.failed || c.isLoading() || !entry.loadedAt || Date.now() - entry.loadedAt < 15000) return;
    if (entry.autoRebuilt && Date.now() - entry.autoRebuilt < 120000) return;
    await new Promise((r) => setTimeout(r, 700));
    if (id !== active || !onScreen() || !win.isFocused() || views.get(id) !== entry) return;
    if (await looksBlank(entry)) {
      logEvent(`${id}: blank after ${why}`);
      rebuildView(id, true);
    }
  }, 400);
}

// A thin border round the window (drawn by the title-bar page behind the views),
// none in full screen (F11).
const framed = () => !!win && !win.isFullScreen();
function layout() {
  if (!win) return;
  const { width, height } = win.getContentBounds();
  const top = win.isFullScreen() ? 0 : TITLE_H + (hasSiteTabs() ? SITES_H : 0);
  // Windows 11 draws its own 1-point window border over the outermost pixels (black with a
  // contrast theme), so ArrDeck's white line sits 1 point inside it and the apps 2 points in.
  const edge = framed() ? 2 : 0;
  // (the bottom 1 point more: at high display scaling the last pixels of a window get rounded off)
  const b = { x: edge, y: top, width: Math.max(0, width - 2 * edge), height: Math.max(0, height - top - edge - (edge ? 1 : 0)) };
  for (const v of views.values()) v.view.setBounds(b);
  if (settingsView) settingsView.setBounds(b);
}

function sameOrigin(a, b) {
  try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
}
// Plex sign-in (Seerr's "Sign in with Plex") opens plex.tv in a pop-up.
const isPlexAuth = (url) => /^https:\/\/([a-z0-9-]+\.)*plex\.tv(\/|$)/i.test(url);

function openExternal(url) {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
}

async function applyCss(entry) {
  const c = entry.view.webContents;
  for (const key of entry.css) c.removeInsertedCSS(key).catch(() => {});
  entry.css = [];
  if (!entry.app) return;   // Home styles itself
  const parts = [NO_FORCED_COLORS];
  if (entry.app.site) parts.push(":root { color-scheme: dark; }");   // websites: dark scrollbars and form controls
  const style = config.highContrast ? `${styleFor(entry.app)}\n${EXTRA_STYLE[entry.app.kind] || ""}` : "";
  if (style) {
    // The style as it is (it has the rules for html / body / :root), plus a copy with every rule
    // raised above the page's own: Seerr marks some colours !important with a class
    // (Tailwind's "!bg-gray-700/80"), which beats a plain "input { … !important }".
    parts.push(style, `:root:not(#arrdeck-boost) {\n${style}\n}`);
  }
  for (const css of parts) {
    try { entry.css.push(await c.insertCSS(css)); } catch {}
  }
}

// Ignore the Windows theme: dark mode, normal contrast and no forced (contrast theme) colours,
// whatever Windows is set to. Chromium's own page emulation does it per page and keeps it
// across navigations.
function ignoreWindowsTheme(c) {
  const emulate = (reattach) => {
    try {
      if (c.isDestroyed()) return;
      // After a page moves the window to a fresh process (Google's sign-in does, for security),
      // the old link still points at the old page: connect again to reach the new one.
      if (reattach && c.debugger.isAttached()) c.debugger.detach();
      if (!c.debugger.isAttached()) c.debugger.attach("1.3");
      c.debugger.sendCommand("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "dark" },
          { name: "forced-colors", value: "none" },
          { name: "prefers-contrast", value: "no-preference" },
        ],
      }).catch(() => {});
    } catch (err) { console.error("theme", err.message); }
  };
  emulate(false);
  c.on("did-navigate", () => emulate(true));
  c.on("dom-ready", () => emulate(false));   // once more when the page is there
}

// A sign-in pop-up (Seerr → Plex, and Plex → Google / Apple): no Windows theme (so pages that
// have a dark mode, like Google's, use it), Plex's pages in the dark look, sized to the screen —
// and the same for any pop-up it opens in turn.
function setupPopup(child) {
  const wc = child.webContents;
  ignoreWindowsTheme(wc);
  darkPlexPages(wc);
  wc.setWindowOpenHandler(() => ({
    action: "allow",
    overrideBrowserWindowOptions: { parent: child, ...popupBounds(), autoHideMenuBar: true, backgroundColor: BG, icon: ICON },
  }));
  wc.on("did-create-window", setupPopup);
  // Other sign-in pages (Google's…): shrink a little if they're taller than the window.
  wc.on("did-finish-load", async () => {
    if (isPlexPage(wc.getURL())) return;   // Plex's pages: their own 85%
    try {
      const [h, inner] = await wc.executeJavaScript("[document.documentElement.scrollHeight, innerHeight]");
      if (h > inner + 4) wc.setZoomFactor(Math.max(0.75, Math.floor((wc.getZoomFactor() * inner / h) * 100) / 100));
    } catch {}
  });
}
// A sign-in pop-up: 520 x up to 700 points, never taller than the screen, centred over ArrDeck.
function popupBounds() {
  const wa = screen.getDisplayMatching(win.getBounds()).workArea;
  const width = Math.min(520, wa.width - 40);
  const height = Math.min(700, wa.height - 40);
  const b = win.getBounds();
  const x = Math.round(Math.min(Math.max(b.x + (b.width - width) / 2, wa.x + 10), wa.x + wa.width - width - 10));
  const y = Math.round(Math.min(Math.max(b.y + (b.height - height) / 2, wa.y + 10), wa.y + wa.height - height - 10));
  return { x, y, width, height };
}
// Plex's sign-in page (Seerr's "Sign in with Plex") is white with a bright gold button and taller
// than a 300%-scaled screen. Dark High contrast look in every plex.tv frame (the form is in a
// frame; Plex's class names are scrambled, so this goes by element type), shown at 85% so it fits.
const PLEX_DARK_CSS = `
  html, body { background-color: #000 !important; color: #fff !important; }
  body * { background-color: transparent !important; color: #fff !important; border-color: #666 !important; }
  button, [role="button"] { background-color: #111 !important; color: #fff !important; border: 1px solid #fff !important; }
  button:hover, [role="button"]:hover { background-color: #333 !important; border-color: #ffd700 !important; }
  input, select, textarea { background-color: #111 !important; color: #fff !important; border: 1px solid #fff !important; }
  input::placeholder { color: #999 !important; }
  a { color: #ffd700 !important; }
  :focus-visible { outline: 2px solid #ffd700 !important; outline-offset: 2px; }
`;
const isPlexPage = (url) => /^https:\/\/([a-z0-9-]+\.)*plex\.tv\//i.test(url || "");
function darkPlexPages(wc) {
  const inject = `(() => { if (document.getElementById("arrdeck-dark")) return;
    const s = document.createElement("style"); s.id = "arrdeck-dark"; s.textContent = ${JSON.stringify(PLEX_DARK_CSS)};
    (document.head || document.documentElement).appendChild(s); })()`;
  const style = (frame) => { if (frame && isPlexPage(frame.url)) frame.executeJavaScript(inject).catch(() => {}); };
  wc.on("dom-ready", () => {
    style(wc.mainFrame);
    if (isPlexPage(wc.getURL())) wc.setZoomFactor(0.85);
  });
  wc.on("did-frame-finish-load", (_e, _isMain, processId, routingId) => {
    try { style(webFrameMain.fromId(processId, routingId)); } catch {}
  });
}

// Websites in their own dark look. AniList follows the system (ArrDeck tells every page "dark"); Nyaa keeps
// its choice in the page's storage: set to dark once, so switching it back to light (its moon button) sticks.
const SITE_DARK = {
  // Nyaa's own dark stylesheet sometimes never answers (the page then shows unstyled): after 4 s
  // without it, the same Bootstrap 3 dark theme (Darkly) from cdnjs stands in.
  "nyaa.si": `if (!localStorage.getItem("theme")) { localStorage.setItem("theme", "dark"); if (typeof setThemeDark === "function") setThemeDark(); }`,
  "anilist.co": `if (!localStorage.getItem("site-theme")) { localStorage.setItem("site-theme", "system"); }`,
};
// Nyaa's server sometimes never answers for some of its style files, and the page then hangs and shows
// unstyled. ArrDeck tries each one first (4 s at most, remembered 10 min): one that doesn't come is
// skipped, and its dark theme is swapped for the same Bootstrap 3 dark theme (Darkly) from cdnjs.
const SLOW_CSS = { urls: ["*://nyaa.si/static/css/*"],
  stand: { "bootstrap-dark.min.css": "https://cdnjs.cloudflare.com/ajax/libs/bootswatch/3.3.7/darkly/bootstrap.min.css" } };
const cssSeen = new Map();   // url -> { ok, at }
const cssProbing = new Set();
function rescueSlowCss(ses) {
  ses.webRequest.onBeforeRequest({ urls: SLOW_CSS.urls }, (details, callback) => {
    const url = details.url;
    if (cssProbing.has(url)) return callback({});   // ArrDeck's own try
    const give = (ok) => {
      if (ok) return callback({});
      const file = new URL(url).pathname.split("/").pop();
      const stand = SLOW_CSS.stand[file];
      callback(stand ? { redirectURL: stand } : { cancel: true });
    };
    const seen = cssSeen.get(url);
    if (seen && Date.now() - seen.at < 10 * 60e3) return give(seen.ok);
    cssProbing.add(url);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    ses.fetch(url, { signal: ctl.signal })
      .then(r => r.ok ? r.text().then(() => true) : false)
      .catch(() => false)
      .then(ok => {
        clearTimeout(timer); cssProbing.delete(url);
        cssSeen.set(url, { ok, at: Date.now() });
        give(ok);
      });
  });
}
function siteDark(entry) {
  try {
    const c = entry.view.webContents;
    const js = SITE_DARK[new URL(c.getURL()).hostname.replace(/^www\./, "")];
    if (js) c.executeJavaScript(`try { ${js} } catch {}`).catch(() => {});
  } catch {}
}

// ---- magnet links and .torrent files (Nyaa…) -> qBittorrent ------------------------------
// Nothing on a PC opens them unless a torrent program says so; ArrDeck hands them to the qBittorrent
// of its qBittorrent tab instead (its Web UI API: fine without a sign-in when "Bypass authentication
// for clients on localhost" is on, qBittorrent's default for 127.0.0.1). It asks first.
const torrentSessions = new WeakSet();
function watchTorrentDownloads(ses) {
  if (torrentSessions.has(ses)) return;
  torrentSessions.add(ses);
  rescueSlowCss(ses);
  ses.on("will-download", (_e, item) => {
    const name = item.getFilename() || "download.torrent";
    if (!/\.torrent$/i.test(name) && item.getMimeType() !== "application/x-bittorrent") return;   // other files: the usual Save as
    const dir = path.join(app.getPath("temp"), "ArrDeck-torrents");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${Date.now()}-${name.replace(/[^\w.\-\[\]() ]+/g, "_")}`);
    item.setSavePath(file);
    item.once("done", async (_e2, state) => {
      if (state === "completed") await addTorrent({ file, name });
      fs.rm(file, { force: true }, () => {});
    });
  });
}
function magnetName(magnet) {
  try { return new URLSearchParams(magnet.replace(/^magnet:\?/i, "")).get("dn") || "this magnet link"; } catch { return "this magnet link"; }
}
async function addTorrent({ magnet, file, name }) {
  const q = appById("qbittorrent");
  const what = magnet ? magnetName(magnet) : name.replace(/\.torrent$/i, "");
  const { response } = await dialog.showMessageBox(win, {
    type: "question", buttons: ["Add to qBittorrent", "Cancel"], defaultId: 0, cancelId: 1, noLink: true,
    title: "ArrDeck", message: "Download this with qBittorrent?", detail: `${what}\n\nqBittorrent at ${q.url}`,
  });
  if (response !== 0) return;
  try {
    const form = new FormData();
    if (magnet) form.append("urls", magnet);
    else form.append("torrents", new Blob([fs.readFileSync(file)], { type: "application/x-bittorrent" }), path.basename(name));
    const res = await fetch(`${q.url}/api/v2/torrents/add`, { method: "POST", body: form, signal: AbortSignal.timeout(20000) });
    const text = (await res.text()).trim();
    if (res.status === 403 || res.status === 401) throw new Error("qBittorrent wants a sign-in from ArrDeck. In qBittorrent: Options → Web UI → tick \"Bypass authentication for clients on localhost\".");
    // qBittorrent 5.x answers in JSON ({"added_torrent_ids":[…],"success_count":1,"failure_count":0,…}),
    // older versions with "Ok." / "Fails."
    if (res.status === 409) throw new Error("It's already in qBittorrent's list.");
    let json = null; try { json = JSON.parse(text); } catch {}
    const added = json && typeof json === "object"
      ? ((json.added_torrent_ids || []).length > 0 || json.success_count > 0 || json.pending_count > 0)
      : /^ok\.?$/i.test(text);
    if (!res.ok || !added) throw new Error(`qBittorrent didn't take it (already in its list?).\n\nIt said: ${text || res.status}`);
    logEvent(`torrent added: ${what}`);
    const hash = (json && (json.added_torrent_ids || [])[0])
      || (magnet && (magnet.match(/xt=urn:btih:([0-9a-f]{40})/i) || [])[1]);
    if (hash) fixTorrentName(q.url, hash.toLowerCase());
    if (Notification.isSupported()) {
      const n = new Notification({ title: "Added to qBittorrent", body: what, icon: ICON });
      n.on("click", () => { showWindow(); if (q.on) select(q.id); });
      n.show();
    }
  } catch (err) {
    const msg = err.name === "TimeoutError" || /fetch failed|ECONNREFUSED/i.test(err.message + (err.cause ? err.cause.code : ""))
      ? `qBittorrent isn't answering at ${q.url}. Is it running, with its Web UI on? (The address is in Settings → Apps → qBittorrent.)`
      : err.message;
    dialog.showMessageBox(win, { type: "warning", title: "ArrDeck", message: "Couldn't add it to qBittorrent", detail: `${what}\n\n${msg}`, noLink: true });
  }
}

// Sonarr finds its downloads by the torrent's name, and Nyaa's batch names often carry no season
// ("Saikin, Imouto no … | Recently, my sister is unusual. [BDRip 1080p] [Exp]"), so Sonarr ignores
// them. When the files inside say "S01E07", the torrent gets a name built from them instead:
// "Saikin, Imouto no … - S01 [BDRip 1080p] [Exp]".
const SEASON_IN_NAME = /\bS\d{1,2}(E\d{1,4})?\b|\bSeasons?[ ._-]*\d|\b\d{1,4}\s*[-~]\s*\d{1,4}\b|\bE\d{1,4}\b|\s-\s\d{1,4}\b/i;
function seasonPackName(files) {
  const eps = files
    .filter(f => /\.(mkv|mp4|avi|m4v|ts|webm)$/i.test(f.name) && f.priority !== 0)
    .map(f => ({ base: f.name.split("/").pop(), m: f.name.split("/").pop().match(/^(.*?)[ ._-]*\bS(\d{1,2})E\d{1,4}\b(.*)$/i) }))
    .filter(x => x.m && +x.m[2] > 0);
  if (eps.length < 2) return null;
  const count = {};
  for (const x of eps) count[+x.m[2]] = (count[+x.m[2]] || 0) + 1;
  const season = +Object.keys(count).sort((a, b) => count[b] - count[a])[0];
  const pick = eps.find(x => +x.m[2] === season);
  const show = pick.m[1].replace(/[ ._-]+$/, "").trim();
  const tags = (pick.m[3].replace(/\.[^.]+$/, "").match(/\[[^\]]*\]|\([^)]*\)/g) || [])
    .filter(t => !/^\[[0-9a-f]{8}\]$/i.test(t));   // not the [C5632A9C] checksum
  if (!show) return null;
  return `${show} - S${String(season).padStart(2, "0")}${tags.length ? " " + tags.join(" ") : ""}`;
}
// Packs numbered straight through ("Ranma[1989].-.001.-.1080p…" … "161") are read by episode
// numbers that TheTVDB often has wrong, and words like "(1989)" can point Sonarr at another
// season. When Sonarr knows the show, each file is renamed after the episode it is in Sonarr's
// own order (S01E01, S01E02 … S07E25), keeping its pack number: "Ranma ½ - S02E01 - 019 [1080p BluRay x264 DHD].mkv".
const VIDEO = /\.(mkv|mp4|avi|m4v|ts|webm)$/i;
const NOT_PLAIN_NUMBERS = /\bS\d{1,2}(E\d{1,4})?\b|\bSeason\b|\d+(st|nd|rd|th)[ ._-]*Season|\bPart[ ._-]*\d|\bCour\b|\b(OVA|OAD|ONA|Special|SP|Movie|NCOP|NCED|Creditless|Extras?|Bonus|Trailer|PV)\b/i;
function packNumbers(files) {
  const runs = files.map(f => (f.base.replace(VIDEO, "").replace(/\[[0-9a-f]{8}\]/gi, "").match(/\d+/g) || []).map(Number));
  if (!runs.every(r => r.length === runs[0].length)) return null;
  for (let k = 0; k < runs[0].length; k++) {
    const nums = runs.map(r => r[k]);
    if (new Set(nums).size !== nums.length) continue;   // the one number that differs per file
    const sorted = [...nums].sort((a, b) => a - b);
    if (sorted[0] !== 1 || sorted.some((n, i) => n !== i + 1)) return null;   // 1, 2, 3 … with no gaps
    return nums;
  }
  return null;
}
async function renumberPack(qUrl, hash, torrentName, all) {
  const files = all.filter(f => VIDEO.test(f.name) && f.priority !== 0).map(f => ({ ...f, base: f.name.split("/").pop() }));
  if (files.length < 3 || files.some(f => NOT_PLAIN_NUMBERS.test(f.base)) || NOT_PLAIN_NUMBERS.test(torrentName)) return;
  const nums = packNumbers(files);
  if (!nums) return;
  for (const s of appList().filter(a => a.on && a.kind === "arr3" && a.media === "series")) {
    const key = getKey(s.id);
    if (!key) continue;
    const get = (p) => fetch(`${s.url.replace(/\/+$/, "")}/api/v3/${p}`, { headers: { "X-Api-Key": key }, signal: AbortSignal.timeout(15000) }).then(r => r.ok ? r.json() : null);
    try {
      const p = await get(`parse?title=${encodeURIComponent(files[0].base)}`);
      if (!p || !p.series || !(p.parsedEpisodeInfo?.absoluteEpisodeNumbers || []).length) continue;   // not this Sonarr's, or not plain numbers
      const eps = (await get(`episode?seriesId=${p.series.id}`) || []).filter(e => e.seasonNumber > 0)
        .sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
      if (Math.max(...nums) > eps.length) return;   // more files than the show has episodes: not sure what they are
      const show = p.series.title.replace(/[<>:"/\\|?*]/g, "").trim();
      const b = files[0].base;
      const tags = [(b.match(/\b\d{3,4}p\b/i) || [])[0], (b.match(/\b(Blu-?Ray|BDRip|BD|WEB-?DL|WEB-?Rip|WEB|HDTV|DVD(Rip)?)\b/i) || [])[0],
        (b.match(/\b(x26[45]|HEVC|AVC|AV1|H\.?26[45])\b/i) || [])[0], p.parsedEpisodeInfo.releaseGroup].filter(Boolean);
      const width = String(eps.length).length < 3 ? 2 : 3;
      let n = 0;
      for (let i = 0; i < files.length; i++) {
        const e = eps[nums[i] - 1], f = files[i];
        const dir = f.name.includes("/") ? f.name.slice(0, f.name.lastIndexOf("/") + 1) : "";
        const ext = f.base.match(VIDEO)[0];
        const newPath = `${dir}${show} - S${String(e.seasonNumber).padStart(2, "0")}E${String(e.episodeNumber).padStart(2, "0")} - ${String(nums[i]).padStart(width, "0")}${tags.length ? ` [${tags.join(" ")}]` : ""}${ext}`;
        if (newPath === f.name) continue;
        const r = await fetch(`${qUrl}/api/v2/torrents/renameFile`, { method: "POST", body: new URLSearchParams({ hash, oldPath: f.name, newPath }) });
        if (r.ok) n++;
      }
      if (n) logEvent(`renamed ${n} files of "${torrentName}" to Sonarr's episode order (${p.series.title})`);
      return;
    } catch {}
  }
}
async function fixTorrentName(qUrl, hash) {
  try {
    for (let i = 0; i < 120; i++) {   // a magnet needs its file list from the swarm first: wait up to 10 minutes
      const files = await fetch(`${qUrl}/api/v2/torrents/files?hash=${hash}`, { signal: AbortSignal.timeout(10000) })
        .then(r => r.ok ? r.json() : null).catch(() => null);
      if (files && files.length) {
        const [t] = await fetch(`${qUrl}/api/v2/torrents/info?hashes=${hash}`).then(r => r.json());
        if (!t) return;
        await renumberPack(qUrl, hash, t.name, files);
        if (SEASON_IN_NAME.test(t.name)) return;
        const name = seasonPackName(files);
        if (!name) return;
        await fetch(`${qUrl}/api/v2/torrents/rename`, { method: "POST", body: new URLSearchParams({ hash, name }) });
        logEvent(`torrent renamed for Sonarr: "${t.name}" -> "${name}"`);
        return;
      }
      if (files === null && i > 3) return;   // gone from qBittorrent
      await new Promise(r => setTimeout(r, 5000));
    }
  } catch {}
}

function errorPage(a, desc) {
  const esc = (s) => String(s).replace(/[<>&"]/g, "");
  const site = !!a.site;
  const html = `<!doctype html><meta charset="utf-8"><body style="margin:0;height:100vh;display:grid;place-items:center;background:#000;color:#fff;font:15px 'Segoe UI',sans-serif;forced-color-adjust:none">
    <div style="text-align:center;border:2px solid #fff;padding:28px 40px;max-width:560px">
    <h2 style="color:#ffd700;margin-top:0">${esc(a.name)} isn't answering</h2>
    <p>Nothing replies at <b>${esc(a.url)}</b> (${esc(desc)}).</p>
    <p>${site ? "Is this PC online, or is the site down?" : `Is ${esc(a.name)} running?`} ArrDeck tries again by itself every 15 seconds, or press <b style="color:#ffd700">F5</b>.</p>
    <p style="color:#ccc">The address can be changed in ArrDeck's settings (gear, top right).</p></div></body>`;
  return "data:text/html;charset=utf-8," + encodeURIComponent(html);
}

function loadApp(entry, url) {
  const a = entry.app;
  entry.loaded = true;
  entry.failed = false;
  clearInterval(entry.retry);
  entry.view.webContents.loadURL(url || a.url + (a.path || "")).catch(() => {});
}

function createAppView(a) {
  const view = new WebContentsView({
    webPreferences: { partition: `persist:${a.id}`, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  view.setBackgroundColor(BG);
  view.setVisible(false);
  const entry = { view, app: a, loaded: false, failed: false, css: [], retry: null };
  const c = view.webContents;
  c.setZoomLevel(config.zoom[a.id] || 0);
  c.on("dom-ready", () => { applyCss(entry); siteDark(entry); });
  ignoreWindowsTheme(c);
  watchView(entry, a.id);
  c.on("before-input-event", onShortcut);
  c.on("did-fail-load", (_e, code, desc, url, isMain) => {
    if (!isMain || code === -3) return;   // -3 = aborted (normal)
    entry.failed = true;
    status[a.id] = "down";
    sendState();
    c.loadURL(errorPage(a, desc)).catch(() => {});
    clearInterval(entry.retry);
    entry.retry = setInterval(async () => {
      if (await isUp(entry.app)) loadApp(entry);
    }, 15000);
  });
  // Remember where you were in each app (not the login page).
  const remember = (_e, url) => {
    if (!sameOrigin(url, entry.app.url)) return;
    const u = new URL(url);
    const p = u.pathname + u.search + u.hash;
    const base = new URL(entry.app.url).pathname.replace(/\/+$/, "");
    const rel = p.startsWith(base) ? p.slice(base.length) : p;
    if (/^\/?(login|logout)/i.test(rel)) return;
    setAppConfig(a.id, { path: rel === "/" ? "" : rel });
    if (a.id === active) sendState();
  };
  c.on("did-navigate", remember);
  c.on("did-navigate-in-page", remember);
  c.on("page-title-updated", () => { if (a.id === active) sendState(); });
  // The app's own icon for its tab (what a browser shows on its tab).
  c.on("page-favicon-updated", (_e, urls) => { if (urls && urls[0]) fetchAppIcon(entry.app, urls[0]); });

  // Links: the app's own pages stay here; others open in your browser. A website's tab (AniList, Nyaa…)
  // is a little browser: every web link opens in the tab itself (Back / Alt+Left returns, Alt+Home = its start page).
  const inTab = (url) => sameOrigin(url, entry.app.url) || (isSiteTab(entry.app) && /^https?:\/\//i.test(url));
  c.on("will-navigate", (e, url) => {
    if (inTab(url) || url.startsWith("data:")) return;
    e.preventDefault();
    if (/^magnet:/i.test(url)) addTorrent({ magnet: url });
    else openExternal(url);
  });
  watchTorrentDownloads(c.session);
  c.setWindowOpenHandler(({ url, disposition }) => {
    if (/^magnet:/i.test(url)) { addTorrent({ magnet: url }); return { action: "deny" }; }
    // Real pop-ups (opened with a size: "new-window") stay pop-ups: Seerr's "Sign in with Plex"
    // first opens /login/plex/loading on Seerr itself, then sends that pop-up to plex.tv and
    // waits for it; loading it into the tab instead left Seerr stuck on its loading screen.
    const popup = disposition === "new-window" && (inTab(url) || isPlexAuth(url));
    if (popup || isPlexAuth(url) || url === "about:blank") {
      return {
        action: "allow",
        overrideBrowserWindowOptions: { parent: win, ...popupBounds(), autoHideMenuBar: true, backgroundColor: BG, icon: ICON },
      };
    }
    if (inTab(url)) c.loadURL(url);
    else openExternal(url);
    return { action: "deny" };
  });
  // Pop-ups (sign-in windows): see setupPopup.
  c.on("did-create-window", setupPopup);
  win.contentView.addChildView(view);
  views.set(a.id, entry);
  return entry;
}

function createHomeView() {
  const view = new WebContentsView({ webPreferences: OWN });
  view.setBackgroundColor(BG);
  view.setVisible(false);
  const entry = { view, app: null, loaded: true, failed: false, css: [] };
  ignoreWindowsTheme(view.webContents);
  watchView(entry, "home");
  view.webContents.on("before-input-event", onShortcut);
  view.webContents.on("will-navigate", (e) => e.preventDefault());
  view.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: "deny" }; });
  view.webContents.on("did-finish-load", () => { if (dash) view.webContents.send("home", homePayload()); if (alerts.length) view.webContents.send("alerts", alerts); });
  view.webContents.loadFile(path.join(__dirname, "home.html"));
  win.contentView.addChildView(view);
  views.set("home", entry);
}

// Make the views match the enabled apps (after a settings change too).
function syncViews() {
  const wanted = enabledApps();
  for (const [id, entry] of views) {
    if (id === "home") continue;
    const a = wanted.find((x) => x.id === id);
    if (!a) {
      clearInterval(entry.retry);
      win.contentView.removeChildView(entry.view);
      entry.view.webContents.close();
      views.delete(id);
      continue;
    }
    const urlChanged = a.url !== entry.app.url;
    entry.app = a;
    if (urlChanged && entry.loaded) loadApp(entry, a.url);
  }
  for (const a of wanted) if (!views.has(a.id)) createAppView(a);
  if (!views.has(active)) select("home");
  if (settingsView) win.contentView.addChildView(settingsView);   // keep on top
  layout();
  sendState();
  updateTrayMenu();
  fetchMissingIcons();
}

function select(id) {
  if (!views.has(id)) id = "home";
  active = id;
  config.lastTab = id;
  saveConfig();
  for (const [vid, entry] of views) entry.view.setVisible(vid === id);
  const entry = views.get(id);
  if (entry.app && !entry.loaded) loadApp(entry);
  else if (entry.dead) reviveView(id);
  else checkDrawn("tab switch");
  if (!settingsView) entry.view.webContents.focus();
  if (id === "home") refreshDashboard();
  sendState();
}

let sitesShown = false;
function sendState() {
  if (!win) return;
  const c = wc();
  const health = dash ? dash.health.length : 0;
  // the websites' bar came or went: the pages move down / up
  if (hasSiteTabs() !== sitesShown) { sitesShown = !sitesShown; layout(); }
  win.webContents.send("state", {
    active,
    tabs: [{ id: "home", name: "Home", status: health ? (dash.health.some((h) => h.type === "error") ? "error" : "warn") : "", badge: health || "" }]
      .concat(enabledApps().map((a) => ({ id: a.id, name: a.name, status: status[a.id] || "", icon: (config.icons || {})[a.id] || "", site: isSiteTab(a) }))),
    canBack: !!(c && c.navigationHistory.canGoBack()),
    canForward: !!(c && c.navigationHistory.canGoForward()),
    settingsOpen: !!settingsView,
    framed: framed(),
    maximized: !!win && win.isMaximized(),
    version: app.getVersion(),
    update: updater ? updater.info().pill : null,
  });
}

function navAction(action) {
  const entry = views.get(active);
  if (!entry) return;
  const c = entry.view.webContents;
  if (action === "back" && c.navigationHistory.canGoBack()) c.navigationHistory.goBack();
  else if (action === "forward" && c.navigationHistory.canGoForward()) c.navigationHistory.goForward();
  else if (action === "reload") {
    // F5 / the reload button build the tab anew (like restarting ArrDeck, for this tab only; you stay
    // signed in): a plain page reload doesn't help a tab that has stopped being drawn.
    if (!entry.app) { rebuildView("home"); refreshDashboard(true); }
    else if (entry.failed || !entry.loaded) loadApp(entry);
    else rebuildView(active);
  } else if (action === "home" && entry.app) loadApp(entry, entry.app.url);
}

function zoom(dir) {
  const entry = views.get(active);
  if (!entry) return;
  const c = entry.view.webContents;
  const level = dir === 0 ? 0 : Math.max(-4, Math.min(5, c.getZoomLevel() + dir * 0.5));
  c.setZoomLevel(level);
  config.zoom[active] = level;
  saveConfig();
}

function cycle(step) {
  const ids = [...views.keys()];
  const order = ["home", ...enabledApps().map((a) => a.id)].filter((id) => ids.includes(id));
  const i = order.indexOf(active);
  select(order[(i + step + order.length) % order.length]);
}

function onShortcut(event, input) {
  if (input.type !== "keyDown") return;
  const key = input.key;
  const ctrl = input.control || input.meta;
  let action = null;
  if (key === "F5" || (ctrl && !input.shift && key.toLowerCase() === "r")) action = () => navAction("reload");
  else if (key === "F11") action = () => { win.setFullScreen(!win.isFullScreen()); };
  else if (input.alt && !ctrl && key === "ArrowLeft") action = () => navAction("back");
  else if (input.alt && !ctrl && key === "ArrowRight") action = () => navAction("forward");
  else if (input.alt && !ctrl && key === "Home") action = () => navAction("home");
  else if (ctrl && !input.alt && key === ",") action = toggleSettings;
  else if (ctrl && key === "Tab") action = () => cycle(input.shift ? -1 : 1);
  else if (ctrl && !input.alt && /^[1-9]$/.test(key)) {
    const order = ["home", ...enabledApps().map((a) => a.id)];
    const id = order[Number(key) - 1];
    if (id) action = () => select(id);
  } else if (ctrl && input.shift && key.toLowerCase() === "i") action = () => { const c = wc(); if (c) c.toggleDevTools(); };
  else if (ctrl && !input.alt && (key === "=" || key === "+")) action = () => zoom(1);
  else if (ctrl && !input.alt && (key === "-" || key === "_")) action = () => zoom(-1);
  else if (ctrl && !input.alt && key === "0") action = () => zoom(0);
  else if (key === "Escape" && settingsView) action = closeSettings;
  if (action) { event.preventDefault(); action(); }
}

// ---- app icons -------------------------------------------------------------------
// Each tab shows its app's own icon: the page's favicon, fetched in the app's own session and
// kept in the settings as a small data: URL, so it's there straight away next time.
const iconTried = new Set();
async function fetchAppIcon(a, url) {
  if (!a || !/^https?:/i.test(url || "") || iconTried.has(`${a.id}|${url}`)) return;
  iconTried.add(`${a.id}|${url}`);
  try {
    const res = await session.fromPartition(`persist:${a.id}`).fetch(url, { signal: AbortSignal.timeout(6000) });
    const type = (res.headers.get("content-type") || "").split(";")[0].trim();
    if (!res.ok || !/^image\//.test(type)) return;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > 200 * 1024) return;
    const icon = `data:${type};base64,${buf.toString("base64")}`;
    config.icons = config.icons || {};
    if (config.icons[a.id] === icon) return;
    config.icons[a.id] = icon;
    saveConfig();
    sendState();
  } catch {}
}
// Before an app's page has loaded (or when it isn't answering yet): its /favicon.ico.
function fetchMissingIcons() {
  for (const a of enabledApps()) if (!(config.icons || {})[a.id]) fetchAppIcon(a, `${a.url}/favicon.ico`);
}

// ---- window state --------------------------------------------------------------
function windowState() {
  const s = config.window;
  if (s && s.width && s.height) {
    const visible = screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return s.x < a.x + a.width - 100 && s.x + s.width > a.x + 100 && s.y >= a.y - 10 && s.y < a.y + a.height - 100;
    });
    if (visible) return s;
  }
  return { width: 1280, height: 720 };   // first start: 720p
}
function saveWindowState() {
  if (!win || win.isDestroyed()) return;
  const maximized = win.isMaximized();
  const b = maximized || win.isFullScreen() ? (config.window || win.getNormalBounds()) : win.getBounds();
  config.window = { x: b.x, y: b.y, width: b.width, height: b.height, maximized };
  saveConfig(true);
}

// The portable launcher (build/portable.nsi) reads this: started again while ArrDeck runs (say,
// from a pinned shortcut while it's in the tray), it brings this window back straight away
// instead of first unpacking the whole app again.
const WINDOW_FILE = path.join(DATA, "window.txt");
function rememberWindowHandle() {
  try {
    const h = win.getNativeWindowHandle();
    const v = h.length >= 8 ? h.readBigUInt64LE(0) : BigInt(h.readUInt32LE(0));
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(WINDOW_FILE, v.toString());
  } catch (err) { console.error("window file", err.message); }
}

function createWindow() {
  const st = windowState();
  win = new BrowserWindow({
    x: st.x, y: st.y, width: st.width, height: st.height, minWidth: 900, minHeight: 560,
    title: "ArrDeck", icon: ICON, backgroundColor: BG, show: false,
    titleBarStyle: "hidden",
    webPreferences: OWN,
  });
  // (Maximising a hidden window shows it: started in the tray, maximise on first show instead.)
  if (st.maximized && !startHidden) win.maximize();
  else if (st.maximized) win.once("show", () => win.maximize());
  // The portable .exe runs ArrDeck from a copy in Temp: tell Windows the real ArrDeck.exe,
  // so "Pin to taskbar" pins that one (and the pinned button starts it again).
  if (process.env.PORTABLE_EXECUTABLE_FILE) {
    const exe = process.env.PORTABLE_EXECUTABLE_FILE;
    win.setAppDetails({ appId: APP_ID, appIconPath: exe, appIconIndex: 0, relaunchCommand: `"${exe}"`, relaunchDisplayName: "ArrDeck" });
  }
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  ignoreWindowsTheme(win.webContents);
  win.webContents.on("before-input-event", onShortcut);
  win.loadFile(path.join(__dirname, "titlebar.html"));
  win.once("ready-to-show", () => { if (!startHidden || !tray) win.show(); });
  rememberWindowHandle();
  // ✕ quits, or goes to the tray (Settings > Window & alerts). Minimise can go to the tray too.
  win.on("close", (e) => {
    saveWindowState();
    if (!isQuitting && config.closeToTray && tray) { e.preventDefault(); win.hide(); trayHint(); }
  });
  win.on("minimize", () => {
    if (isQuitting || !config.minimizeToTray || !tray) return;
    win.hide();
    trayHint();
  });
  win.on("focus", () => { win.webContents.send("focus", true); markAlertsSeen(); if (updater) updater.checkIfStale(); if (!settingsView && wc()) wc().focus(); });
  win.on("blur", () => win.webContents.send("focus", false));
  win.on("restore", () => checkDrawn("restore"));
  win.on("show", () => checkDrawn("show"));
  win.on("focus", () => checkDrawn("focus"));
  for (const ev of ["resize", "maximize", "unmaximize", "enter-full-screen", "leave-full-screen"]) win.on(ev, () => { layout(); sendState(); });
  win.on("app-command", (_e, cmd) => {
    if (cmd === "browser-backward") navAction("back");
    if (cmd === "browser-forward") navAction("forward");
  });
  win.webContents.on("focus", () => setTimeout(() => { if (win.isFocused() && !settingsView && wc()) wc().focus(); }, 0));

  createHomeView();
  for (const a of enabledApps()) createAppView(a);
  layout();
  select(views.has(config.lastTab) ? config.lastTab : "home");
  // Load the other apps in the background, one by one, so switching is instant.
  let delay = 1500;
  for (const [id, entry] of views) {
    if (!entry.app || entry.loaded) continue;
    setTimeout(() => { if (views.get(id) === entry && !entry.loaded) loadApp(entry); }, delay);
    delay += 1200;
  }
  startDashboard();
  fetchMissingIcons();
}

// ---- Home dashboard ------------------------------------------------------------
function homePayload() {
  const list = enabledApps();
  return {
    ...dash,
    days: config.homeDays,
    apps: (dash ? dash.apps : []).filter((p) => list.some((a) => a.id === p.id)).map((p) => {
      const a = list.find((x) => x.id === p.id);
      return { ...p, color: a.color, url: a.url };
    }),
  };
}
let dashBusy = false;
async function refreshDashboard(force = false) {
  if (dashBusy) return;
  if (!force && dash && Date.now() - dash.at < 15000) return;
  dashBusy = true;
  try {
    const prev = dash;
    dash = await fetchDashboard(enabledApps(), getKey, config.homeDays);
    notifyChanges(prev, dash);
    for (const p of dash.apps) {
      const e = views.get(p.id);
      if (!p.up) status[p.id] = "down";
      else if (p.health.some((h) => h.type === "error")) status[p.id] = "error";
      else if (p.health.length) status[p.id] = "warn";
      else status[p.id] = "up";
      // It came back: reload the error page.
      if (p.up && e && e.failed) loadApp(e);
    }
    const home = views.get("home");
    if (home) home.view.webContents.send("home", homePayload());
    sendState();
  } catch (err) {
    console.error("dashboard", err);
  } finally {
    dashBusy = false;
  }
}
function startDashboard() {
  clearInterval(dashTimer);
  refreshDashboard(true);
  dashTimer = setInterval(() => refreshDashboard(true), Math.max(15, config.refreshSecs) * 1000);
}

// ---- notifications -----------------------------------------------------------------
// Compares two dashboard reads: a download that left the queue nearly done (= imported),
// a new health warning / error, an app that stopped answering. The first read only learns.
const appName = (id) => (appById(id) || { name: id }).name;
// ArrDeck also keeps its alerts itself (Windows' pop-ups can be switched off): the last 30 for
// Home's "Recent alerts", a red dot on the tray icon and a flashing taskbar button until you look.
const alerts = [];
let unseenAlerts = 0;
function markAlertsSeen() {
  if (!unseenAlerts) return;
  unseenAlerts = 0;
  updateTrayIcon();
  if (win) win.flashFrame(false);
}
function notify(title, body, tabId) {
  alerts.unshift({ at: Date.now(), title, body, tab: tabId || "home" });
  alerts.length = Math.min(alerts.length, 30);
  const home = views.get("home");
  if (home) home.view.webContents.send("alerts", alerts);
  if (!(win && win.isVisible() && win.isFocused())) {
    unseenAlerts++;
    updateTrayIcon();
    if (win && win.isVisible()) win.flashFrame(true);
  }
  if (Notification.isSupported()) {
    const n = new Notification({ title, body, icon: ICON, silent: false });
    n.on("click", () => { showWindow(); if (tabId) select(tabId); });
    n.show();
  } else if (tray) {
    tray.displayBalloon({ iconType: "info", title, content: body });
  }
}
function notifyChanges(prev, next) {
  if (!prev || !next) return;
  const qKey = (q) => `${q.app}|${q.title}|${q.sub}`;
  if (config.notifyDownloads) {
    const now = new Set(next.queue.map(qKey));
    // Only apps that answered both times (a down app's queue looks empty).
    const okNow = new Set(next.apps.filter((p) => p.state === "ok").map((p) => p.id));
    const done = prev.queue.filter((q) => !now.has(qKey(q)) && okNow.has(q.app) && !q.error
      && (q.progress >= 90 || /import/i.test(q.status)));
    if (done.length === 1) notify(`Downloaded: ${done[0].title}`, [done[0].sub, appName(done[0].app)].filter(Boolean).join(" · "), done[0].app);
    else if (done.length > 1) notify(`${done.length} downloads finished`, done.slice(0, 4).map((q) => q.title + (q.sub ? ` (${q.sub.split(" · ")[0]})` : "")).join("\n"), "home");
  }
  if (config.notifyRequests) {
    const seenReq = new Set((prev.requests || []).map((r) => `${r.app}|${r.id}`));
    const okBefore = new Set(prev.apps.filter((p) => p.state === "ok").map((p) => p.id));
    const fresh = (next.requests || []).filter((r) => okBefore.has(r.app) && !seenReq.has(`${r.app}|${r.id}`));
    for (const r of fresh.slice(0, 3)) {
      notify(`New request: ${r.title}${r.year ? ` (${r.year})` : ""}`, [r.seasons, r.is4k ? "4K" : "", r.by ? `by ${r.by}` : ""].filter(Boolean).join(" · "), "home");
    }
  }
  if (config.notifyHealth) {
    const hKey = (h) => `${h.app}|${h.type}|${h.message}`;
    const seen = new Set(prev.health.map(hKey));
    // Only apps ArrDeck could already read last time (a key that was just added isn't "new trouble").
    const readBefore = new Set(prev.apps.filter((p) => p.state === "ok").map((p) => p.id));
    const fresh = next.health.filter((h) => (h.type === "error" || h.type === "warning") && readBefore.has(h.app) && !seen.has(hKey(h)));
    for (const h of fresh.slice(0, 3)) notify(`${appName(h.app)}: ${h.type === "error" ? "error" : "warning"}`, h.message, h.app);
    for (const p of next.apps) {
      const before = prev.apps.find((x) => x.id === p.id);
      if (before && before.up && !p.up) notify(`${p.name} isn't answering`, `Nothing replies at ${(appById(p.id) || {}).url || ""}. Is it still running?`, p.id);
      if (before && !before.up && p.up) notify(`${p.name} is back`, "It's answering again.", p.id);
    }
  }
}

// ---- tray & start with Windows ---------------------------------------------------------
let tray = null;
function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
function quitApp() {
  isQuitting = true;
  app.quit();
}
function trayHint() {
  if (config.trayHintShown || !tray) return;
  config.trayHintShown = true;
  saveConfig();
  tray.displayBalloon({ iconType: "info", title: "ArrDeck is still running", content: "It's in the tray and keeps an eye on your downloads. Right-click the icon for your apps or Quit." });
}
// The Arr server's apps in the tray menu: they run without tray icons of their own (start-all.ps1), so
// ArrDeck's icon is where they all are. An app with a tab shares its menu entry with that tab.
let serverApps = [];          // the last status.ps1 result: [{ id, name, port, installed, running }]
let serverChecked = 0;
async function refreshServerApps() {
  const dir = serverDir();
  if (!dir) { serverApps = []; updateTrayMenu(); return; }
  serverChecked = Date.now();
  try { serverApps = (await serverStatus(dir)).filter((a) => a.installed); } catch (err) { logEvent(`server status: ${err.message}`); }
  updateTrayMenu();
}
// A small round dot for the menu: green = running, grey = stopped.
const dotCache = {};
function dot(color) {
  if (dotCache[color]) return dotCache[color];
  const s = 32, buf = Buffer.alloc(s * s * 4);
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
  for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
    const a = Math.max(0, Math.min(1, 9.5 - Math.hypot(x - 15.5, y - 15.5)));   // radius 9 of 16, soft edge
    const o = (y * s + x) * 4;
    buf[o] = Math.round(b * a); buf[o + 1] = Math.round(g * a); buf[o + 2] = Math.round(r * a); buf[o + 3] = Math.round(255 * a);
  }
  return (dotCache[color] = nativeImage.createFromBitmap(buf, { width: s, height: s, scaleFactor: 2 }));
}
const portOf = (url) => { try { const u = new URL(url); return Number(u.port) || (u.protocol === "https:" ? 443 : 80); } catch { return 0; } };
async function trayServerAction(action, srv) {
  const what = srv ? srv.name : "all apps of the Arr server";
  if (action === "stop") {
    const { response } = await dialog.showMessageBox({
      type: "question", buttons: ["Stop", "Cancel"], defaultId: 1, cancelId: 1, title: "ArrDeck",
      message: `Stop ${what}?`, detail: "It keeps running after ArrDeck closes, so it stays stopped until you start it again (or sign in to Windows again).",
    });
    if (response !== 0) return;
  }
  try { serverAction(action, srv ? [srv.id] : []); } catch (err) { dialog.showErrorBox("ArrDeck", err.message); }
}
function updateTrayMenu() {
  if (!tray) return;
  const srvLeft = [...serverApps];
  const takeServer = (a) => {
    const i = srvLeft.findIndex((s) => s.port === portOf(a.url));
    return i < 0 ? null : srvLeft.splice(i, 1)[0];
  };
  const serverItem = (srv, tab) => ({
    label: srv.name === (tab && tab.name) || !tab ? srv.name : `${tab.name} (${srv.name})`,
    icon: dot(srv.running ? "#00e676" : "#808080"),
    submenu: [
      ...(tab ? [{ label: "Open in ArrDeck", click: () => { showWindow(); select(tab.id); } }] : []),
      { label: srv.running ? "Running" : "Stopped", enabled: false },
      srv.running ? { label: "Stop…", click: () => trayServerAction("stop", srv) } : { label: "Start", click: () => trayServerAction("start", srv) },
    ],
  });
  const tabItems = [{ label: "Home", click: () => { showWindow(); select("home"); } }];
  for (const a of enabledApps()) {
    const srv = takeServer(a);
    tabItems.push(srv ? serverItem(srv, a) : { label: a.name, click: () => { showWindow(); select(a.id); } });
  }
  const stopped = serverApps.filter((s) => !s.running).length;
  const server = serverDir() ? [
    { type: "separator" },
    ...srvLeft.map((s) => serverItem(s, null)),   // server apps without a tab (FlareSolverr…)
    { label: stopped ? `Start all (${stopped} stopped)` : "Start all", enabled: stopped > 0 || !serverApps.length, click: () => trayServerAction("start", null) },
    { label: "Stop all…", enabled: serverApps.some((s) => s.running), click: () => trayServerAction("stop", null) },
    { label: "Open the Arr server folder", click: () => shell.openPath(serverDir()) },
  ] : [];
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Show ArrDeck", click: showWindow },
    { type: "separator" },
    ...tabItems,
    ...server,
    { type: "separator" },
    { label: "Settings", click: () => { showWindow(); openSettings(); } },
    { label: "Check for updates", click: () => { if (updater) updater.check(true); } },
    { type: "separator" },
    { label: "Quit ArrDeck", click: quitApp },
  ]));
  updateTrayIcon();   // the tooltip names stopped server apps
}
function updateTrayIcon() {
  if (!tray) return;
  tray.setImage(unseenAlerts ? path.join(__dirname, "build", "tray-alert.png") : ICON);
  const stopped = serverApps.filter((s) => !s.running);
  const srv = !serverApps.length ? "" : stopped.length ? ` - stopped: ${stopped.map((s) => s.name).join(", ")}` : ` - all ${serverApps.length} server apps running`;
  tray.setToolTip((unseenAlerts ? `ArrDeck - ${unseenAlerts} new alert${unseenAlerts === 1 ? "" : "s"}` : "ArrDeck") + srv);
}
// The tray icon is only there when a tray option is on (minimise / ✕ to the tray, or starting
// with Windows, which starts in the tray) or there's an Arr server (its apps are in the tray menu).
// Otherwise ArrDeck is a plain taskbar app.
const trayWanted = () => !!(config.minimizeToTray || config.closeToTray || config.startWithWindows || startHidden || serverDir());
let serverTimer = null;
function syncTray() {
  if (trayWanted() && !tray) createTray();
  else if (!trayWanted() && tray) { tray.destroy(); tray = null; }
  // the server apps' dots: every minute while there's a tray icon with them in it
  clearInterval(serverTimer); serverTimer = null;
  if (tray && serverDir()) { serverTimer = setInterval(refreshServerApps, 60000); refreshServerApps(); }
}
function createTray() {
  tray = new Tray(ICON);
  tray.setToolTip("ArrDeck");
  tray.on("click", () => (win && win.isVisible() && !win.isMinimized() && win.isFocused() ? win.hide() : showWindow()));
  // fresh dots for the menu: the mouse is on the icon just before a right-click
  tray.on("mouse-enter", () => { if (serverDir() && Date.now() - serverChecked > 5000) refreshServerApps(); });
  updateTrayMenu();
}
// Windows starts ArrDeck at sign-in, in the tray. The portable .exe registers its own path.
const loginExe = () => process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
// A Start menu entry (opt-in, the one thing outside ArrDeck's folder): search for ArrDeck, pin it
// from there, and Windows shows ArrDeck's notifications reliably (it wants a shortcut with our app id).
const startMenuLink = () => path.join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs", "ArrDeck.lnk");
function applyStartMenu() {
  if (!app.isPackaged) return;
  const lnk = startMenuLink();
  try {
    if (config.startMenu) {
      shell.writeShortcutLink(lnk, fs.existsSync(lnk) ? "replace" : "create", {
        target: loginExe(), appUserModelId: APP_ID, icon: loginExe(), iconIndex: 0,
        description: "Sonarr, Radarr, Lidarr, Prowlarr and Seerr in one window",
      });
    } else if (fs.existsSync(lnk)) {
      // Only remove it if it's ours.
      const d = (() => { try { return shell.readShortcutLink(lnk); } catch { return {}; } })();
      if (isOurAppId(d.appUserModelId)) fs.unlinkSync(lnk);
    }
  } catch (err) { console.error("start menu", err); }
}
function applyStartWithWindows() {
  if (!app.isPackaged) return;   // "electron ." while developing: don't register electron.exe
  try {
    app.setLoginItemSettings({ openAtLogin: !!config.startWithWindows, path: loginExe(), args: ["--hidden"] });
  } catch (err) { console.error("login item", err); }
}
const startsWithWindows = () => {
  if (!app.isPackaged) return !!config.startWithWindows;
  try { return app.getLoginItemSettings({ path: loginExe(), args: ["--hidden"] }).openAtLogin; } catch { return false; }
};

// ---- settings overlay ------------------------------------------------------------
function publicSettings() {
  return {
    apps: appList().map((a) => ({
      id: a.id, name: a.name, defaultName: a.defaultName, url: a.url, on: a.on, kind: a.kind, color: a.color,
      hasKey: !!config.keys[a.id], custom: !!a.custom, type: a.type || "",
    })),
    minimizeToTray: config.minimizeToTray,
    closeToTray: config.closeToTray,
    startWithWindows: startsWithWindows(),
    startMenu: !!config.startMenu,
    portable: !!process.env.PORTABLE_EXECUTABLE_FILE,
    notifyDownloads: config.notifyDownloads,
    notifyHealth: config.notifyHealth,
    notifyRequests: config.notifyRequests,
    keyDirs: config.keyDirs || [],
    types: Object.entries(TYPES).map(([id, t]) => ({ id, label: t.label })),
    updateCheck: config.updateCheck !== false,
    update: updater ? updater.info() : null,
    highContrast: config.highContrast,
    homeDays: config.homeDays,
    refreshSecs: config.refreshSecs,
    version: app.getVersion(),
    dataDir: DATA,
  };
}
function openSettings() {
  if (settingsView || !win) return;
  settingsView = new WebContentsView({ webPreferences: OWN });
  settingsView.setBackgroundColor("#00000000");
  ignoreWindowsTheme(settingsView.webContents);
  settingsView.webContents.on("before-input-event", onShortcut);
  settingsView.webContents.on("will-navigate", (e) => e.preventDefault());
  settingsView.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: "deny" }; });
  win.contentView.addChildView(settingsView);
  layout();
  settingsView.webContents.loadFile(path.join(__dirname, "settings.html"));
  settingsView.webContents.once("did-finish-load", () => settingsView && settingsView.webContents.focus());
  sendState();
}
function closeSettings() {
  if (!settingsView) return;
  const v = settingsView;
  settingsView = null;
  win.contentView.removeChildView(v);
  v.webContents.close();
  if (wc()) wc().focus();
  sendState();
}
const toggleSettings = () => (settingsView ? closeSettings() : openSettings());
const pushSettings = () => { if (settingsView) settingsView.webContents.send("settings", publicSettings()); };

// Messages only count from our own pages.
const ownPage = (e) => {
  try { return e.senderFrame && e.senderFrame.url.startsWith("file://"); } catch { return false; }
};

ipcMain.handle("state:get", (e) => { if (ownPage(e)) setTimeout(sendState, 0); return null; });
ipcMain.on("tab:select", (e, id) => { if (ownPage(e)) { closeSettings(); select(String(id)); } });
ipcMain.on("tab:nav", (e, action) => { if (ownPage(e)) navAction(String(action)); });
// ArrDeck's own window buttons.
ipcMain.on("win:action", (e, action) => {
  if (!ownPage(e) || !win) return;
  if (action === "minimize") win.minimize();
  else if (action === "maximize") (win.isMaximized() ? win.unmaximize() : win.maximize());
  else if (action === "close") win.close();
});
ipcMain.on("settings:toggle", (e) => { if (ownPage(e)) toggleSettings(); });
ipcMain.on("settings:close", (e) => { if (ownPage(e)) closeSettings(); });
ipcMain.handle("settings:get", (e) => (ownPage(e) ? publicSettings() : null));
ipcMain.handle("settings:set", (e, { key, value } = {}) => {
  if (!ownPage(e)) return null;
  if (key === "highContrast") {
    config[key] = !!value;
    for (const entry of views.values()) applyCss(entry);
  } else if (key === "homeDays") {
    config.homeDays = Math.max(1, Math.min(31, Number(value) || 7));
    refreshDashboard(true);
  } else if (["minimizeToTray", "closeToTray"].includes(key)) {
    config[key] = !!value;
    syncTray();
  } else if (["updateCheck", "notifyDownloads", "notifyHealth", "notifyRequests"].includes(key)) {
    config[key] = !!value;
  } else if (key === "startMenu") {
    config.startMenu = !!value;
    applyStartMenu();
  } else if (key === "startWithWindows") {
    config.startWithWindows = !!value;
    applyStartWithWindows();
    syncTray();
  } else if (key === "refreshSecs") {
    config.refreshSecs = Math.max(15, Math.min(3600, Number(value) || 60));
    startDashboard();
  } else return null;
  saveConfig();
  return publicSettings();
});
ipcMain.handle("settings:app", (e, { id, patch } = {}) => {
  if (!ownPage(e) || !appById(id)) return null;
  const p = {};
  if (patch && "on" in patch) p.on = !!patch.on;
  if (patch && typeof patch.url === "string") {
    const u = cleanUrl(patch.url);
    if (!u) return { error: "That address doesn't look right." };
    if (u !== appById(id).url) { p.url = u; p.path = ""; }
  }
  if (patch && typeof patch.name === "string") {
    // Rename the tab (empty = its own name back). Your own tabs keep it in their entry too.
    const name = patch.name.trim().slice(0, 40);
    const own = (config.custom || []).find((c) => c.id === id);
    if (own) { if (name) own.name = name; } else p.name = name;
  }
  setAppConfig(id, p);
  syncViews();
  refreshDashboard(true);
  return publicSettings();
});
// Tab order: the arrows in Settings (dir -1 / 1) or dragging a tab (before = the tab it lands on).
ipcMain.handle("settings:move", (e, { id, dir, before } = {}) => {
  if (!ownPage(e) || !appById(id)) return null;
  moveApp(id, dir ? { dir: dir < 0 ? -1 : 1 } : { before: before ?? null });
  syncViews();
  pushSettings();
  return publicSettings();
});
// Read the API keys from the apps' own settings files on this PC.
function runFindKeys() {
  const apps = appList().filter((a) => a.kind !== "web");
  const { results, searched, files } = findKeys(apps, { exeHome, extraDirs: config.keyDirs || [] });
  const report = [];
  for (const a of apps) {
    const r = results.find((x) => x.id === a.id);
    if (!r) { report.push({ id: a.id, name: a.name, status: "notfound" }); continue; }
    const same = getKey(a.id) === r.key;
    if (!same) setKey(a.id, r.key);
    report.push({ id: a.id, name: a.name, status: same ? "same" : "saved", file: r.file });
  }
  if (report.some((r) => r.status === "saved")) refreshDashboard(true);
  return { report, searched, files };
}
ipcMain.handle("settings:find-keys", async (e) => {
  if (!ownPage(e)) return null;
  return { ...runFindKeys(), settings: publicSettings() };
});
ipcMain.handle("settings:key-dir", async (e, remove) => {
  if (!ownPage(e)) return null;
  if (typeof remove === "string") config.keyDirs = (config.keyDirs || []).filter((d) => d !== remove);
  else {
    const r = await dialog.showOpenDialog(win, { title: "Where are your apps' settings?", properties: ["openDirectory"] });
    if (r.canceled || !r.filePaths[0]) return publicSettings();
    config.keyDirs = [...new Set([...(config.keyDirs || []), r.filePaths[0]])];
  }
  saveConfig();
  return publicSettings();
});
// Your own tabs: another Sonarr / Radarr / … or any local web page.
ipcMain.handle("settings:add-app", (e, { name, url, type } = {}) => {
  if (!ownPage(e)) return null;
  name = String(name || "").trim().slice(0, 40);
  const u = cleanUrl(url);
  if (!name) return { error: "Give it a name." };
  if (!u) return { error: "That address doesn't look right (e.g. http://127.0.0.1:8080)." };
  if (!TYPES[type]) type = "web";
  const id = "custom-" + Date.now().toString(36);
  config.custom = [...(config.custom || []), { id, name, url: u, type }];
  saveConfig();
  syncViews();
  refreshDashboard(true);
  pushSettings();
  return { ...publicSettings(), added: id };
});
ipcMain.handle("settings:remove-app", async (e, id) => {
  if (!ownPage(e) || !(config.custom || []).some((c) => c.id === id)) return null;
  config.custom = config.custom.filter((c) => c.id !== id);
  delete config.apps[id];
  delete config.keys[id];
  delete config.zoom[id];
  saveConfig();
  syncViews();
  await session.fromPartition(`persist:${id}`).clearStorageData().catch(() => {});
  refreshDashboard(true);
  pushSettings();
  return publicSettings();
});
ipcMain.handle("settings:key", (e, { id, key } = {}) => {
  if (!ownPage(e) || !appById(id)) return null;
  setKey(id, key);
  refreshDashboard(true);
  return publicSettings();
});
ipcMain.handle("settings:test", async (e, id) => {
  if (!ownPage(e) || !appById(id)) return null;
  const { fetchDashboard: fd } = require("./dashboard");
  const r = await fd([appById(id)], getKey, 1);
  const p = r.apps[0];
  return { state: p.state, version: p.version, error: p.error || "" };
});
ipcMain.handle("settings:signout", async (e, id) => {
  if (!ownPage(e) || !appById(id)) return null;
  await session.fromPartition(`persist:${id}`).clearStorageData();
  const entry = views.get(id);
  if (entry) loadApp(entry, entry.app.url);
  return true;
});
ipcMain.on("settings:open-data", (e) => { if (ownPage(e)) shell.openPath(DATA); });
ipcMain.on("home:refresh", (e) => { if (ownPage(e)) refreshDashboard(true); });
// The Home queue's buttons (Remove asks on the page first: it also deletes the download in the client).
ipcMain.handle("home:queue-action", async (e, { app: appId, qid, action } = {}) => {
  if (!ownPage(e) || !dash) return null;
  const a = appById(String(appId));
  const item = dash.queue.find((q) => q.app === appId && String(q.qid) === String(qid));
  if (!a || !item) return { ok: false, message: "It's not in the queue any more." };
  if (!["remove", "blocklist", "search", "grab"].includes(action)) return null;
  try {
    await queueAction(a, getKey(a.id), item, action);
    if (action !== "search") setTimeout(() => refreshDashboard(true), 1500);   // the queue changed
    const done = { remove: "Removed.", blocklist: "Removed - looking for another release.", search: "Searching…", grab: "Sent to the download client." };
    return { ok: true, message: done[action] };
  } catch (err) {
    return { ok: false, message: `Didn't work: ${err.message}` };
  }
});
// Home > Server: the apps of an "Arr server" folder (see server.js), and starting / stopping them.
const serverDir = () => findServerDir(exeHome, config.serverDir);
ipcMain.handle("home:server", async (e) => {
  if (!ownPage(e)) return null;
  const dir = serverDir();
  if (!dir) return { dir: null };
  try {
    const apps = await serverStatus(dir);
    serverApps = apps.filter((a) => a.installed); serverChecked = Date.now(); updateTrayMenu();   // the tray menu too
    return { dir, apps };
  } catch (err) { return { dir, apps: [], message: `Couldn't read the status: ${err.message}` }; }
});
// Start / stop (Home's Server tab and the tray menu). The tray's dots follow a few times while the apps start.
function serverAction(action, ids) {
  const dir = serverDir();
  if (!dir || !["start", "stop"].includes(action)) throw new Error("No Arr server folder found.");
  runServer(dir, action, ids);
  logEvent(`server: ${action} ${ids.length ? ids.join(",") : "all"}`);
  for (const ms of [4000, 12000, 30000, 60000]) setTimeout(refreshServerApps, ms);
}
ipcMain.handle("home:server-action", async (e, { action, ids } = {}) => {
  if (!ownPage(e)) return null;
  try {
    serverAction(action, Array.isArray(ids) ? ids.map(String) : []);
    return { ok: true };
  } catch (err) { return { ok: false, message: err.message }; }
});
ipcMain.on("home:server-folder", (e) => { if (ownPage(e) && serverDir()) shell.openPath(serverDir()); });
// Missing / Cutoff unmet on Home. The tab asks for an app's whole list when you open it;
// it's kept here too, so the Search buttons can only search what's really on it.
const wantedLists = new Map();   // "appId|list" -> items
ipcMain.handle("home:wanted-list", async (e, { app: appId, list } = {}) => {
  if (!ownPage(e)) return null;
  const a = appById(String(appId));
  if (!a) return null;
  list = list === "cutoff" ? "cutoff" : "missing";
  try {
    const r = await fetchWanted(a, getKey(a.id), list, FULL_LIST);
    wantedLists.set(`${a.id}|${list}`, r.items);
    return { ok: true, total: r.total, items: r.items };
  } catch (err) {
    return { ok: false, message: `Couldn't read the list: ${err.message}` };
  }
});
// Search some of them (one episode, or all of a show's), or (all) everything on the app's list.
ipcMain.handle("home:missing-search", async (e, { app: appId, keys, all, list } = {}) => {
  if (!ownPage(e)) return null;
  const a = appById(String(appId));
  if (!a) return null;
  list = list === "cutoff" ? "cutoff" : "missing";
  let items = null;
  if (!all) {
    const mine = wantedLists.get(`${a.id}|${list}`) || [];
    const wanted = new Set(Array.isArray(keys) ? keys.map(String) : []);
    items = mine.filter((w) => wanted.has(JSON.stringify(w.media || {})));
    if (!items.length) return { ok: false, message: "It's not on the list any more." };
  }
  try {
    await searchMissing(a, getKey(a.id), items, list);
    const p = dash && dash.apps.find((x) => x.id === a.id);
    const n = p ? (list === "cutoff" ? p.cutoffTotal : p.missing) : 0;
    const what = list === "cutoff" ? "below cutoff" : "missing";
    return { ok: true, message: all ? `${a.name} is searching for all ${n ? n + " " : ""}${what}.` : items.length > 1 ? `Searching for ${items.length}…` : "Searching…" };
  } catch (err) {
    return { ok: false, message: `Didn't work: ${err.message}` };
  }
});
// Seerr requests on Home: Approve / Decline.
ipcMain.handle("home:request-action", async (e, { app: appId, id, action } = {}) => {
  if (!ownPage(e) || !dash) return null;
  const a = appById(String(appId));
  const item = (dash.requests || []).find((r) => r.app === appId && String(r.id) === String(id));
  if (!a || !item) return { ok: false, message: "It's not waiting any more." };
  if (action !== "approve" && action !== "decline") return null;
  try {
    await requestAction(a, getKey(a.id), item.id, action);
    setTimeout(() => refreshDashboard(true), 1200);
    return { ok: true, message: action === "approve" ? "Approved." : "Declined." };
  } catch (err) {
    return { ok: false, message: `Didn't work: ${err.message}` };
  }
});
ipcMain.on("home:open", (e, { id, path: p } = {}) => {
  if (!ownPage(e)) return;
  closeSettings();
  const entry = views.get(String(id));
  if (!entry || !entry.app) return;
  const target = typeof p === "string" && p.startsWith("/") ? entry.app.url + p : null;
  select(entry.app.id);
  if (target) loadApp(entry, target);
});
ipcMain.on("update:click", (e) => { if (ownPage(e) && updater) updater.click(); });
ipcMain.on("update:check", (e) => { if (ownPage(e) && updater) updater.check(true); });
ipcMain.on("open-external", (e, url) => { if (ownPage(e)) openExternal(String(url)); });

// ---- start -------------------------------------------------------------------
app.on("second-instance", () => showWindow());
let updater = null;
app.whenReady().then(() => {
  nativeTheme.themeSource = "dark";
  updater = createUpdater({
    getWin: () => win, dataDir: DATA, getConfig: () => config, saveConfig, icon: ICON, openExternal, showWindow,
    onChange: () => { sendState(); pushSettings(); },
  });
  syncTray();
  createWindow();
  // First start without any API key: look for them by itself, once (Settings → Apps has the button).
  if (!Object.keys(config.keys || {}).length && !config.autoKeysTried) {
    config.autoKeysTried = true;
    saveConfig();
    setTimeout(() => { try { runFindKeys(); } catch (err) { console.error("find keys", err); } }, 1500);
  }
  applyStartMenu();
  applyStartWithWindows();   // keeps the sign-in entry pointing at this .exe, wherever it is now
  updater.start();
});
// The helper processes (graphics, network...): note when one goes, and redraw after a graphics restart.
app.on("child-process-gone", (_e, d) => {
  logEvent(`${d.type} process gone (${d.reason}, exit code ${d.exitCode})`);
  if (d.type === "GPU") setTimeout(() => checkDrawn("graphics restart"), 1500);
});
app.on("render-process-gone", (_e, c, d) => { if (win && c === win.webContents) logEvent(`title bar page gone (${d.reason})`); });
app.on("before-quit", () => { isQuitting = true; saveWindowState(); });
app.on("will-quit", () => { try { fs.unlinkSync(WINDOW_FILE); } catch {} });
app.on("window-all-closed", () => app.quit());
