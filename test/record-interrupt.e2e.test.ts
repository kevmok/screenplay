import { test } from "vitest";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { decodeManifestSync } from "../src/schema/manifest.js";
import { resolveConfig } from "../src/config.js";
import { planRender } from "../src/compositor/render.js";

const hasChromium = existsSync(chromium.executablePath());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const chromiumWith = (marker: string) => execFileSync("ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8" }).split("\n").filter((l) => l.includes(marker));

test.skipIf(!hasChromium)("Ctrl-C mid-take saves the manifest, keeps the frames, closes the browser and exits 130", async () => {
  const out = mkdtempSync(join(tmpdir(), "screenplay-interrupt-"));
  const marker = `screenplay-interrupt-${process.pid}-${Date.now()}`;
  const app = pathToFileURL(resolve("test/fixtures/app.html")).href;
  const child = spawn(process.execPath, ["--import", "tsx", "test/fixtures/interrupt-take.ts", out, marker, app], { stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  child.stderr.setEncoding("utf8").on("data", (d: string) => (log += d));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => child.on("exit", (code, signal) => r({ code, signal })));

  for (let waited = 0; !log.includes("Recording start"); waited += 100) {
    assert.ok(waited < 40_000, `the take never started recording:\n${log}`);
    await sleep(100);
  }
  // Long enough for a few scrolls' worth of frames to reach the disk.
  await sleep(1500);
  child.kill("SIGINT");
  const { code } = await exited;

  assert.equal(code, 130, log);
  assert.match(log, /Stopped by SIGINT\. The \d+ frames captured so far were kept\. `screenplay render .+` renders them as a partial video\./);
  const manifest = decodeManifestSync(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")));
  assert.ok(manifest.frames.length > 5, `${manifest.frames.length} frames`);
  for (const f of manifest.frames) assert.ok(existsSync(join(out, "frames", f.file)), `${f.file} is listed but not on disk`);
  // The partial take plans like any other, so it renders.
  assert.ok(planRender(manifest, resolveConfig(manifest.config)).instructions.length > 0);
  // The take's finalizer closed the browser before the process exited.
  let left = chromiumWith(marker);
  for (let waited = 0; left.length && waited < 3000; waited += 250) {
    await sleep(250);
    left = chromiumWith(marker);
  }
  assert.deepEqual(left, [], "Chromium was left running");
});
