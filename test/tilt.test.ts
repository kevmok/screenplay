import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createCanvas, Image, Path2D } from "@napi-rs/canvas";
import { beforeAll, describe, expect, it } from "vitest";
import { compare, page } from "../blood-render/screenplay_gpu/parity-fixture.mjs";
import { resolveConfig, resolveTilt } from "../src/config.js";
import { decodeUserConfigSync } from "../src/schema/config.js";
import { paintBackground } from "../src/compositor/background.js";
import { buildRenderPlanV1 } from "../src/compositor/blood-bridge.js";
import { drawComposite, type FrameInstruction } from "../src/compositor/draw.js";
import { draftDrawing } from "../src/compositor/outputs.js";
import { planRender } from "../src/compositor/render.js";
import { collapseRepeats } from "../src/compositor/repeats.js";
import { addTilt } from "../src/compositor/tilt.js";
import { manifest } from "./helpers.js";

const background = { css: "linear-gradient(135deg, #252350, #893879 48%, #387bc2)" };
const config = resolveConfig({
  viewport: { width: 800, height: 410 },
  output: { width: 960, height: 544, fps: 30, motionBlur: { samples: 5 } },
  idleTrim: { enabled: false },
  frame: { window: "macos", tilt: true, padding: 56, background: background.css },
});
const take = manifest(
  [
    {
      type: "zoom",
      t: 250,
      target: { cx: 120, cy: 54, scale: 1.9 },
      duration: 600,
      easing: "smooth",
      source: "manual",
    },
  ],
  { duration: 1800, config },
);

const { width, height } = config.output;
const { setup, instructions } = planRender(take, config);
const zoomed = { ...instructions.at(-1)!, file: "page.png" };
const moving = {
  ...instructions.find((f) => f.cam.scale > 1.4 && f.blur?.length === 5)!,
  file: "page.png",
};
const png = page(800, 410);

it("decodes optional tilt, defaults to flat and bounds finite settings", () => {
  const read = (tilt: unknown) =>
    resolveTilt(decodeUserConfigSync({ frame: { tilt } }).frame?.tilt);
  expect(resolveConfig().frame.tilt).toBe(false);
  expect(read(undefined)).toBeNull();
  expect(read(false)).toBeNull();
  expect(read(true)).toEqual({ maxDeg: 5, perspective: 1400 });
  expect(read({ maxDeg: -5 })).toEqual({ maxDeg: 0, perspective: 1400 });
  expect(read({ maxDeg: 33, perspective: 12 })).toEqual({ maxDeg: 20, perspective: 200 });
  expect(read({ perspective: 2300 })).toEqual({ maxDeg: 5, perspective: 2300 });
  expect(draftDrawing(config).frame.tilt).toEqual({ maxDeg: 5, perspective: 700 });
  expect(() => read({ maxDeg: Infinity })).toThrow();
  expect(() => read({ perspective: "near" })).toThrow();
});

it("omits tilt completely at rest and when disabled, and enables tilt on devices when requested", () => {
  const still = manifest([], { config, duration: 1000 });
  still.frames = still.frames.slice(0, 1);
  const { instructions } = planRender(still, config);
  expect(instructions[0].cam).not.toHaveProperty("tilt");
  expect(collapseRepeats(instructions, "").repeats).toEqual([30]);
  for (const frame of [{ tilt: false }, { tilt: { maxDeg: 0 } }] as const) {
    const plan = planRender(take, resolveConfig(config, { frame }));
    expect(plan.instructions.some((f) => f.blur)).toBe(true);
    expect(JSON.stringify(plan.instructions)).not.toContain('"tilt"');
  }
  const tiltedDevice = planRender(take, resolveConfig(config, { frame: { device: "phone" } }));
  expect(JSON.stringify(tiltedDevice.instructions)).toContain('"tilt"');
});

it("leans during a pan without carrying velocity across a cut or into a hold", () => {
  const frames = [380, 480, 580, 280, 280].map((px): FrameInstruction => ({
    file: "p.png",
    cam: { px, py: 272, scale: 1.001 },
    cursor: null,
    ripples: [],
    uiScale: 1,
    hud: null,
  }));
  addTilt(frames, [false, false, false, true, false], config.output, resolveTilt(true)!);
  expect(frames[1].cam.tilt!.ry).toBeGreaterThan(0);
  expect(frames[1].cam.tilt!.ry).toBeLessThan(Math.PI / 180);
  expect(frames[2].cam.tilt!.ry).toBeGreaterThan(0);
  expect(frames[3].cam).not.toHaveProperty("tilt");
  expect(frames[4].cam).not.toHaveProperty("tilt");
});

it("bounds the combined rotation and varies it smoothly through the shutter", () => {
  const hold = instructions.at(-1)!.cam.tilt!;
  expect(hold.rx).toBeGreaterThan(0);
  expect(hold.ry).toBeLessThan(0);
  for (const f of instructions) {
    for (const { tilt } of [f.cam, ...(f.blur ?? [])]) {
      expect(Math.hypot(tilt?.rx ?? 0, tilt?.ry ?? 0)).toBeLessThanOrEqual((5 * Math.PI) / 180);
    }
  }
  const angles = moving.blur!.map((s) => s.tilt!.ry);
  expect(angles[2]).toBeCloseTo(moving.cam.tilt!.ry, 12);
  for (let i = 1; i < angles.length; i++) {
    expect(angles[i]).toBeLessThan(angles[i - 1]);
    expect(angles[i - 1] - angles[i]).toBeLessThan(0.002);
  }
});

it("keeps the cursor, trail and ripple on their projected page locations", () => {
  const p = { x: width / 2 + 100, y: height / 2 + 50 };
  const frame: FrameInstruction = {
    ...zoomed,
    cam: { px: width * 0.75, py: height / 2, scale: 2 },
    cursor: { ...p, visible: true, pressed: true, trail: [p] },
    ripples: [{ ...p, p: 0 }],
  };
  addTilt([frame], [false], config.output, { maxDeg: 10, perspective: 600 });
  const yaw = (5 * Math.PI) / 180;
  const scale = 600 / (600 - 100 * Math.sin(yaw));
  for (const anchor of [frame.cursor!, frame.cursor!.trail![0], frame.ripples[0]]) {
    expect(anchor.x).toBeCloseTo(width / 2 + 100 * Math.cos(yaw) * scale);
    expect(anchor.y).toBeCloseTo(height / 2 + 50 * scale);
  }
});

function skia(frame: FrameInstruction) {
  const img = new Image();
  img.src = png;
  const canvas = createCanvas(width, height),
    bg = createCanvas(width, height);
  paintBackground(bg.getContext("2d"), background.css, width, height);
  drawComposite(
    {
      ctx: canvas.getContext("2d"),
      canvas,
      setup,
      img,
      bg,
      makeCanvas: createCanvas,
      makePath: (d) => new Path2D(d),
      cache: {},
    },
    frame,
  );
  return canvas.data();
}

it("changes the zoomed image in Skia and bypasses the warp for zero angles", () => {
  const { px, py, scale } = zoomed.cam;
  const flat = skia({ ...zoomed, cam: { px, py, scale } });
  const zero = skia({
    ...zoomed,
    cam: { px, py, scale, tilt: { rx: 0, ry: 0, perspective: 1400 } },
  });
  expect(flat.equals(zero)).toBe(true);
  expect(compare(flat, skia(zoomed), width, height).ssim).toBeLessThan(0.99);
});

const binary = existsSync(resolve("blood-render/target/screenplay-engine"))
  ? resolve("blood-render/target/screenplay-engine")
  : resolve("blood-render/target/screenplay-gpu");
describe.skipIf(process.platform !== "darwin" || !existsSync(binary))("Metal parity", () => {
  const frames = [zoomed, moving];
  const bytes = width * height * 4;
  let pixels: Buffer;
  beforeAll(() => {
    const framesDir = mkdtempSync(join(tmpdir(), "screenplay-tilt-"));
    try {
      const outputPath = join(framesDir, "out.rgba");
      const path = join(framesDir, "plan.json");
      writeFileSync(join(framesDir, zoomed.file), png);
      const plan = buildRenderPlanV1({
        cfg: config,
        setup,
        instructions: frames,
        framesDir,
        outputPath,
        background,
        fonts: [],
        draft: false,
        withAudio: false,
      });
      writeFileSync(path, JSON.stringify({ ...plan, format: "rgba" }));
      execFileSync(binary, ["render", path]);
      pixels = readFileSync(outputPath);
    } finally {
      rmSync(framesDir, { recursive: true, force: true });
    }
  });

  for (const [i, frame] of frames.entries()) {
    it(frame.blur ? "matches Skia through the shutter" : "matches Skia on a tilted zoom", () => {
      expect(pixels.length).toBe(frames.length * bytes);
      const gpu = pixels.subarray(i * bytes, (i + 1) * bytes);
      const metrics = compare(skia(frame), gpu, width, height);
      console.log(frame.blur ? "Tilt with motion blur" : "Tilted zoom", metrics);
      expect(metrics.ssim).toBeGreaterThanOrEqual(0.99);
      expect(metrics.psnr).toBeGreaterThanOrEqual(35);
    });
  }
});
