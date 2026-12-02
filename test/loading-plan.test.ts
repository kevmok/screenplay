import { test } from "vitest";
import assert from "node:assert/strict";
import {
  buildTimeline,
  cameraBusyWindows,
  outToSource,
  planCamera,
  sourceToOut,
  type KeptRange,
} from "../src/compositor/plan.js";
import { planRender } from "../src/compositor/render.js";
import { resolveConfig } from "../src/config.js";
import { decodeManifestSync } from "../src/schema/manifest.js";
import { decodeUserConfigSync } from "../src/schema/config.js";
import type { RecordedEvent, UserScenarioConfig } from "../src/types.js";
import { manifest } from "./helpers.js";

// With the defaults: 4x, spans of 1 s or more, 250 ms of video to reach full speed and as long to leave it.
const spinner = (t: number, end: number): RecordedEvent => ({
  type: "loading",
  t,
  end,
  what: ".spinner",
});
const take = (events: RecordedEvent[], config?: UserScenarioConfig) =>
  manifest(events, { duration: 6000, config });
const timeline = (events: RecordedEvent[], config?: UserScenarioConfig) => {
  const m = take(events, config);
  const c = resolveConfig(config);
  return buildTimeline(m, c, cameraBusyWindows(planCamera(m, c)));
};
const close = (a: number, b: number, eps = 1e-6) =>
  assert.ok(Math.abs(a - b) <= eps, `${a} is not ${b}`);
/** Source ms per output ms just after `tOut`. */
const pace = (ranges: KeptRange[], tOut: number) =>
  (outToSource(ranges, tOut + 0.5) - outToSource(ranges, tOut - 0.5)) / 1;

test("a long loading span plays 4x, easing in and out of the pace over 250 ms of video each way", () => {
  const { ranges, outDuration, loading } = timeline([spinner(1000, 4000)]);
  // Each ramp covers 250 * (1 + 4) / 2 = 625 ms of the take; the 1750 ms between plays at 4x.
  close(outDuration, 6000 - 3000 + 250 + 1750 / 4 + 250);
  assert.deepEqual(
    loading.map((s) => [s.t, s.end, s.what, s.speed]),
    [[1000, 4000, ".spinner", 4]],
  );
  close(loading[0].out, 250 + 1750 / 4 + 250);
  // Real time up to the span, then the pace climbs, holds at 4 and comes back down.
  close(sourceToOut(ranges, 1000)!, 1000);
  close(sourceToOut(ranges, 1625)!, 1250);
  close(sourceToOut(ranges, 3375)!, 1250 + 1750 / 4);
  close(sourceToOut(ranges, 4000)!, 1250 + 1750 / 4 + 250);
  close(pace(ranges, 999), 1, 0.01);
  close(pace(ranges, 1400), 4, 0.01);
  close(pace(ranges, 1937), 1, 0.01);
});

test("the pace never jumps: from one output millisecond to the next it changes by little", () => {
  const { ranges, outDuration } = timeline([spinner(1000, 4000)]);
  let prev = pace(ranges, 1);
  let top = prev;
  for (let t = 2; t < outDuration - 1; t++) {
    const now = pace(ranges, t);
    // 250 ms to rise by 3 is 0.012 per ms.
    assert.ok(Math.abs(now - prev) < 0.02, `the pace jumps from ${prev} to ${now} at ${t} ms`);
    top = Math.max(top, now);
    prev = now;
  }
  close(top, 4, 0.02);
});

test("outToSource and sourceToOut invert each other through the ramps", () => {
  const { ranges, outDuration } = timeline([spinner(1000, 4000)]);
  for (let tOut = 0; tOut <= outDuration; tOut += 7.3)
    close(sourceToOut(ranges, outToSource(ranges, tOut))!, tOut, 1e-6);
  for (let tSrc = 0; tSrc <= 6000; tSrc += 11.1)
    close(outToSource(ranges, sourceToOut(ranges, tSrc)!), tSrc, 1e-6);
});

test("a span shorter than minDuration plays in real time", () => {
  const { outDuration, loading } = timeline([spinner(1000, 1900)]);
  assert.equal(outDuration, 6000);
  assert.deepEqual(loading, []);
});

test("a span too short to reach 4x both ways peaks lower, still easing over 250 ms each way", () => {
  // 1200 ms is less than the 1250 two full ramps need: up to 1200 / 250 - 1 = 3.8 and straight back down.
  const { ranges, outDuration } = timeline([spinner(1000, 2200)]);
  close(outDuration, 6000 - 1200 + 500);
  close(pace(ranges, 1250), 3.8, 0.02);
});

test("ramp 0 switches pace at once", () => {
  const { ranges, outDuration } = timeline([spinner(1000, 4000)], { loading: { ramp: 0 } });
  close(outDuration, 3000 + 3000 / 4);
  close(pace(ranges, 1001), 4, 1e-6);
});

test("a time-lapse, a trim or a kept wait the scenario asked for keeps its own edit; a plain wait speeds up", () => {
  // The lapse takes 1500-2500 at 8x. What is left of the span is 1000-1500, too short to get past
  // real time, and 2500-4000, which ramps in and out.
  const lapse = timeline([
    spinner(1000, 4000),
    { type: "idle", t: 1500, end: 2500, reason: "hold", edit: 8 },
  ]);
  close(lapse.outDuration, 1000 + 500 + 1000 / 8 + (250 + 250 / 4 + 250) + 2000);
  close(pace(lapse.ranges, 1500 + 60), 8, 1e-6);

  const kept = timeline([
    spinner(1000, 4000),
    { type: "idle", t: 1000, end: 4000, reason: "hold", edit: "keep" },
  ]);
  assert.equal(kept.outDuration, 6000);
  assert.deepEqual(kept.loading, []);

  // A trimmed wait keeps idleTrim.keep (600 ms) of its 3000; nothing of the span is left to speed up.
  const trimmed = timeline([
    spinner(1000, 4000),
    { type: "idle", t: 1000, end: 4000, reason: "waitFor", edit: "trim" },
  ]);
  assert.equal(trimmed.outDuration, 6000 - 3000 + 600);

  const plain = timeline([
    spinner(1000, 4000),
    { type: "idle", t: 900, end: 4100, reason: "waitFor" },
  ]);
  close(plain.outDuration, 6000 - 3000 + 250 + 1750 / 4 + 250);
});

test("a camera move inside a span plays in real time, with the pace easing down to it and up after", () => {
  const zoom: RecordedEvent = {
    type: "zoom",
    t: 2000,
    target: { cx: 500, cy: 300, scale: 2 },
    duration: 700,
    easing: "smooth",
    source: "manual",
  };
  const { ranges } = timeline([spinner(1000, 5000), zoom], { zoom: { auto: false } });
  // The move and its 120 ms margins, 1880-2820, play in real time.
  close(sourceToOut(ranges, 2820)! - sourceToOut(ranges, 1880)!, 940);
  close(pace(ranges, sourceToOut(ranges, 1880)! - 1), 1, 0.02);
  close(pace(ranges, sourceToOut(ranges, 2820)! + 1), 1, 0.02);
  // Without protectCamera the move speeds up with the rest.
  const loose = timeline([spinner(1000, 5000), zoom], {
    zoom: { auto: false },
    idleTrim: { protectCamera: false },
  });
  close(sourceToOut(loose.ranges, 2400)! - sourceToOut(loose.ranges, 2300)!, 25);
});

test("only the part of a span on camera counts and speeds up", () => {
  const paused: RecordedEvent[] = [
    { type: "recording", t: 2000, state: "pause" },
    { type: "recording", t: 3500, state: "resume" },
  ];
  const { ranges, outDuration } = timeline([spinner(1000, 5000), ...paused]);
  // 1000-2000 and 3500-5000 are on camera, 2500 ms in all, each eased on its own.
  close(outDuration, 6000 - 1500 - 1000 + 500 - 1500 + (250 + 250 / 4 + 250));
  assert.equal(sourceToOut(ranges, 2700), sourceToOut(ranges, 3500), "the pause is cut as before");
  // A span mostly before recording starts has too little on camera to count.
  const early = timeline([
    { type: "recording", t: 0, state: "pause" },
    { type: "recording", t: 1500, state: "resume" },
    spinner(500, 2300),
  ]);
  assert.deepEqual(early.loading, []);
});

test("overlapping spans from a hand-edited manifest join into one", () => {
  const { loading } = timeline([
    spinner(1000, 2500),
    { type: "loading", t: 2000, end: 4000, what: "aria-busy" },
  ]);
  assert.deepEqual(
    loading.map((s) => [s.t, s.end]),
    [[1000, 4000]],
  );
});

test("loading: false, or a speed of 1, plays every span in real time", () => {
  assert.equal(timeline([spinner(1000, 4000)], { loading: false }).outDuration, 6000);
  assert.equal(timeline([spinner(1000, 4000)], { loading: { speed: 1 } }).outDuration, 6000);
});

test("a take with no loading spans plans exactly as with the speed-up off", () => {
  const events: RecordedEvent[] = [
    { type: "mouse", t: 100, x: 200, y: 200 },
    { type: "mousedown", t: 1200, x: 600, y: 300, button: "left" },
    { type: "mouseup", t: 1290, x: 600, y: 300, button: "left" },
    { type: "idle", t: 1300, end: 3300, reason: "waitFor", edit: "trim" },
    { type: "idle", t: 3400, end: 4400, reason: "hold", edit: 6 },
    { type: "idle", t: 4500, end: 5200, reason: "waitFor" },
    { type: "caption", t: 1500, text: "Saving" },
    { type: "sound", t: 3600, file: "ding.wav" },
  ];
  const base = { output: { width: 320, height: 180, fps: 30 } };
  const on = planRender(take(events, base), resolveConfig(base));
  const off = planRender(take(events, base), resolveConfig(base, { loading: false }));
  assert.deepEqual(on, off);
});

test("a caption and a sound inside a sped-up span land where its source moment plays", () => {
  const base = { output: { width: 320, height: 180, fps: 50 }, cards: {}, zoom: { auto: false } };
  const events: RecordedEvent[] = [
    spinner(1000, 4000),
    { type: "caption", t: 2500, text: "Deploying", hold: 1000 },
    { type: "sound", t: 3000, file: "tick.wav" },
  ];
  const m = take(events, base);
  const c = resolveConfig(base);
  const { ranges } = buildTimeline(m, c);
  const plan = planRender(m, c);
  // 2500 is 875 ms into the 4x middle: 1250 + 875 / 4 into the video.
  const at = sourceToOut(ranges, 2500)!;
  close(at, 1250 + 875 / 4);
  const shown = plan.instructions
    .map((f, i) => (f.caption && f.caption.alpha > 0 ? i * 20 : -1))
    .filter((t) => t >= 0);
  assert.ok(
    Math.abs(shown[0] - at) <= 20,
    `the caption comes up at ${shown[0]} ms, its moment plays at ${at}`,
  );
  // A hold is time to read, so it is a second of video, not a quarter of one.
  const full = plan.instructions
    .map((f, i) => (f.caption?.alpha === 1 ? i * 20 : -1))
    .filter((t) => t >= 0);
  assert.ok(full.at(-1)! - full[0] >= 1000 - 180 - 40, `held for ${full.at(-1)! - full[0]} ms`);
  close(plan.sounds[0].at, sourceToOut(ranges, 3000)!);
  close(plan.sounds[0].at, 1250 + 1375 / 4);
});

test("a manifest with loading events decodes, and the loading look merges like the others", () => {
  const m = decodeManifestSync(JSON.parse(JSON.stringify(take([spinner(1000, 4000)]))));
  assert.deepEqual(
    m.events.find((e) => e.type === "loading"),
    spinner(1000, 4000),
  );
  assert.deepEqual(resolveConfig({ loading: { speed: 6 } }).loading, {
    speed: 6,
    minDuration: 1000,
    ramp: 250,
  });
  // A setting given in part over `false` turns it back on with the defaults for the rest.
  assert.deepEqual(resolveConfig({ loading: false }, { loading: { ramp: 100 } }).loading, {
    speed: 4,
    minDuration: 1000,
    ramp: 100,
  });
  assert.deepEqual(decodeUserConfigSync({ loading: { speed: 8 } }), { loading: { speed: 8 } });
  assert.deepEqual(decodeUserConfigSync({ loading: false }), { loading: false });
  assert.throws(() => decodeUserConfigSync({ loading: { ramp: -1 } }), /loading/);
});
