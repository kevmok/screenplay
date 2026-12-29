#!/usr/bin/env node
/**
 * Verifies the Windows Blood `screenplay-engine.exe` binary end-to-end:
 *   1. `--version` banner matches `package.json` (or `--version <ver>`).
 *   2. PE import table (`llvm-readobj --coff-imports`) links ONLY Windows OS system DLLs.
 *   3. JSON-lines protocol smoke checks (`hello`, malformed JSON, unknown cmd, `launch`, `captureStop`, `quit`).
 *   4. Optional `--fixture <MonitorFixture.exe>`: real live covered WinForms fixture driving
 *      `windows`, `inventory`, `rects`, `act` (`press`, `selectAll`, `type`, `setValue`,
 *      `setRange`, `menu`), `screenshot` (JPEG magic + no-overwrite), and `captureStart`/`captureStop`.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkgVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    version: { type: "string" },
    fixture: { type: "string" },
    readobj: { type: "string" },
  },
});

const exe = resolve(positionals[0] || join(root, "blood-render/target/screenplay-engine.exe"));
const expectedVersion = values.version ?? pkgVersion;
const readobj = values.readobj || "llvm-readobj";

if (!existsSync(exe)) {
  console.error(`Missing Windows binary: ${exe}`);
  process.exit(1);
}

// 1. Check --version banner.
const versionOut = execFileSync(exe, ["--version"], { encoding: "utf8" }).trim();
console.log(`VERSION: ${versionOut}`);
assert.equal(versionOut, `screenplay-engine ${expectedVersion}`);

// 2. Verify PE import table contains zero non-OS external DLLs.
const SYSTEM_DLLS = new Set([
  "kernel32.dll",
  "user32.dll",
  "gdi32.dll",
  "ole32.dll",
  "oleaut32.dll",
  "advapi32.dll",
  "ntdll.dll",
  "dwmapi.dll",
  "wtsapi32.dll",
  "d3d11.dll",
  "dxgi.dll",
  "windowscodecs.dll",
  "bcrypt.dll",
  "bcryptprimitives.dll",
  "ws2_32.dll",
  "shell32.dll",
  "shlwapi.dll",
  "combase.dll",
  "rpcrt4.dll",
  "ucrtbase.dll",
  "vcruntime140.dll",
  "vcruntime140_1.dll",
  "msvcrt.dll",
  "secur32.dll",
  "crypt32.dll",
  "userenv.dll",
  "powrprof.dll",
  "winmm.dll",
  "dbghelp.dll",
]);

let importedDlls = [];
try {
  const importsOut = execFileSync(readobj, ["--coff-imports", exe], { encoding: "utf8" });
  importedDlls = [...importsOut.matchAll(/^\s*Name:\s*(\S+\.dll)\s*$/gim)].map((m) =>
    m[1].toLowerCase(),
  );
} catch (err) {
  if (err?.code !== "ENOENT") throw err;
  const dumpOut = execFileSync("dumpbin", ["/NOLOGO", "/DEPENDENTS", exe], { encoding: "utf8" });
  importedDlls = [...dumpOut.matchAll(/^\s+(\S+\.dll)\s*$/gim)].map((m) => m[1].toLowerCase());
}
assert.ok(importedDlls.length > 0, `Expected PE imports from ${readobj}/dumpbin, got none`);
console.log(`PE IMPORTS (${importedDlls.length}): ${importedDlls.join(", ")}`);
const nonSystem = importedDlls.filter(
  (dll) =>
    !SYSTEM_DLLS.has(dll) && !dll.startsWith("api-ms-win-") && !dll.startsWith("ext-ms-win-"),
);
assert.deepEqual(
  nonSystem,
  [],
  `Unexpected non-system DLL imports in screenplay-engine.exe: ${nonSystem.join(", ")}`,
);

class JsonLinesProc {
  constructor(bin, args) {
    this.proc = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.stderr = "";
    this.proc.stderr.on("data", (d) => {
      this.stderr += d.toString("utf8");
    });
    this.queue = [];
    this.waiters = [];
    this.closed = false;
    this.exitCode = null;
    this.exitSignal = null;
    createInterface({ input: this.proc.stdout }).on("line", (line) => {
      if (!line.trim()) return;
      const w = this.waiters.shift();
      if (w) w.resolve(line);
      else this.queue.push(line);
    });
    this.proc.once("exit", (code, signal) => {
      this.closed = true;
      this.exitCode = code;
      this.exitSignal = signal;
      for (const w of this.waiters.splice(0)) {
        w.reject(new Error(`${bin} exited (${code ?? signal}). stderr: ${this.stderr}`));
      }
    });
  }
  sendRaw(line) {
    this.proc.stdin.write(`${line}\n`);
    return new Promise((resolveLine, rejectLine) => {
      if (this.queue.length) return resolveLine(this.queue.shift());
      if (this.closed) return rejectLine(new Error(`process closed. stderr: ${this.stderr}`));
      const timer = setTimeout(
        () => rejectLine(new Error(`timeout waiting for reply to ${line}. stderr: ${this.stderr}`)),
        20_000,
      );
      this.waiters.push({
        resolve: (l) => {
          clearTimeout(timer);
          resolveLine(l);
        },
        reject: (e) => {
          clearTimeout(timer);
          rejectLine(e);
        },
      });
    });
  }
  async request(obj) {
    return JSON.parse(await this.sendRaw(JSON.stringify(obj)));
  }
  async close({ expectZero = true } = {}) {
    this.proc.stdin.end();
    let timedOut = false;
    await new Promise((r) => {
      if (this.closed) return r();
      const t = setTimeout(() => {
        timedOut = true;
        this.proc.kill();
        r();
      }, 5_000);
      this.proc.once("exit", () => {
        clearTimeout(t);
        r();
      });
    });
    if (expectZero) {
      assert.equal(
        timedOut,
        false,
        `Process did not exit cleanly after quit. stderr: ${this.stderr}`,
      );
      assert.equal(
        this.exitCode,
        0,
        `Expected exit code 0, got code=${this.exitCode} signal=${this.exitSignal}. stderr: ${this.stderr}`,
      );
    }
  }
}

// 3. Protocol smoke checks (always run).
{
  const engine = new JsonLinesProc(exe, ["native"]);
  let smokeOk = false;
  try {
    const r1 = await engine.request({ id: 1, cmd: "hello" });
    assert.equal(r1.id, 1);
    assert.equal(r1.ok, true);
    assert.equal(r1.result.os, "windows");
    assert.equal(r1.result.version, expectedVersion);
    assert.equal(r1.result.permissions.accessibility, true);

    const r2 = JSON.parse(await engine.sendRaw("not-json"));
    assert.equal(r2.ok, false);
    assert.equal(r2.error.code, "bad_json");

    const r3 = await engine.request({ id: 2, cmd: "dance" });
    assert.equal(r3.id, 2);
    assert.equal(r3.ok, false);
    assert.equal(r3.error.code, "unknown_cmd");

    const r4 = await engine.request({ id: 3, cmd: "windows", app: { name: "explorer" } });
    assert.equal(r4.id, 3);
    assert.equal(r4.ok, true);
    assert.ok(Array.isArray(r4.result));

    const r5 = await engine.request({ id: 4, cmd: "launch", app: { name: "notepad" } });
    assert.equal(r5.id, 4);
    assert.equal(r5.ok, false);
    assert.equal(r5.error.code, "no_background_launch");

    const r6 = await engine.request({ id: 5, cmd: "captureStop" });
    assert.equal(r6.id, 5);
    assert.equal(r6.ok, false);
    assert.equal(r6.error.code, "capture_not_running");

    const r7 = await engine.request({ id: 6, cmd: "quit" });
    assert.equal(r7.id, 6);
    assert.equal(r7.ok, true);
    smokeOk = true;
    console.log("PASS: Windows protocol smoke checks (7/7)");
  } finally {
    await engine.close({ expectZero: smokeOk });
  }
}

// 4. Live covered WinForms fixture end-to-end checks (UIA + act + WIC JPEG screenshot + WGC capture).
if (values.fixture) {
  const fixtureExe = resolve(values.fixture);
  assert.ok(existsSync(fixtureExe), `Missing fixture binary: ${fixtureExe}`);
  const work = mkdtempSync(join(tmpdir(), "screenplay-win-e2e-"));
  const monLogs = join(work, "monitor");
  mkdirSync(monLogs, { recursive: true });
  const monitor = new JsonLinesProc(fixtureExe, [monLogs]);
  const engine = new JsonLinesProc(exe, ["native"]);
  let id = 100;
  const call = async (cmd, params = {}) => {
    const reqId = ++id;
    const reply = await engine.request({ id: reqId, cmd, ...params });
    assert.equal(reply.id, reqId);
    return reply;
  };
  const mustOk = async (label, cmd, params = {}) => {
    const reply = await call(cmd, params);
    assert.equal(reply.ok, true, `${label} failed: ${JSON.stringify(reply)}`);
    return reply.result;
  };
  let fixtureOk = false;

  try {
    const f = await monitor.request({ op: "fixture" });
    assert.ok(f.pid > 0 && f.windowId, `Bad fixture reply: ${JSON.stringify(f)}`);
    const windowId = String(f.windowId);
    console.log(`FIXTURE: pid=${f.pid} windowId=${windowId}`);

    const wins = await mustOk("windows", "windows", { app: { pid: f.pid } });
    const win = wins.find((w) => w.windowId === windowId);
    assert.ok(win, `Fixture window ${windowId} missing from ${JSON.stringify(wins)}`);
    assert.ok(win.bounds.width > 100 && win.bounds.height > 100);

    const inv = await mustOk("inventory", "inventory", { windowId });
    assert.ok(Array.isArray(inv.nodes) && inv.nodes.length >= 4, JSON.stringify(inv));
    const byId = (name) => {
      const n = inv.nodes.find((node) => node.id === name);
      assert.ok(n, `Missing node id=${name} in ${JSON.stringify(inv.nodes.map((x) => x.id))}`);
      return n;
    };
    const applyNode = byId("Apply");
    const textNode = byId("DemoText");
    const sliderNode = byId("Intensity");
    assert.equal(applyNode.role, "button");
    assert.equal(textNode.role, "textbox");
    assert.equal(sliderNode.role, "slider");
    console.log(`PASS: inventory (${inv.nodes.length} nodes)`);

    const rectsRes = await mustOk("rects", "rects", {
      windowId,
      targets: [{ ref: applyNode.ref }, { id: "DemoText" }, { role: "slider", name: "Intensity" }],
    });
    assert.equal(rectsRes.rects.length, 3);
    for (const r of rectsRes.rects) {
      assert.ok(r && r.width > 0 && r.height > 0, `Invalid rect in ${JSON.stringify(rectsRes)}`);
    }
    console.log("PASS: rects (ref, id, role+name)");

    const pressRes = await mustOk("act press", "act", {
      windowId,
      target: { id: "Apply" },
      verb: "press",
    });
    assert.equal(pressRes.verified, true);
    assert.match(pressRes.effect, /Presses: 1/);

    const selRes = await mustOk("act selectAll", "act", {
      windowId,
      target: { id: "DemoText" },
      verb: "selectAll",
    });
    assert.equal(selRes.verified, true);

    const typeRes = await mustOk("act type", "act", {
      windowId,
      target: { id: "DemoText" },
      verb: "type",
      args: { text: "hello" },
    });
    assert.equal(typeRes.verified, true);

    const setRes = await mustOk("act setValue", "act", {
      windowId,
      target: { id: "DemoText" },
      verb: "setValue",
      args: { value: "updated" },
    });
    assert.equal(setRes.verified, true);

    const rangeRes = await mustOk("act setRange", "act", {
      windowId,
      target: { id: "Intensity" },
      verb: "setRange",
      args: { value: 65 },
    });
    assert.equal(rangeRes.verified, true);

    const menuRes = await mustOk("act menu", "act", {
      windowId,
      verb: "menu",
      args: { path: ["Demo", "Increment"] },
    });
    assert.equal(menuRes.verified, true);
    assert.match(menuRes.effect, /Menu count: 1/);
    console.log("PASS: live UIA act (press, selectAll, type, setValue, setRange, menu)");

    // Screenshot (WGC + D3D11 + WIC JPEG) + no-overwrite check.
    const shotPath = join(work, "shot.jpg");
    const shot = await mustOk("screenshot", "screenshot", {
      windowId,
      path: shotPath,
      format: "jpeg",
      quality: 90,
      cursor: false,
      filter: "window",
    });
    assert.ok(shot.width > 100 && shot.height > 100, JSON.stringify(shot));
    const shotBytes = readFileSync(shotPath);
    assert.ok(shotBytes.length > 1000, `Screenshot too small: ${shotBytes.length} bytes`);
    assert.equal(shotBytes[0], 0xff);
    assert.equal(shotBytes[1], 0xd8);
    console.log(
      `PASS: live WGC screenshot (${shot.width}x${shot.height}, ${shotBytes.length} bytes)`,
    );

    const overwriteAttempt = await call("screenshot", {
      windowId,
      path: shotPath,
      format: "jpeg",
      quality: 90,
      cursor: false,
      filter: "window",
    });
    assert.equal(
      overwriteAttempt.ok,
      false,
      "Expected screenshot to refuse overwriting existing file",
    );
    assert.ok(readFileSync(shotPath).equals(shotBytes), "Existing screenshot bytes changed!");

    // Live WGC video frame recording (captureStart -> press -> captureStop).
    const framesDir = join(work, "frames");
    const started = await mustOk("captureStart", "captureStart", {
      windowId,
      dir: framesDir,
      format: "jpeg",
      quality: 85,
      cursor: false,
      fps: 30,
      filter: "window",
    });
    assert.ok(started.width > 100 && started.height > 100);
    await mustOk("act press during capture", "act", {
      windowId,
      target: { id: "Apply" },
      verb: "press",
    });
    await new Promise((r) => setTimeout(r, 400));
    const stopped = await mustOk("captureStop", "captureStop");
    assert.ok(
      Array.isArray(stopped.frames) && stopped.frames.length >= 1,
      `Expected >=1 WGC frame, got ${JSON.stringify(stopped)}`,
    );
    const firstFramePath = join(framesDir, stopped.frames[0].file);
    assert.ok(statSync(firstFramePath).size > 1000);
    const firstFrame = readFileSync(firstFramePath);
    assert.equal(firstFrame[0], 0xff);
    assert.equal(firstFrame[1], 0xd8);
    console.log(
      `PASS: live WGC recording (${stopped.frames.length} frames, ${stopped.frameSize.width}x${stopped.frameSize.height}, dropped=${stopped.dropped})`,
    );

    await mustOk("quit", "quit");
    fixtureOk = true;
  } finally {
    await monitor.request({ op: "quit" }).catch(() => {});
    await monitor.close({ expectZero: false });
    await engine.close({ expectZero: fixtureOk });
    rmSync(work, { recursive: true, force: true });
  }
}

console.log("ALL WINDOWS ENGINE VERIFICATIONS PASSED");
