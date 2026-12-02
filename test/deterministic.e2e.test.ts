/**
 * Deterministic capture, end to end. Chromium has begin-frame control only in its headless shell
 * on Linux: there a take is recorded and read; on macOS the take and doctor's probe are refused.
 */
import { assert, beforeAll, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { resolveConfig } from "../src/config.js";
import { deterministicProbe } from "../src/runner/capture.js";
import { record } from "../src/runner/index.js";
import { defineScenario } from "../src/scenario.js";
import type { RecordingManifest } from "../src/types.js";

const hasChromium = existsSync(chromium.executablePath());
const interval = 1000 / 60;

/**
 * A page that spends tens of milliseconds of script on every frame, so Chromium draws slower than
 * 60 fps, and changes on every frame: a count, and a box the take redacts moving across. The loop
 * counts iterations rather than time, since page time stands still while a script runs.
 */
const SLOW_PAGE = `<!doctype html><meta charset="utf-8"><title>Slow</title>
<p id="n">0</p><button onclick="this.textContent = 'Clicked'">Click me</button>
<div id="secret" style="position:absolute;top:150px;width:40px;height:20px;background:red"></div>
<script>
  let n = 0, x = 0;
  const frame = () => {
    for (let i = 0; i < 4e7; i++) x += i;
    document.getElementById("n").textContent = String(++n);
    document.getElementById("secret").style.left = (n % 200) + "px";
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
</script>`;

describe.skipIf(process.platform !== "darwin")("deterministic capture on macOS", () => {
  it.effect("a take is refused before a browser starts, saying why", () =>
    Effect.gen(function* () {
      const scenario = defineScenario({ capture: { mode: "deterministic" } }, async () => {});
      const error = yield* Effect.flip(
        record(scenario, {
          outDir: mkdtempSync(join(tmpdir(), "screenplay-deterministic-")),
          session: false,
        }),
      );
      assert.strictEqual(error._tag, "CaptureError");
      assert.include(error.message, "BeginFrameControl is not supported on MacOS yet");
    }),
  );

  describe.skipIf(!hasChromium)("doctor's probe", () => {
    let why: string | undefined;
    // It launches Chromium, so it runs once, before the test reads its answer.
    beforeAll(async () => {
      why = await Effect.runPromise(deterministicProbe(resolveConfig().browser));
    }, 30_000);

    it("asks Chromium, and reports its refusal", () => {
      assert.include(why, "BeginFrameControl is not supported on MacOS yet");
    });
  });
});

describe.skipIf(process.platform !== "linux" || !hasChromium)("a deterministic take", () => {
  let take: { manifest: RecordingManifest; wallMs: number; clicked: string | null; date: string };
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "screenplay-deterministic-"));
    writeFileSync(join(dir, "slow.html"), SLOW_PAGE);
    let wallMs = 0;
    let clicked: string | null = null;
    let date = "";
    const scenario = defineScenario(
      {
        viewport: { width: 320, height: 200, deviceScaleFactor: 1 },
        zoom: { auto: false },
        capture: { mode: "deterministic" },
        clean: { clock: "2026-06-09T09:30:00" },
        redact: ["#secret"],
      },
      async (s) => {
        await s.goto(pathToFileURL(join(dir, "slow.html")).href);
        date = await s.page.evaluate(() => new Date().toISOString());
        await s.startRecording();
        const wall = Date.now();
        await s.wait(1000);
        wallMs = Date.now() - wall;
        // Stamped as the wait ends.
        await s.caption("Waited");
        await s.click({ role: "button", name: "Click me" });
        clicked = await s.page.textContent("button");
        await s.stopRecording();
      },
    );
    const { manifest } = await Effect.runPromise(
      record(scenario, { outDir: join(dir, "take"), session: false }),
    );
    take = { manifest, wallMs, clicked, date };
  }, 120_000);

  it("a wait lasts its length in page time, however slowly the frames are drawn", () => {
    const { events } = take.manifest;
    const start = events.find((e) => e.type === "recording" && e.state === "start")!.t;
    const waited = events.find((e) => e.type === "caption")!.t;
    assert.isAtLeast(waited - start, 1000);
    assert.isAtMost(waited - start, 1000 + 2 * interval);
    // Drawn slower than 60 fps, the second of page time took longer on the wall clock.
    assert.isAbove(take.wallMs, 1300);
    assert.strictEqual(take.clicked, "Clicked");
  });

  it("clean's clock starts the page's time, with no clock of Playwright's on top", () => {
    // The container's zone is UTC; the take is seconds old when the page reads it.
    assert.match(take.date, /^2026-06-09T09:3\d:/);
  });

  it("every frame is on the 1/60 s grid, and none is missing while the page changes", () => {
    const { frames, events, frameSize } = take.manifest;
    assert.deepStrictEqual(frameSize, { width: 320, height: 200 });
    // Floored to the millisecond, so a frame is never named after its own time.
    for (const f of frames)
      assert.strictEqual(f.t, Math.floor(Math.round(f.t / interval) * interval));
    const start = events.find((e) => e.type === "recording" && e.state === "start")!.t;
    const stop = events.find((e) => e.type === "recording" && e.state === "stop")!.t;
    const recorded = frames.filter((f) => f.t >= start && f.t <= stop);
    assert.isAbove(recorded.length, 60);
    for (let i = 1; i < recorded.length; i++)
      assert.oneOf(recorded[i].t - recorded[i - 1].t, [16, 17]);
  });

  it("where a redacted element was is stamped with the frame the page measured it for", () => {
    const reports = take.manifest.events.filter((e) => e.type === "track");
    assert.isAbove(reports.length, 60);
    // Page time falls behind the grid by under a microsecond a frame, and the page stamps whole
    // ms, so a stamp can be a ms short of its frame's time, give or take float error. Half a frame
    // off, a frame would hide where the box was a frame away from it.
    for (const e of reports) {
      const frame = Math.floor(Math.round(e.t / interval) * interval);
      assert.isAtMost(
        Math.abs(e.t - frame),
        1.01,
        `a report at ${e.t} ms, the nearest frame at ${frame} ms`,
      );
    }
  });
});
