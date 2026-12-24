/**
 * A take of a page with a spinner: the page logs each loading indicator as a span on the take's
 * clock, and a render plays the span faster. The page stamps the first frame it draws after it
 * shows or hides one of its indicators, so the spans are checked against the page's own clock, not
 * against how quickly a busy machine got round to the steps.
 */
import { beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import { chromium } from "playwright";
import { record } from "../src/runner/index.js";
import { render, RenderLayer, type RenderResult } from "../src/compositor/render.js";
import { defineScenario } from "../src/scenario.js";
import type { RecordedEvent, RecordingManifest } from "../src/types.js";

const hasChromium = existsSync(chromium.executablePath());

/**
 * "Load" shows a spinner for 1.5 s. "Sync" marks a panel busy for 400 ms, starting 300 ms after
 * the click, so the load starts and ends while the scenario waits, between two steps. The page
 * also holds indicators that never show: one at opacity 0, one with no size, one off screen, one
 * hidden, one inside a parent at opacity 0, and a finished progress bar.
 */
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Loads</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 24px; }
  .spinner { width: 24px; height: 24px; border-radius: 50%; border: 3px solid #36f; border-top-color: transparent; animation: spin .8s linear infinite; }
  @keyframes spin { to { rotate: 360deg; } }
  .faded { opacity: 0; }
  .tiny { width: 0; height: 0; }
  .away { position: absolute; left: -500px; }
  .hid { visibility: hidden; }
  #panel { width: 200px; height: 40px; background: #eee; margin-top: 8px; }
</style></head>
<body>
<h1>Loads</h1>
<button id="load">Load</button>
<button id="sync">Sync</button>
<div class="spinner" id="spin" hidden></div>
<p id="done" hidden>Loaded</p>
<div id="panel"></div>
<div class="spinner faded"></div>
<div class="loading tiny"></div>
<div class="skeleton away" style="width: 100px; height: 20px"></div>
<div class="spinner hid"></div>
<div class="faded"><div class="spinner"></div></div>
<div role="progressbar" aria-valuenow="100" style="width: 100px; height: 8px; background: #36f"></div>
<script>
  // A change is on screen from the next frame the page draws, which a busy machine may hold back.
  window.stamps = {};
  const drawn = (key) => requestAnimationFrame(() => (stamps[key] = Date.now()));
  load.onclick = () => {
    spin.hidden = false;
    drawn("shown");
    setTimeout(() => { spin.hidden = true; done.hidden = false; drawn("hidden"); }, 1500);
  };
  sync.onclick = () => setTimeout(() => {
    panel.setAttribute("aria-busy", "true");
    drawn("busy");
    setTimeout(() => { panel.removeAttribute("aria-busy"); drawn("idle"); }, 400);
  }, 300);
</script>
</body></html>`;

type Loading = Extract<RecordedEvent, { type: "loading" }>;

describe.skipIf(!hasChromium)("loading spans", () => {
  let manifest: RecordingManifest;
  let warnings: string[];
  let stamps: { shown: number; hidden: number; busy: number; idle: number };
  /** Where the take's clock starts, on the page's: known to within `slack` ms. */
  let origin: number;
  let slack: number;
  let fast: RenderResult;
  let real: RenderResult;
  const renderLog: string[] = [];

  // Record the take once, in a browser of its own, and render it twice: with the speed-up and without.
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "screenplay-loading-"));
    writeFileSync(join(dir, "loads.html"), PAGE);
    const url = pathToFileURL(join(dir, "loads.html")).href;
    const scenario = defineScenario(
      {
        name: "loads",
        capture: { pacing: "realtime" },
        viewport: { width: 640, height: 400, deviceScaleFactor: 1 },
        zoom: { auto: false },
        dryRun: { contactSheet: false },
      },
      async (s) => {
        await s.goto(url);
        await s.startRecording();
        // A mark is logged on the take's clock, so the wall-clock moments around it pin the clock down.
        const before = Date.now();
        await s.mark("clock");
        const after = Date.now();
        await s.click({ role: "button", name: "Load" });
        await s.waitFor({ text: "Loaded" });
        await s.wait(500);
        await s.click({ role: "button", name: "Sync" });
        await s.wait(1200);
        await s.stopRecording();
        const mark = s.events.find((e) => e.type === "step" && e.name === "mark")!;
        origin = (before + after) / 2 - mark.t;
        slack = (after - before) / 2;
        stamps = await s.page.evaluate(
          () => (window as unknown as { stamps: typeof stamps }).stamps,
        );
      },
    );
    const take = join(dir, "take");
    ({ manifest, warnings } = await Effect.runPromise(
      record(scenario, { outDir: take, session: false }),
    ));
    const look = { output: { width: 320, height: 200, fps: 30, motionBlur: { enabled: false } } };
    fast = await Effect.runPromise(
      render({
        recordingDir: take,
        outFile: join(dir, "fast.mp4"),
        config: look,
        contactSheet: false,
        log: (l) => void renderLog.push(l),
      }).pipe(Effect.provide(RenderLayer)),
    );
    real = await Effect.runPromise(
      render({
        recordingDir: take,
        outFile: join(dir, "real.mp4"),
        config: { ...look, loading: false },
        contactSheet: false,
      }).pipe(Effect.provide(RenderLayer)),
    );
  }, 90_000);

  const spans = () =>
    manifest.events.filter((e): e is Loading => e.type === "loading").sort((a, b) => a.t - b.t);
  /** A page moment on the take's clock, give or take how well the clock is known plus a frame or three. */
  const near = (take: number, page: number, label: string) => {
    const off = Math.abs(take - (page - origin));
    assert.ok(
      off <= 50 + slack,
      `${label}: the take says ${take.toFixed(0)}, the page ${(page - origin).toFixed(0)} (${off.toFixed(0)} ms apart)`,
    );
  };

  test("the spinner is one span, timed as the page showed and hid it; indicators that never show are not", () => {
    const [spinner] = spans();
    assert.equal(spinner.what, ".spinner");
    near(spinner.t, stamps.shown, "start");
    near(spinner.end, stamps.hidden, "end");
  });

  test("a load that starts and ends while the scenario waits, between steps, is caught", () => {
    const all = spans();
    assert.equal(all.length, 2, JSON.stringify(all));
    assert.equal(all[1].what, "aria-busy");
    near(all[1].t, stamps.busy, "start");
    near(all[1].end, stamps.idle, "end");
  });

  test("the render plays the spinner faster, eased: shorter than real time by what 4x with 250 ms ramps saves", () => {
    const [spinner] = spans();
    const len = spinner.end - spinner.t;
    // Two full ramps cover 2 * 250 * (1 + 4) / 2 = 1250 ms of the take in 500 ms; the rest plays at 4x.
    assert.ok(len >= 1250, `a ${len} ms span`);
    const saved = len - (500 + (len - 1250) / 4);
    assert.ok(
      Math.abs(real.durationMs - fast.durationMs - saved) < 1,
      `${real.durationMs - fast.durationMs} ms shorter, expected ${saved}`,
    );
    // The short busy panel plays in real time: it is under the 1 s minimum.
    assert.match(
      renderLog.join("\n"),
      /Sped up 1 loading span 4x: 1\.\ds of loading indicators play in 0\.\ds/,
    );
  });

  test("the take's review says the spinner will be sped up and how to keep it in real time", () => {
    const loading = warnings.filter((w) => w.includes("loading indicator"));
    assert.equal(loading.length, 1, loading.join("\n"));
    assert.match(
      loading[0],
      /^step 1 \(click [^)]*Load[^)]*\): a loading indicator \(\.spinner\) was on screen for 1\.\ds\. The video plays it 4x faster; `loading: false`/,
    );
  });
});

describe.skipIf(!hasChromium)("loading spans on a page with a clock of its own", () => {
  let manifest: RecordingManifest;
  let stamps: { shown: number; hidden: number };
  // `clean.clock` starts the page's clock in 2026, whatever this machine's says.
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "screenplay-loading-clock-"));
    writeFileSync(join(dir, "loads.html"), PAGE);
    const url = pathToFileURL(join(dir, "loads.html")).href;
    const scenario = defineScenario(
      {
        name: "clock",
        viewport: { width: 640, height: 400, deviceScaleFactor: 1 },
        zoom: { auto: false },
        dryRun: { contactSheet: false },
        clean: { clock: "2026-06-09T09:30:00Z" },
      },
      async (s) => {
        await s.goto(url);
        await s.startRecording();
        await s.click({ role: "button", name: "Load" });
        await s.waitFor({ text: "Loaded" });
        await s.click({ role: "button", name: "Sync" });
        await s.wait(1200);
        await s.stopRecording();
        stamps = await s.page.evaluate(
          () => (window as unknown as { stamps: typeof stamps }).stamps,
        );
      },
    );
    ({ manifest } = await Effect.runPromise(
      record(scenario, { outDir: join(dir, "take"), session: false }),
    ));
  }, 60_000);

  test("fast pacing catches aria-busy starting 300 ms into a wait after a click", () => {
    const busy = manifest.events.find(
      (e): e is Loading => e.type === "loading" && e.what === "aria-busy",
    );
    const up = manifest.events.filter((e) => e.type === "mouseup").at(-1)!;
    assert.ok(busy, "the delayed panel was never seen");
    assert.ok(
      busy.t >= up.t + 240 && busy.t < up.t + 500,
      `panel became busy after ${busy.t - up.t} ms`,
    );
    assert.ok(busy.end > busy.t);
  });

  test("the span is on the take's clock, not the page's", () => {
    const spinner = manifest.events.find((e): e is Loading => e.type === "loading")!;
    const up = manifest.events.find((e) => e.type === "mouseup")!;
    // The spinner shows on the click, which fires on the mouseup.
    assert.ok(
      spinner.t >= up.t - 50 && spinner.t <= up.t + 150,
      `the span starts at ${spinner.t}, the mouseup was at ${up.t}`,
    );
    const len = spinner.end - spinner.t;
    assert.ok(
      Math.abs(len - (stamps.hidden - stamps.shown)) <= 50,
      `a ${len} ms span; the page drew the spinner for ${stamps.hidden - stamps.shown} ms`,
    );
  });
});
