import { test } from "vitest";
import assert from "node:assert/strict";
import {
  buildTimeline,
  outToSource,
  sourceToOut,
  crossesCut,
  planCamera,
  cameraBusyWindows,
} from "../src/compositor/plan.js";
import { resolveConfig } from "../src/config.js";
import { manifest } from "./helpers.js";

const cfg = resolveConfig();

test("a kept wait plays in real time", () => {
  const m = manifest([{ type: "idle", t: 1000, end: 3000, reason: "wait" }]);
  const { outDuration } = buildTimeline(m, cfg);
  assert.equal(outDuration, 4000);
});

test("a trimmed wait keeps its opening and drops the rest", () => {
  const m = manifest([{ type: "idle", t: 1000, end: 3000, reason: "wait", edit: "trim" }]);
  const { ranges, outDuration } = buildTimeline(m, cfg);
  assert.equal(outDuration, 4000 - (2000 - cfg.idleTrim.keep));
  // Source time just after the cut lands right where the kept opening ends.
  assert.equal(sourceToOut(ranges, 3000), 1000 + cfg.idleTrim.keep);
  assert.ok(crossesCut(ranges, 1500, 3100));
  assert.ok(!crossesCut(ranges, 100, 900));
});

test("a time-lapse plays faster without cutting", () => {
  const m = manifest([{ type: "idle", t: 1000, end: 3000, reason: "wait", edit: 4 }]);
  const { ranges, outDuration } = buildTimeline(m, cfg);
  assert.equal(outDuration, 2000 + 2000 / 4);
  assert.equal(outToSource(ranges, 1250), 2000);
  assert.ok(!crossesCut(ranges, 900, 3100));
});

test("outToSource and sourceToOut invert each other on kept time", () => {
  const m = manifest([{ type: "idle", t: 1000, end: 3000, reason: "wait", edit: "trim" }]);
  const { ranges } = buildTimeline(m, cfg);
  for (const tOut of [0, 500, 1200, 1500, 2000])
    assert.equal(sourceToOut(ranges, outToSource(ranges, tOut)), tOut);
});

test("a cut never lands inside a zoom", () => {
  const m = manifest([
    { type: "idle", t: 1000, end: 3500, reason: "wait", edit: "trim" },
    {
      type: "zoom",
      t: 2000,
      target: { cx: 500, cy: 500, scale: 2 },
      duration: 700,
      easing: "smooth",
      source: "manual",
    },
  ]);
  const keys = planCamera(m, cfg);
  const { ranges } = buildTimeline(m, cfg, cameraBusyWindows(keys));
  assert.ok(!crossesCut(ranges, 2000, 2700), "the zoom plays whole");
});

test("auto zoom starts ahead of a click", () => {
  const cfg = resolveConfig({ zoom: { auto: true } });
  const m = manifest([
    { type: "mousedown", t: 2000, x: 300, y: 300, button: "left" },
    { type: "mouseup", t: 2090, x: 300, y: 300, button: "left" },
  ]);
  const keys = planCamera(m, cfg);
  assert.equal(keys[0].t, 2000 - cfg.zoom.autoLead);
  assert.equal(keys[0].target.scale, cfg.zoom.autoScale);
  assert.equal(keys.at(-1)!.target.scale, 1, "and eases back out");
});
