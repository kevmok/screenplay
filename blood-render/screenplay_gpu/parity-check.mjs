// After building target/screenplay-gpu, run with node --import tsx screenplay_gpu/parity-check.mjs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas, GlobalFonts, Image, Path2D } from "@napi-rs/canvas";
import { compare, page } from "./parity-fixture.mjs";
import { paintBackground } from "../../src/compositor/background.ts";
import { deviceLayout } from "../../src/compositor/device.ts";
import { resolveConfig } from "../../src/config.ts";
import { buildRenderPlanV1 } from "../../src/compositor/blood-bridge.ts";
import { cardEntrance } from "../../src/compositor/plan.ts";
import { drawFrame } from "../../src/compositor/draw.ts";
import { overlayFont, overlayFontFiles } from "../../src/compositor/fonts.ts";

const binary = join(import.meta.dirname, "../target/screenplay-gpu");
const fonts = overlayFontFiles();
assert.ok(fonts.length);
for (const { path, family, weight } of fonts)
  assert.ok(GlobalFonts.registerFromPath(path, family, { weight }));

const background = {
  css: "radial-gradient(circle at 18% 24%, rgba(255,180,95,0.75), rgba(255,180,95,0) 66%), linear-gradient(135deg, #252350, #893879 48%, #387bc2)",
};
const shadow = { blur: 36, offsetY: 12, color: "rgba(0,0,0,0.45)" };
const content = { x: 64, y: 56, w: 832, h: 432 };
const desktop = {
  width: 960,
  height: 544,
  window: content,
  content,
  shadow,
  bar: null,
  borderRadius: 18,
  uiBase: 1,
  font: overlayFont(),
  cursor: { size: 20, style: "arrow", color: "#ffb020", clickScale: true },
  keys: { fontSize: 22, position: "bottom", offset: 0.08 },
  captions: { fontSize: 22, position: "bottom", offset: 0.08, maxWidth: 0.8 },
  callouts: { fontSize: 18, color: "#ffb020", maxWidth: 260 },
};
const device = deviceLayout(
  {
    kind: "phone",
    color: "dark",
    statusBar: true,
    time: "9:41",
    camera: "pill",
    homeIndicator: true,
  },
  544,
  960,
  42,
  390,
  760,
  shadow,
);
const instruction = {
  file: "page.png",
  cam: { px: 480, py: 272, scale: 1 },
  cursor: null,
  ripples: [],
  uiScale: 1,
  hud: null,
};
const motion = {
  dynamicShadow: true,
  backdropMotion: { parallax: 0.25, grain: 0.65, animatedMesh: true },
};
const tilted = { px: 478, py: 270, scale: 1.06, tilt: { rx: -0.06, ry: 0.07, perspective: 1300 } };
const looks = [
  ["Moving plate", motion, { cam: tilted, backdropTime: 1.2 }],
  [
    "Kinetic caption",
    { captions: { ...desktop.captions, style: "kinetic", accent: "#ef9822" } },
    { caption: { text: "Create your first project", alpha: 1, word: { index: 2, scale: 1.11 } } },
  ],
  [
    "Staggered card",
    {},
    {
      card: {
        title: "Launch",
        subtitle: "First release",
        alpha: 1,
        entrance: cardEntrance("spring", 210, 2000, 544),
      },
    },
  ],
  ...["slide", "whip-pan", "zoom-through"].map((kind) => [
    kind,
    motion,
    {
      fade: {
        from: { ...instruction, cam: tilted },
        alpha: 0.4,
        motion: { kind, blur: kind === "whip-pan" ? 0.17 : 0.06 },
      },
    },
  ]),
  ...["pointer", "grab", "grabbing", "ibeam", "arrow"].map((variant) => [
    variant,
    { cursor: { ...desktop.cursor, variant, size: 38 } },
    { cursor: { variant, x: 370, y: 320, pressed: true, visible: true, press: 0.84, angle: 0.14 } },
  ]),
  ["Layered gradients", {}, {}],
  [
    "16x zoom and blur",
    {},
    {
      cam: { px: 84, py: 68, scale: 16 },
      blur: Array.from({ length: 16 }, (_, i) => ({
        px: 82 + i / 4,
        py: 67 + i / 8,
        scale: 15.5 + i / 15,
        cursor: null,
      })),
    },
  ],
  [
    "Browser, caption, HUD",
    {
      window: { ...content, y: 16, h: 472 },
      bar: { height: 40, style: "macos", dark: true, url: true },
    },
    {
      cam: { px: 470, py: 257, scale: 1.08 },
      url: "screenplay.test/workspace",
      caption: { text: "Open the command palette", alpha: 1 },
      hud: { kind: "shortcut", groups: [["⌘", "K"]], alpha: 1 },
    },
  ],
  [
    "Callouts and redactions",
    {},
    {
      callouts: [
        {
          x: 114,
          y: 150,
          w: 100,
          h: 36,
          style: "arrow",
          text: "Select a row",
          side: "right",
          shift: 0,
          alpha: 1,
        },
        {
          x: 540,
          y: 282,
          w: 240,
          h: 44,
          style: "box",
          text: "Review changes",
          side: "bottom",
          shift: 0,
          alpha: 1,
        },
      ],
      redact: ["blur", "pixelate", "solid"].map((style, i) => ({
        x: 137,
        y: 224 + 64 * i,
        w: 254,
        h: 32,
        style,
        amount: 11,
      })),
    },
  ],
  [
    "Electron menu",
    {},
    {
      cam: { px: 466, py: 260, scale: 1.3 },
      menus: [
        {
          x: 290,
          y: 178,
          w: 236,
          h: 108,
          scale: 1.25,
          alpha: 1,
          rows: ["New tab", "Copy link", "Inspect"].map((label, i) => ({
            label,
            type: "normal",
            enabled: true,
            lit: i === 1,
            y: 184 + i * 32,
            h: 32,
            shortcut: ["⌘T", "⌘C", "⌥⌘I"][i],
          })),
        },
      ],
    },
  ],
  [
    "Title card",
    {},
    { card: { title: "Screenplay", subtitle: "A quick tour of the workspace", alpha: 1 } },
  ],
  [
    "Portrait phone",
    { width: 544, height: 960, device, window: device.body, content: device.page },
    {
      cam: {
        px: device.page.x + device.page.w * 0.45,
        py: device.page.y + device.page.h / 2,
        scale: 1.2,
      },
    },
  ],
];

const framesDir = mkdtempSync(join(tmpdir(), "screenplay-parity-"));
try {
  const outputPath = join(framesDir, "out.rgba");
  const plan = join(framesDir, "plan.json");
  for (const [name, look, changes] of looks) {
    const setup = { ...desktop, ...look };
    const { width, height } = setup;
    const frame = { ...instruction, ...changes };
    const png = setup.device ? page(390, 760) : page(content.w, content.h);
    const img = new Image();
    img.src = png;
    writeFileSync(join(framesDir, frame.file), png);
    const canvas = createCanvas(width, height);
    const bg = createCanvas(width, height);
    assert.ok(paintBackground(bg.getContext("2d"), background.css, width, height));
    drawFrame(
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
      () => img,
    );
    const render = buildRenderPlanV1({
      cfg: resolveConfig({ output: { width, height, fps: 25 } }),
      setup,
      framesDir,
      outputPath,
      background,
      fonts,
      draft: false,
      withAudio: false,
      instructions: [frame],
    });
    writeFileSync(plan, JSON.stringify({ ...render, format: "rgba" }));
    execFileSync(binary, ["render", plan]);
    const gpu = readFileSync(outputPath);
    const { ssim, psnr, mae } = compare(canvas.data(), gpu, width, height);
    console.log(name, { ssim, psnr, mae });
    const minPsnr = name === "Layered gradients" ? 45 : 35;
    if (!(ssim >= 0.99 && psnr >= minPsnr && mae <= 2)) {
      console.error(name, `failed parity (SSIM >= 0.99, PSNR >= ${minPsnr} dB, MAE <= 2)`);
      process.exitCode = 1;
    }
  }
} finally {
  rmSync(framesDir, { recursive: true, force: true });
}
