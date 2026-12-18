// The update's last step. ArrDeck starts this in the NEW ArrDeck.exe it has just downloaded
// (ArrDeck-data\update\ArrDeck.new.exe), run as plain Node (ELECTRON_RUN_AS_NODE=1), and then
// closes. This waits until the old ArrDeck.exe is closed, copies the new one over it (same
// name, same folder: ArrDeck-data stays) and, if asked, starts ArrDeck again.
// No PowerShell and no script host: security programs (Norton) treat a hidden PowerShell as
// an attack and delete what it wrote. Log in ArrDeck-data\update\install.log.
"use strict";
const fs = require("fs");
const path = require("path");

const jobFile = process.argv[2];
const job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const log = (text) => { try { fs.appendFileSync(job.log, `${new Date().toISOString()} ${text}\r\n`); } catch {} };
// The running .exe can't be opened for writing; once ArrDeck has closed, it can.
const free = (file) => { try { fs.closeSync(fs.openSync(file, "r+")); return true; } catch (e) { return e.code === "ENOENT"; } };

let ok = false;
try {
  log(`update: waiting for ArrDeck to close (${job.exe})`);
  for (let i = 0; i < 240 && !free(job.exe); i++) sleep(500);
  if (!free(job.exe)) throw new Error("ArrDeck is still running; nothing was changed");
  for (let i = 0; ; i++) {
    try { fs.copyFileSync(job.src, job.exe); break; } catch (e) {
      if (i >= 30 || !["EBUSY", "EPERM", "EACCES"].includes(e.code)) throw e;
      sleep(1000);
    }
  }
  ok = true;
  log("update: the new ArrDeck.exe is in place");
} catch (e) {
  log("update failed: " + (e && e.message || e));
} finally {
  if (job.restart) {
    try {
      const env = { ...process.env };
      for (const k of ["ELECTRON_RUN_AS_NODE", "PORTABLE_EXECUTABLE_DIR", "PORTABLE_EXECUTABLE_FILE", "PORTABLE_EXECUTABLE_APP_FILENAME"]) delete env[k];
      require("child_process").spawn(job.exe, [], { detached: true, stdio: "ignore", cwd: path.dirname(job.exe), env }).unref();
      log(ok ? "update: started ArrDeck again" : "update: started the old ArrDeck again");
    } catch (e) { log("update: couldn't start ArrDeck again: " + (e && e.message || e)); }
  }
  try { fs.unlinkSync(jobFile); } catch {}
}
