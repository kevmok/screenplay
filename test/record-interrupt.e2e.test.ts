import { afterEach, test } from "vitest";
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
const app = pathToFileURL(resolve("test/fixtures/app.html")).href;
const chromiumWith = (marker: string) =>
  execFileSync("ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8" })
    .split("\n")
    .filter((l) => l.includes(`--screenplay-test-marker=${marker}`));

/** Markers of the browsers a test started, so none is left behind, stopped or not. */
const markers: string[] = [];
afterEach(() => {
  for (const line of markers.splice(0).flatMap(chromiumWith)) {
    const pid = Number(line.trim().split(/\s+/)[0]);
    try {
      process.kill(pid, "SIGCONT");
      process.kill(pid, "SIGKILL");
    } catch {
      // Gone already, as it should be.
    }
  }
});

/** A run of `args` under tsx, as a shell starts it, with what it prints on stderr. */
function run(args: string[]) {
  const out = mkdtempSync(join(tmpdir(), "screenplay-interrupt-"));
  const marker = `screenplay-interrupt-${process.pid}-${Date.now()}`;
  markers.push(marker);
  const child = spawn(process.execPath, ["--import", "tsx", ...args.map((a) => a.replace("$OUT", out).replace("$MARKER", marker))], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, SCREENPLAY_TEST_URL: app, SCREENPLAY_TEST_MARKER: marker },
  });
  let log = "";
  child.stderr.setEncoding("utf8").on("data", (d: string) => (log += d));
  const exited = new Promise<{ code: number | null; at: number }>((r) => child.on("exit", (code) => r({ code, at: Date.now() })));
  return {
    out,
    marker,
    child,
    log: () => log,
    exited,
    async waitFor(text: string) {
      for (let waited = 0; !log.includes(text); waited += 100) {
        assert.ok(waited < 40_000, `never printed ${JSON.stringify(text)}:\n${log}`);
        await sleep(100);
      }
    },
    /** Stop the Chromium browser process, the run's child, as a hung browser stops answering. */
    hangBrowser() {
      const pid = Number(execFileSync("pgrep", ["-P", String(child.pid), "-f", marker], { encoding: "utf8" }).trim().split("\n")[0]);
      process.kill(pid, "SIGSTOP");
    },
  };
}

const manifestOf = (out: string) => decodeManifestSync(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")));

/** The take was saved as one that renders: its frames are on disk, and it plans like any other. */
function assertSaved(out: string) {
  const manifest = manifestOf(out);
  assert.ok(manifest.frames.length > 5, `${manifest.frames.length} frames`);
  for (const f of manifest.frames) assert.ok(existsSync(join(out, "frames", f.file)), `${f.file} is listed but not on disk`);
  assert.ok(planRender(manifest, resolveConfig(manifest.config)).instructions.length > 0);
  return manifest;
}

/** Chromium went with the process, whether its finalizer closed it or the exit killed it. */
async function assertNoChromium(marker: string) {
  let left = chromiumWith(marker);
  for (let waited = 0; left.length && waited < 3000; waited += 250) {
    await sleep(250);
    left = chromiumWith(marker);
  }
  assert.deepEqual(left, [], "Chromium was left running");
}

test.skipIf(!hasChromium)("Ctrl-C mid-take saves the manifest, keeps the frames, closes the browser and exits 130", async () => {
  const take = run(["test/fixtures/interrupt-take.ts", "$OUT", "$MARKER", app]);
  await take.waitFor("Recording start");
  // Long enough for a few scrolls' worth of frames to reach the disk.
  await sleep(1500);
  take.child.kill("SIGINT");
  const { code } = await take.exited;

  assert.equal(code, 130, take.log());
  assert.match(take.log(), /Stopped by SIGINT\. The \d+ frames captured so far were kept\. `screenplay render .+` renders them as a partial video\./);
  assertSaved(take.out);
  await assertNoChromium(take.marker);
});

test.skipIf(!hasChromium)("Ctrl-C with a browser that stopped answering still saves the take, as long as it ran, within seconds", async () => {
  const take = run(["src/cli.ts", "record", "test/fixtures/endless-take.ts", "--no-session", "--no-render", "-o", "$OUT"]);
  await take.waitFor("Recording start");
  await sleep(1500);
  take.hangBrowser();
  await sleep(300);
  const signalled = Date.now();
  take.child.kill("SIGINT");
  const { code, at } = await take.exited;

  assert.equal(code, 130, take.log());
  // The stop waits 1.5s for Chromium and the close 2s more; 0.2.0 took 3s.
  assert.ok(at - signalled < 6000, `exited ${at - signalled}ms after the signal`);
  assert.match(take.log(), /Stopped by SIGINT\. Chromium did not answer the screencast's stop within 1\.5s\. The take was saved from the frames already on disk\. The \d+ frames captured so far were kept\./);
  const manifest = assertSaved(take.out);
  // The take ends at the signal: frames stopped 300ms before it, and the wait for the browser is not in the video.
  const last = manifest.frames.at(-1)!.t;
  assert.ok(manifest.duration - last < 1000, `duration ${manifest.duration}, last frame at ${last}`);
  await assertNoChromium(take.marker);
});

test.skipIf(!hasChromium)("a second signal ends the process at once, saving what is on disk and saying so", async () => {
  const take = run(["test/fixtures/interrupt-take.ts", "$OUT", "$MARKER", app]);
  await take.waitFor("Recording start");
  await sleep(1500);
  take.hangBrowser();
  await sleep(300);
  take.child.kill("SIGINT");
  // The first is waiting on the browser now, and would for seconds.
  await sleep(400);
  const second = Date.now();
  take.child.kill("SIGTERM");
  const { code, at } = await take.exited;

  assert.equal(code, 143, take.log());
  assert.ok(at - second < 1000, `exited ${at - second}ms after the second signal`);
  assert.match(take.log(), /Stopped by a second SIGTERM, without waiting for the first to finish\. The take was saved from the \d+ frames already on disk; any still being written were left out\./);
  assertSaved(take.out);
  // The browser was stopped, so nothing closed it: the exit killed it.
  await assertNoChromium(take.marker);
});

test.skipIf(!hasChromium)("an interrupted dry run writes steps.json and the contact sheet for the steps that ran", async () => {
  const dry = run(["src/cli.ts", "dry-run", "test/fixtures/interrupt-dry-run.ts", "--no-session", "-o", "$OUT"]);
  await dry.waitFor("  3. scroll");
  dry.child.kill("SIGINT");
  const { code } = await dry.exited;

  assert.equal(code, 130, dry.log());
  const stepsFile = join(dry.out, "dry-run", "steps.json");
  assert.match(dry.log(), /Stopped by SIGINT after step 3; the steps after it did not run\. Steps -> .+steps\.json/);
  const result = JSON.parse(readFileSync(stepsFile, "utf8"));
  assert.deepEqual(result.steps.map((s: { name: string }) => s.name), ["goto", "click", "scroll"]);
  assert.match(result.error, /^Stopped by SIGINT after step 3/);
  for (const s of result.steps) assert.ok(existsSync(join(dry.out, "dry-run", s.file)), `${s.file} is listed but not on disk`);
  assert.ok(existsSync(join(dry.out, "dry-run", "contact-sheet.jpg")), "no contact sheet");
  await assertNoChromium(dry.marker);
});
