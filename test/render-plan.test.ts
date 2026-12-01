import { test } from "vitest";
import assert from "node:assert/strict";
import { planRender, layout, displayUrl, readingTime } from "../src/compositor/render.js";
import { resolveConfig } from "../src/config.js";
import { manifest } from "./helpers.js";

const frameAt = (fps: number, ms: number) => Math.round((ms * fps) / 1000);

test("the page keeps the viewport's aspect inside the padding", () => {
  const { content, window, bar } = layout(resolveConfig(), 1920, 1080);
  assert.equal(bar, null);
  assert.deepEqual(window, content);
  assert.ok(Math.abs(content.w / content.h - 1920 / 1080) < 1e-9);
  assert.equal(content.y, 96, "the height is what the padding limits");
});

test("a window frame puts a title bar above the page and still fits", () => {
  const cfg = resolveConfig({ frame: { window: "macos" } });
  const { content, window, bar } = layout(cfg, 1920, 1080);
  assert.ok(bar && bar.height > 0);
  assert.equal(content.y, window.y + bar!.height);
  assert.ok(window.y >= cfg.frame.padding - 1e-9 && window.y + window.h <= 1080 - cfg.frame.padding + 1e-9);
});

test("fill mode covers a vertical output with no edges showing", () => {
  const cfg = resolveConfig({ output: { width: 1080, height: 1920 }, frame: { fit: "fill" } });
  const m = manifest([{ type: "mouse", t: 0, x: 1800, y: 540 }], { config: cfg });
  const plan = planRender(m, cfg);
  const { content } = plan.setup;
  for (const f of plan.instructions) {
    const { px, py, scale } = f.cam;
    const visW = 1080 / scale, visH = 1920 / scale;
    assert.ok(px - visW / 2 >= content.x - 1e-6 && px + visW / 2 <= content.x + content.w + 1e-6);
    assert.ok(py - visH / 2 >= content.y - 1e-6 && py + visH / 2 <= content.y + content.h + 1e-6);
  }
  // The camera pans toward a cursor parked at the far right.
  const last = plan.instructions.at(-1)!;
  assert.ok(last.cam.px > content.x + content.w / 2);
});

test("captions fade in, hold for their reading time, and fade out", () => {
  const cfg = resolveConfig({ output: { motionBlur: { enabled: false } } });
  const m = manifest([{ type: "caption", t: 500, text: "Create a project in one click" }], { duration: 12000, config: cfg });
  const plan = planRender(m, cfg);
  const at = (ms: number) => plan.instructions[frameAt(60, ms)].caption;
  assert.equal(at(400), null);
  assert.equal(at(1500)!.alpha, 1);
  assert.equal(at(1500)!.text, "Create a project in one click");
  assert.equal(at(500 + readingTime("Create a project in one click") + 600), null);
});

test("a new caption replaces the last one", () => {
  const cfg = resolveConfig();
  const m = manifest([{ type: "caption", t: 0, text: "one" }, { type: "caption", t: 1000, text: "two" }], { config: cfg });
  const plan = planRender(m, cfg);
  assert.equal(plan.instructions[frameAt(60, 1500)].caption!.text, "two");
});

test("a spotlight fades in and glides to its next target", () => {
  const cfg = resolveConfig();
  const m = manifest([
    { type: "spotlight", t: 500, rect: { x: 100, y: 100, width: 200, height: 50 } },
    { type: "spotlight", t: 2000, rect: { x: 900, y: 600, width: 300, height: 80 } },
    { type: "spotlight", t: 3000, rect: null },
  ], { config: cfg });
  const plan = planRender(m, cfg);
  const at = (ms: number) => plan.instructions[frameAt(60, ms)].spotlight;
  assert.equal(at(400), null);
  assert.ok(at(600)!.alpha > 0 && at(600)!.alpha < 1);
  assert.equal(at(1500)!.alpha, 1);
  // Mid-glide: between the two targets, fully dimmed.
  const mid = at(2140)!;
  assert.equal(mid.alpha, 1);
  assert.ok(mid.x > at(1500)!.x && mid.x < at(2600)!.x);
  assert.equal(at(3500), null);
});

test("title cards extend the video and fade into and out of it", () => {
  const cfg = resolveConfig({ cards: { intro: { title: "Acme", duration: 2000 }, outro: { title: "Try it", duration: 1500 } } });
  const m = manifest([], { config: cfg });
  const plan = planRender(m, cfg);
  assert.equal(plan.outDuration, 2000 + 4000 + 1500);
  assert.equal(plan.instructions[0].card!.alpha, 1);
  assert.ok(plan.instructions[frameAt(60, 1800)].card!.alpha < 1);
  assert.equal(plan.instructions[frameAt(60, 3000)].card, null);
  assert.equal(plan.instructions.at(-1)!.card!.title, "Try it");
});

test("motion blur goes only where the camera moves", () => {
  const cfg = resolveConfig();
  const m = manifest([
    { type: "zoom", t: 1000, target: { cx: 500, cy: 300, scale: 2 }, duration: 700, easing: "smooth", source: "manual" },
  ], { config: cfg });
  const plan = planRender(m, cfg);
  assert.equal(plan.instructions[frameAt(60, 500)].blur, undefined);
  assert.ok(plan.instructions[frameAt(60, 1350)].blur!.length >= 2);
  assert.equal(plan.instructions[frameAt(60, 3000)].blur, undefined);
  const off = planRender(m, resolveConfig({ output: { motionBlur: { enabled: false } } }));
  assert.ok(off.instructions.every((f) => !f.blur));
});

test("sound cues land at their output time", () => {
  const cfg = resolveConfig({ cards: { intro: { title: "x", duration: 1000 } } });
  const m = manifest([{ type: "sound", t: 1500, file: "ding.wav" }], { config: cfg });
  assert.deepEqual(planRender(m, cfg).sounds, [{ at: 2500, file: "ding.wav", volume: 1 }]);
});

test("a sound cued before the recording starts is left out", () => {
  const cfg = resolveConfig();
  const m = manifest([{ type: "sound", t: 500, file: "early.wav" }, { type: "sound", t: 1500, file: "on.wav" }], { config: cfg });
  m.events = m.events.map((e) => (e.type === "recording" && e.state === "start" ? { ...e, t: 1000 } : e));
  assert.deepEqual(planRender(m, cfg).sounds.map((x) => x.file), ["on.wav"]);
});

test("the title bar shows the address without the scheme", () => {
  assert.equal(displayUrl("https://www.acme.dev/projects/?tab=1"), "acme.dev/projects");
  assert.equal(displayUrl("http://localhost:3000/"), "localhost:3000");
  const cfg = resolveConfig({ frame: { window: "macos" } });
  const m = manifest([{ type: "url", t: 0, url: "http://localhost:3000/a" }, { type: "url", t: 2000, url: "http://localhost:3000/b" }], { config: cfg });
  const plan = planRender(m, cfg);
  assert.equal(plan.instructions[frameAt(60, 1000)].url, "localhost:3000/a");
  assert.equal(plan.instructions[frameAt(60, 3000)].url, "localhost:3000/b");
});

test("a caption holds for video time inside a time-lapse", () => {
  const cfg = resolveConfig({ output: { motionBlur: { enabled: false } } });
  const text = "A 20 second build, as an 8x time-lapse";
  const m = manifest([
    { type: "caption", t: 500, text, hold: 4200 },
    { type: "idle", t: 1000, end: 21000, reason: "wait", edit: 8 },
    { type: "caption", t: 25000, text: "Deployed" },
  ], { duration: 30000, config: cfg });
  const plan = planRender(m, cfg);
  const at = (ms: number) => plan.instructions[frameAt(60, ms)].caption;
  // The lapse starts 500 ms in and plays 20 s in 2.5 s; the caption is still up 4 s in.
  assert.equal(at(4500)?.text, text);
  assert.equal(at(4500)?.alpha, 1);
  assert.equal(at(500 + 4200 + 300), null);
  // The next caption's reading time counts video time too: it comes up after the lapse.
  const next = 1000 + 20000 / 8 + 4000;
  assert.equal(at(next + readingTime("Deployed") - 300)?.alpha, 1);
});

test("a caption holds for video time across a trimmed wait", () => {
  const cfg = resolveConfig({ output: { motionBlur: { enabled: false } } });
  const m = manifest([
    { type: "caption", t: 500, text: "The same build, trimmed", hold: 4200 },
    { type: "idle", t: 1000, end: 21000, reason: "wait", edit: "trim" },
  ], { duration: 30000, config: cfg });
  const plan = planRender(m, cfg);
  const at = (ms: number) => plan.instructions[frameAt(60, ms)].caption;
  // The cut lands 1100 ms into the video; the caption stays up across it for its whole hold.
  assert.equal(at(1000)?.alpha, 1);
  assert.equal(at(4500)?.alpha, 1);
  assert.equal(at(500 + 4200 + 300), null);
});

test("a caption set before the recording starts shows from the first frame", () => {
  const cfg = resolveConfig({ output: { motionBlur: { enabled: false } } });
  const m = manifest([{ type: "caption", t: 500, text: "Before", hold: 3000 }, { type: "caption", t: 6000, text: "After" }], { duration: 8000, config: cfg });
  m.events = m.events.map((e) => (e.type === "recording" && e.state === "start" ? { ...e, t: 1000 } : e));
  const plan = planRender(m, cfg);
  const at = (ms: number) => plan.instructions[frameAt(60, ms)].caption;
  assert.equal(at(2800)?.text, "Before");
  assert.equal(at(3000 + 300), null);
  assert.equal(at(5100)?.text, "After");
});
