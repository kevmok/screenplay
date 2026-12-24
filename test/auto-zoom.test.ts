import assert from "node:assert/strict";
import { test } from "vitest";
import { resolveConfig } from "../src/config.js";
import { decodeUserConfigSync } from "../src/schema/config.js";
import { replay } from "../src/layout-log.js";
import { editManifest, listZooms } from "../src/compositor/edits.js";
import { makeCameraEvaluator, planCamera, planZooms } from "../src/compositor/plan.js";
import { planRender } from "../src/compositor/render.js";
import type { RecordedEvent } from "../src/types.js";
import { manifest } from "./helpers.js";

const click = (t: number, x = 750, y = 400): RecordedEvent => ({
  type: "mousedown",
  button: "left",
  t,
  x,
  y,
});
const cfg = resolveConfig({ zoom: { auto: true } });
const key = (t: number, x: number): RecordedEvent => ({
  type: "key",
  t,
  x,
  y: 400,
  key: "insertText",
  source: "type",
});

test("auto zoom is opt-in, and disabled interactions leave no keyframes", () => {
  const take = manifest([click(500), key(1200, 800)]);
  assert.equal(resolveConfig().zoom.auto, false);
  for (const config of [resolveConfig(), resolveConfig({ zoom: { auto: false } })])
    assert.deepEqual(planZooms(take, config), { keys: [], zooms: [] });
});

test("a single click eases in, holds for 1.4 seconds, then eases out", () => {
  const keys = planCamera(manifest([click(1000)]), cfg);
  assert.deepEqual(
    keys.map((k) => k.t),
    [400, 2400],
  );
  assert.deepEqual(keys[0].target, { cx: 750, cy: 400, scale: 1.55 });
  const at = makeCameraEvaluator(keys, 1920, 1080);
  assert.equal(at(400).scale, 1);
  assert.ok(at(700).scale > 1 && at(700).scale < 1.55);
  assert.equal(at(1200).scale, 1.55);
  assert.equal(at(2400).scale, 1.55);
  assert.ok(at(2750).scale > 1 && at(2750).scale < 1.55);
  assert.equal(at(3100).scale, 1);
});

test("nearby clicks hold steady and typing across the page pans without bouncing", () => {
  const take = manifest(
    [
      click(1000),
      click(1090, 780),
      key(3290, 1250),
      { type: "key", key: "Enter", t: 3600, source: "press", x: 1250, y: 400 },
    ],
    { duration: 6200 },
  );
  const { keys, zooms } = planZooms(take, cfg);
  assert.equal(zooms.length, 1);
  assert.deepEqual([zooms[0].first, zooms[0].last], [1000, 3600]);
  assert.deepEqual(
    keys.map((k) => k.target.scale),
    [1.55, 1.55, 1],
  );
  assert.equal(keys[2].t, 5000);
  const at = makeCameraEvaluator(keys, 1920, 1080);
  for (let t = 1200; t <= 5000; t += 50) assert.equal(at(t).scale, 1.55);
  assert.ok(at(3200).cx > 750 && at(3200).cx < 1250);
  assert.equal(at(3700).cx, 1250);
});

test("the config schema preserves options, timing in seconds, and separate triggers", () => {
  const auto = {
    scale: 1.8,
    dwell: 0.5,
    padding: 20,
    minGap: 0.5,
    onClicks: false,
    onTyping: true,
  };
  const config = resolveConfig(decodeUserConfigSync({ zoom: { auto } }));
  assert.deepEqual(config.zoom.auto, auto);
  const take = manifest([click(500), key(2000, 900), key(3000, 920), key(4500, 920)], {
    duration: 6000,
  });
  const { zooms } = planZooms(take, config);
  assert.deepEqual(
    zooms.map((z) => [z.first, z.end, z.target.scale]),
    [
      [2000, 3500, 1.8],
      [4500, 5000, 1.8],
    ],
  );
  assert.deepEqual(
    planZooms(take, resolveConfig({ zoom: { auto: { onTyping: false } } })).zooms.map(
      (z) => z.last,
    ),
    [500],
  );
});

test("a future manual zoom vetoes the entire cluster, including a 400 ms margin", () => {
  const manual: RecordedEvent[] = [
    {
      type: "zoom",
      source: "manual",
      t: 4000,
      target: { cx: 800, cy: 500, scale: 2 },
      duration: 700,
      easing: "smooth",
    },
    { type: "zoomOut", source: "manual", t: 5000, duration: 700, easing: "smooth" },
  ];
  const take = manifest([click(1000), click(1600), ...manual, click(6600)], { duration: 9200 });
  assert.deepEqual(planCamera(take, cfg), planCamera(manifest(manual, { duration: 9200 }), cfg));
});

test("an added zoom edit suppresses a cluster and a removed auto zoom stays gone", () => {
  const take = manifest([click(900), click(1400, 1300)]);
  for (const edits of [
    [{ at: 1.2, until: 2, box: { x: 500, y: 200, width: 450, height: 250 } }],
    [{ zoom: 1, remove: true }],
  ]) {
    const config = resolveConfig(cfg, { edits });
    assert.equal(listZooms(take, config)[0].removed, true);
    const edited = editManifest(take, config);
    assert.ok("manifest" in edited);
    const { zooms } = planZooms(edited.manifest, config);
    assert.deepEqual(
      zooms.map((z) => z.kind),
      "box" in edits[0] ? ["manual"] : [],
    );
  }
});

test("the smallest layout target fits with CSS pixel padding in the render and zoom list", () => {
  const take = manifest([click(1000, 600, 400)]);
  const layout = replay(take.viewport, [
    {
      t: 0,
      why: "start",
      gone: [],
      set: [
        ["group", "Backdrop", 1, 0, 0, 1920, 1080],
        ["dialog", "Form", 1, 100, 200, 1720, 600],
        ["textbox", "Email", 1, 200, 350, 1500, 100],
      ],
    },
  ]);
  const config = resolveConfig({ zoom: { auto: { padding: 50 } } });
  assert.deepEqual(planCamera(take, config, layout)[0].target, { cx: 950, cy: 450, scale: 1.2 });
  assert.equal(listZooms(take, config, layout)[0].scale, 1.2);
  const plan = planRender(take, config, layout);
  assert.equal(plan.instructions[config.output.fps * 2].cam.scale, 1.2);
});

test("a phone tap near a corner stays inside the viewport", () => {
  const take = manifest([click(1500, 12, 840)], {
    config: { viewport: { width: 390, height: 844 } },
  });
  const { cx, cy, scale } = planCamera(take, cfg)[0].target;
  assert.equal(scale, 1.35);
  assert.equal(cx, 390 / (2 * scale));
  assert.equal(cy, 844 - 844 / (2 * scale));
});

test("trimmed and paused actions stay out, and the camera lead respects cuts and the intro", () => {
  const take = manifest(
    [
      click(100),
      { type: "idle", t: 800, end: 3600, reason: "wait", edit: "trim" },
      click(2100),
      click(3650),
      { type: "recording", state: "pause", t: 4000 },
      click(4500),
      { type: "recording", state: "resume", t: 5000 },
      click(5200),
    ],
    { duration: 8000 },
  );
  const config = resolveConfig(cfg, { cards: { intro: { title: "Hello", duration: 2000 } } });
  assert.deepEqual(
    planZooms(take, config).zooms.map((z) => [z.start, z.first]),
    [
      [0, 100],
      [3600, 3650],
      [5000, 5200],
    ],
  );
  const plan = planRender(take, config);
  assert.ok(plan.instructions.slice(0, 2 * config.output.fps).every((f) => f.cam.scale === 1));
});

test("coordinate-free typing can use a focused field even when click zooms are off", () => {
  const take = manifest([
    click(1000, 20, 100),
    { type: "key", source: "type", t: 1200, key: "a" },
    { type: "key", source: "type", t: 1250, key: "b" },
  ]);
  const layout = replay(take.viewport, [
    { t: 0, why: "start", gone: [], set: [["textbox", "Name", 1, 0, 80, 300, 40]] },
  ]);
  const config = resolveConfig({ zoom: { auto: { onClicks: false } } });
  const { keys, zooms } = planZooms(take, config, layout);
  assert.equal(keys.length, 2);
  assert.deepEqual([zooms[0].first, zooms[0].last], [1200, 1250]);
  assert.deepEqual(planCamera(take, config), []);
});

test("recorded autoZoom toggles still control the camera", () => {
  const take = manifest([
    click(100),
    { type: "autoZoomOn", t: 500 },
    click(1300),
    { type: "autoZoomOff", t: 1500 },
    click(1850),
  ]);
  const { zooms } = planZooms(take, resolveConfig());
  assert.equal(zooms.length, 1);
  assert.deepEqual([zooms[0].first, zooms[0].last], [1300, 1300]);
});

test("a typing-only take never follows a phantom cursor into the corner", () => {
  const config = resolveConfig(cfg, { frame: { padding: 0 } });
  const plan = planRender(manifest([key(1000, 1250)]), config);
  assert.deepEqual(plan.instructions[config.output.fps * 2].cam, {
    px: 1250,
    py: 400,
    scale: 1.55,
  });
});
