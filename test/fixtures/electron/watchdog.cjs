// Also usable with NODE_OPTIONS=--require=<this file> for CLI/session launches.
// Electron is still paused at --inspect-brk when its monitor becomes ready.
const cp = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const readline = require("node:readline");
const originalSpawn = cp.spawn;
const watches = [];
const directory =
  process.env.SCREENPLAY_MONITOR_LOG_DIR ||
  path.join(os.tmpdir(), `screenplay-watch-${process.pid}`);
const stopFile = path.join(directory, "VIOLATION");
const pause = new Int32Array(new SharedArrayBuffer(4));
const violationsOf = (r, pid) => {
  const tree = r.tree || [pid];
  const out = [];
  if (r.electronWindows?.length) out.push("a window on screen");
  if (r.consoleWindows?.length) out.push("a console on screen");
  if (tree.includes(r.front) || (r.event === "activate" && tree.includes(r.pid)))
    out.push("frontmost");
  if (r.eventName === "fired") out.push("watchdog fired");
  return out;
};
const kill = (pid) =>
  cp.spawnSync("taskkill.exe", ["/T", "/F", "/PID", String(pid)], { windowsHide: true });
function watch(pid) {
  const existing = watches.find((w) => w.pid === pid);
  if (existing) return existing;
  const monitor = process.env.SCREENPLAY_WINDOW_MONITOR;
  if (!monitor || !fs.existsSync(monitor)) throw new Error("An external watchdog is required");
  fs.mkdirSync(directory, { recursive: true });
  if (fs.existsSync(stopFile)) {
    kill(pid);
    throw new Error(`Earlier watchdog violation: ${stopFile}`);
  }
  const ready = path.join(directory, `${pid}.ready`);
  fs.rmSync(ready, { force: true });
  const logfile = path.join(directory, `${pid}.jsonl`);
  const fd = fs.openSync(logfile, "a");
  const proc = originalSpawn(monitor, ["600", String(pid), String(process.pid)], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      SCREENPLAY_MONITOR_READY: ready,
      SCREENPLAY_MONITOR_OUTPUT: path.join(directory, `${pid}.native.jsonl`),
    },
  });
  const w = { pid, proc, samples: 0, violations: [], stopping: false, logfile };
  watches.push(w);
  const fail = (message) => {
    w.violations.push(message);
    fs.writeFileSync(stopFile, message);
    kill(pid);
  };
  createLines(proc.stdout, (line) => {
    fs.writeSync(fd, line + "\n");
    try {
      const r = JSON.parse(line);
      if (r.electronWindows) w.samples++;
      const bad = violationsOf(r, pid);
      if (bad.length) fail(`${bad.join(", ")}: ${line}`);
    } catch (error) {
      fail(`Invalid watchdog output: ${error.message}`);
    }
  });
  proc.stderr.on("data", (data) =>
    fs.writeSync(fd, JSON.stringify({ stderr: String(data) }) + "\n"),
  );
  proc.on("error", (error) => fail(`Watchdog error: ${error.message}`));
  proc.stdin.on("error", (error) => {
    if (!w.stopping) fail(`Watchdog input error: ${error.message}`);
  });
  proc.on("exit", (code) => {
    if (!w.stopping) fail(`Watchdog exited unexpectedly (${code})`);
  });
  proc.once("close", () => fs.closeSync(fd));
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(ready) && Date.now() < deadline) Atomics.wait(pause, 0, 0, 10);
  if (!fs.existsSync(ready)) {
    fail("Watchdog did not become ready");
    throw new Error(w.violations.at(-1));
  }
  return w;
}
function createLines(input, callback) {
  readline.createInterface({ input }).on("line", callback);
}
async function stopAll() {
  await Promise.all(
    watches.map(
      (w) =>
        new Promise((resolve) => {
          if (w.proc.exitCode !== null) return resolve();
          w.stopping = true;
          w.proc.once("exit", resolve);
          w.proc.stdin.end("stop\n");
        }),
    ),
  );
}
// For each CLI subprocess, session daemon, and export verification, attach at spawn too.
if (process.platform === "win32" && process.env.SCREENPLAY_WINDOW_MONITOR) {
  cp.spawn = function (file, args, options) {
    const electron = Array.isArray(args) && args.some((a) => /^--inspect-brk(?:=|$)/.test(a));
    if (electron && fs.existsSync(stopFile))
      throw new Error(`Earlier watchdog violation: ${stopFile}`);
    const child = originalSpawn(file, args, options);
    if (electron && child.pid) {
      const w = watch(child.pid);
      const profile = args
        .find((a) => a.startsWith("--user-data-dir="))
        ?.slice("--user-data-dir=".length);
      fs.writeFileSync(
        path.join(directory, `${child.pid}.launch.json`),
        JSON.stringify(
          {
            pid: child.pid,
            runnerPid: process.pid,
            monitorPid: w.proc.pid,
            exe: file,
            args,
            profile,
          },
          null,
          2,
        ),
      );
      child.once("exit", () => {
        const deadline = Date.now() + 15000;
        const timer = setInterval(() => {
          // Keep watching through screenplay's own reaper/profile deletion. A watchdog ending
          // too early would mask a helper the product left running by killing it itself.
          if (!profile || !fs.existsSync(profile) || Date.now() > deadline) {
            clearInterval(timer);
            w.stopping = true;
            w.proc.stdin.end("stop\n");
          }
        }, 100);
        timer.unref();
      });
    }
    return child;
  };
  require("node:module").syncBuiltinESMExports();
}
module.exports = { watch, watches, stopAll, violationsOf };
