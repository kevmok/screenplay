import { afterAll, beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, unwatchFile, watchFile } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { decodeManifestSync } from "../src/schema/manifest.js";
import { resolveConfig } from "../src/config.js";
import { planRender } from "../src/compositor/render.js";
import { CLI } from "./e2e.js";

const hasChromium = existsSync(chromium.executablePath());
const app = pathToFileURL(resolve("test/fixtures/app.html")).href;
/** The Chromium browser process started with `marker`, as `pid command`. One exiting, or exited and not yet reaped, is not running. */
const chromiumWith = (marker: string) =>
  execFileSync("ps", ["-ax", "-o", "pid=,state=,command="], { encoding: "utf8" })
    .split("\n")
    .filter((l) => l.includes(`--screenplay-test-marker=${marker}`) && !/^\s*\d+\s+[ZE]/.test(l))
    .map((l) => l.replace(/^(\s*\d+)\s+\S+/, "$1"));

/**
 * The port and path of the DevTools server of the Chromium using `profile`, from the
 * DevToolsActivePort it writes there. Chromium writes it once that server is up, on a thread of
 * its own, which on a busy machine can be after the take has started.
 */
const devtoolsAt = (profile: string) =>
  new Promise<{ port: string; path: string }>((ok) => {
    const file = join(profile, "DevToolsActivePort");
    const read = () => {
      const [port, path] = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
      if (!port || !path) return;
      unwatchFile(file, read);
      ok({ port, path });
    };
    // Watched before it is read, so a file written in between is not missed. By its stat: a
    // folder watch on macOS starts late, and misses a file written before it has.
    watchFile(file, { interval: 50 }, read);
    read();
  });

/** Markers of the browsers a run started, so none is left behind, stopped or not. */
const markers: string[] = [];
afterAll(() => {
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

/** A `node` run of `args`, as a shell starts it, with what it prints on stderr. */
function run(args: readonly string[]) {
  const out = mkdtempSync(join(tmpdir(), "screenplay-interrupt-"));
  const marker = `screenplay-interrupt-${process.pid}-${Date.now()}`;
  markers.push(marker);
  const child = spawn(
    process.execPath,
    args.map((a) => a.replace("$OUT", out).replace("$MARKER", marker)),
    {
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, SCREENPLAY_TEST_URL: app, SCREENPLAY_TEST_MARKER: marker },
    },
  );
  let log = "";
  child.stderr.setEncoding("utf8").on("data", (d: string) => (log += d));
  const exited = new Promise<{ code: number | null; at: number }>((r) =>
    child.on("exit", (code) => r({ code, at: Date.now() })),
  );
  return {
    out,
    marker,
    child,
    log: () => log,
    exited,
    /** Settles once the run has printed `text`; fails if it exits first. */
    waitFor(text: string) {
      return new Promise<void>((ok, fail) => {
        const look = () => {
          if (!log.includes(text)) return;
          stop();
          ok();
        };
        const gone = () => {
          stop();
          fail(new Error(`exited before printing ${JSON.stringify(text)}:\n${log}`));
        };
        const stop = () => {
          child.stderr.off("data", look);
          child.off("exit", gone);
        };
        child.stderr.on("data", look);
        child.on("exit", gone);
        look();
      });
    },
    /**
     * Settles once the run's Chromium has exited. Connected to the browser's DevTools while it is
     * running, so the connection closes when the process does, however it goes. The browser was
     * started with a debugging port of 0, so its profile says which one it picked.
     */
    async browserGone() {
      const [line] = chromiumWith(marker);
      const profile = /--user-data-dir=(\S+)/.exec(line ?? "")?.[1];
      assert.ok(profile, `no Chromium with a profile for ${marker}:\n${line}`);
      const { port, path } = await devtoolsAt(profile);
      const devtools = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      const closed = new Promise<void>((ok) => devtools.addEventListener("close", () => ok()));
      await new Promise((ok, fail) => {
        devtools.addEventListener("open", ok);
        devtools.addEventListener("error", fail);
      });
      return { closed };
    },
    /** Stop the Chromium browser process, the run's child, as a hung browser stops answering, and see that it has. */
    hangBrowser() {
      const pid = Number(
        execFileSync("pgrep", ["-P", String(child.pid), "-f", marker], { encoding: "utf8" })
          .trim()
          .split("\n")[0],
      );
      process.kill(pid, "SIGSTOP");
      const state = () =>
        execFileSync("ps", ["-o", "state=", "-p", String(pid)], { encoding: "utf8" }).trim();
      // The stop lands as the browser is next scheduled, which is at once; ps says T once it has.
      for (let looked = 0; !state().startsWith("T"); looked++)
        assert.ok(looked < 50, `Chromium ${pid} is ${state()}, not stopped`);
    },
  };
}

const manifestOf = (out: string) =>
  decodeManifestSync(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")));

/** The take was saved as one that renders: its frames are on disk, and it plans like any other. */
function assertSaved(out: string) {
  const manifest = manifestOf(out);
  assert.ok(manifest.frames.length > 5, `${manifest.frames.length} frames`);
  for (const f of manifest.frames)
    assert.ok(existsSync(join(out, "frames", f.file)), `${f.file} is listed but not on disk`);
  assert.ok(planRender(manifest, resolveConfig(manifest.config)).instructions.length > 0);
  return manifest;
}

/** A run stopped by the hook, as it ended. */
interface Ended {
  out: string;
  code: number | null;
  /** When the process exited, and when the signal that should end it was sent. */
  at: number;
  signalled: number;
  log: string;
  /** Chromium processes left running once both the run and its browser had exited. */
  left: string[];
}

/** The run, once it and its browser have exited. A browser left running holds this until the hook's timeout. */
const end = async (
  take: ReturnType<typeof run>,
  browser: { closed: Promise<void> },
  signalled: number,
): Promise<Ended> => {
  const { code, at } = await take.exited;
  await browser.closed;
  return { out: take.out, code, at, signalled, log: take.log(), left: chromiumWith(take.marker) };
};

describe("Ctrl-C mid-take", () => {
  let take: Ended;
  beforeAll(async () => {
    if (!hasChromium) return;
    const running = run([
      "--import",
      "tsx",
      "test/fixtures/interrupt-take.ts",
      "$OUT",
      "$MARKER",
      app,
    ]);
    await running.waitFor("Recording start");
    const browser = await running.browserGone();
    // A few scrolls' worth of frames on disk.
    await running.waitFor("Scrolled down and up 2 times");
    const signalled = Date.now();
    running.child.kill("SIGINT");
    take = await end(running, browser, signalled);
  }, 60_000);

  test.skipIf(!hasChromium)(
    "saves the manifest, keeps the frames, closes the browser and exits 130",
    () => {
      assert.equal(take.code, 130, take.log);
      assert.match(
        take.log,
        /Stopped by SIGINT\. The \d+ frames captured so far were kept\. `screenplay render .+` renders them as a partial video\./,
      );
      assertSaved(take.out);
      // Chromium went with the process, whether its finalizer closed it or the exit killed it.
      assert.deepEqual(take.left, [], "Chromium was left running");
    },
  );
});

describe("Ctrl-C with a browser that stopped answering", () => {
  let take: Ended;
  beforeAll(async () => {
    if (!hasChromium) return;
    const running = run([
      ...CLI,
      "record",
      "test/fixtures/endless-take.ts",
      "--no-session",
      "--no-render",
      "-o",
      "$OUT",
    ]);
    await running.waitFor("Recording start");
    const browser = await running.browserGone();
    await running.waitFor("Scrolled down and up 2 times");
    running.hangBrowser();
    const signalled = Date.now();
    running.child.kill("SIGINT");
    take = await end(running, browser, signalled);
  }, 60_000);

  test.skipIf(!hasChromium)("still saves the take, as long as it ran, within seconds", () => {
    assert.equal(take.code, 130, take.log);
    // The stop waits 1.5s for Chromium and the close 2s more; 0.2.0 took 3s.
    assert.ok(
      take.at - take.signalled < 6000,
      `exited ${take.at - take.signalled}ms after the signal`,
    );
    assert.match(
      take.log,
      /Stopped by SIGINT\. Chromium did not answer the screencast's stop within 1\.5s\. The take was saved from the frames already on disk\. The \d+ frames captured so far were kept\./,
    );
    const manifest = assertSaved(take.out);
    // The take ends at the signal: frames stopped with the browser just before it, and the wait for the browser is not in the video.
    const last = manifest.frames.at(-1)!.t;
    assert.ok(
      manifest.duration - last < 1000,
      `duration ${manifest.duration}, last frame at ${last}`,
    );
    assert.deepEqual(take.left, [], "Chromium was left running");
  });
});

describe("a second signal", () => {
  let take: Ended;
  beforeAll(async () => {
    if (!hasChromium) return;
    const running = run([
      "--import",
      "tsx",
      "test/fixtures/interrupt-take.ts",
      "$OUT",
      "$MARKER",
      app,
    ]);
    await running.waitFor("Recording start");
    const browser = await running.browserGone();
    await running.waitFor("Scrolled down and up 2 times");
    running.hangBrowser();
    running.child.kill("SIGINT");
    // The first is taken, and waiting on the browser now, which would take seconds.
    await running.waitFor("SIGINT taken");
    const second = Date.now();
    running.child.kill("SIGTERM");
    take = await end(running, browser, second);
  }, 60_000);

  test.skipIf(!hasChromium)(
    "ends the process at once, saving what is on disk and saying so",
    () => {
      assert.equal(take.code, 143, take.log);
      assert.ok(
        take.at - take.signalled < 1000,
        `exited ${take.at - take.signalled}ms after the second signal`,
      );
      assert.match(
        take.log,
        /Stopped by a second SIGTERM, without waiting for the first to finish\. The take was saved from the \d+ frames already on disk; any still being written were left out\./,
      );
      assertSaved(take.out);
      // The browser was stopped, so nothing closed it: the exit killed it.
      assert.deepEqual(take.left, [], "Chromium was left running");
    },
  );
});

describe("an interrupted dry run", () => {
  let dry: Ended;
  beforeAll(async () => {
    if (!hasChromium) return;
    const running = run([
      ...CLI,
      "dry-run",
      "test/fixtures/interrupt-dry-run.ts",
      "--no-session",
      "-o",
      "$OUT",
    ]);
    await running.waitFor("  3. scroll");
    const browser = await running.browserGone();
    const signalled = Date.now();
    running.child.kill("SIGINT");
    dry = await end(running, browser, signalled);
  }, 60_000);

  test.skipIf(!hasChromium)(
    "writes steps.json and the contact sheet for the steps that ran",
    () => {
      assert.equal(dry.code, 130, dry.log);
      const stepsFile = join(dry.out, "dry-run", "steps.json");
      assert.match(
        dry.log,
        /Stopped by SIGINT after step 3; the steps after it did not run\. Steps -> .+steps\.json/,
      );
      const result = JSON.parse(readFileSync(stepsFile, "utf8"));
      assert.deepEqual(
        result.steps.map((s: { name: string }) => s.name),
        ["goto", "click", "scroll"],
      );
      assert.match(result.error, /^Stopped by SIGINT after step 3/);
      for (const s of result.steps)
        assert.ok(
          existsSync(join(dry.out, "dry-run", s.file)),
          `${s.file} is listed but not on disk`,
        );
      assert.ok(existsSync(join(dry.out, "dry-run", "contact-sheet.jpg")), "no contact sheet");
      assert.deepEqual(dry.left, [], "Chromium was left running");
    },
  );
});
