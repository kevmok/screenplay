// After building target/screenplay-gpu, run with node --import tsx screenplay_gpu/parity-check.mjs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas, GlobalFonts, Image, Path2D } from "@napi-rs/canvas";
import { paintBackground } from "../../src/compositor/background.ts";
import { deviceLayout } from "../../src/compositor/device.ts";
import { drawComposite } from "../../src/compositor/draw.ts";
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
const looks = [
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

// A deterministic page with high-frequency text and hard edges through the redaction boxes.
function page(width, height) {
  const canvas = createCanvas(width, height);
  const c = canvas.getContext("2d");
  c.fillStyle = "#fafbfd";
  c.fillRect(0, 0, width, height);
  c.fillStyle = "#202944";
  c.fillRect(0, 0, width, 66);
  c.fillStyle = "#62d6aa";
  c.fillRect(16, 12, 21, 21);
  c.font = "bold 20px Arial";
  c.fillStyle = "#ffffff";
  c.fillText("Workspace", 52, 31);
  c.font = "16px Arial";
  for (let y = 72; y < height; y += 64) {
    c.fillStyle = "#e2e8f3";
    c.fillRect(16, y + 54, width - 32, 1);
    c.fillStyle = "#4874cf";
    c.fillRect(24, y + 12, 32, 32);
    c.fillStyle = "#273558";
    c.fillText("Draft proposal · reference " + y, 80, y + 34);
    c.fillStyle = "#ccdcff";
    c.fillRect(width - 180, y + 14, 148, 30);
  }
  return canvas.toBuffer("image/png");
}

// Mean local SSIM over non-overlapping 8x8 RGB channel blocks, population moments.
// PSNR and MAE include every RGB sample. Verify opaque alpha separately.
function compare(a, b, w, h) {
  assert.equal((w % 8) + (h % 8), 0);
  assert.equal(a.length, w * h * 4);
  assert.equal(b.length, a.length);
  let square = 0,
    absolute = 0,
    similarity = 0;
  for (let i = 3; i < a.length; i += 4) {
    assert.equal(a[i], 255);
    assert.equal(b[i], 255);
  }
  for (let y = 0; y < h; y += 8)
    for (let x = 0; x < w; x += 8)
      for (let c = 0; c < 3; c++) {
        let s = 0,
          t = 0,
          ss = 0,
          tt = 0,
          st = 0;
        for (let j = 0; j < 8; j++)
          for (let i = 0; i < 8; i++) {
            const at = ((y + j) * w + x + i) * 4 + c;
            const u = a[at],
              v = b[at];
            s += u;
            t += v;
            ss += u * u;
            tt += v * v;
            st += u * v;
            square += (u - v) ** 2;
            absolute += Math.abs(u - v);
          }
        const m = s / 64,
          n = t / 64;
        const c1 = 2.55 ** 2,
          c2 = 7.65 ** 2;
        similarity +=
          ((2 * m * n + c1) * (2 * (st / 64 - m * n) + c2)) /
          ((m * m + n * n + c1) * ((ss + tt) / 64 - m * m - n * n + c2));
      }
  const count = w * h * 3;
  return {
    ssim: (similarity * 64) / count,
    psnr: 10 * Math.log10((255 ** 2 * count) / square),
    mae: absolute / count,
  };
}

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
    writeFileSync(
      plan,
      JSON.stringify({
        version: 1,
        setup,
        framesDir,
        outputPath,
        background,
        fonts,
        format: "rgba",
        encoder: "videotoolbox",
        fps: 25,
        crf: 18,
        lossless: false,
        draft: false,
        maxBytes: null,
        frames: [{ instruction: frame, repeat: 1, ptsNs: 0, durationNs: 40000000 }],
      }),
    );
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
