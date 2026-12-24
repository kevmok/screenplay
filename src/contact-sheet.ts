import { Effect } from "effect";
import { OVERLAY_FAMILY, overlayFontFiles } from "./compositor/fonts.js";
import { readFileSync, writeFileSync } from "node:fs";
import { nativeCanvas } from "./compositor/canvas.js";
import { RenderError, messageOf } from "./errors.js";
import type { RedactRect } from "./compositor/redact.js";
import { redactStill } from "./compositor/redact-pixels.js";

export interface SheetItem {
  file: string;
  label: string;
  /** Boxes to hide on the image, in page CSS px over a page `cssWidth` wide. */
  redact?: { rects: RedactRect[]; cssWidth: number };
}

export interface PixelTile {
  label: string;
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

type Tile = SheetItem | PixelTile | { label: string; canvas: import("@napi-rs/canvas").Canvas };

/** Sample the worker's RGBA or limited-range BT.709 I420 while the encoder owns the frame.
 * Keep only thumbnail pixels so 4K frames can be released immediately. */
export function sampleTile(
  src: Uint8Array,
  w: number,
  h: number,
  rgba: boolean,
  label: string,
): PixelTile {
  const width = Math.min(480, w);
  const height = Math.max(1, Math.round((width * h) / w));
  const data = new Uint8ClampedArray(width * height * 4);
  const area = w * h;
  let i = 0;
  for (let y = 0; y < height; y++) {
    const sy = Math.floor(((y + 0.5) * h) / height);
    for (let x = 0; x < width; x++) {
      const sx = Math.floor(((x + 0.5) * w) / width);
      const p = sy * w + sx;
      if (rgba) {
        data[i++] = src[p * 4];
        data[i++] = src[p * 4 + 1];
        data[i++] = src[p * 4 + 2];
        data[i++] = src[p * 4 + 3];
      } else {
        const c = area + (sy >> 1) * (w >> 1) + (sx >> 1);
        const l = 1.16438 * (src[p] - 16);
        const u = src[c] - 128,
          v = src[c + area / 4] - 128;
        data[i++] = l + 1.79274 * v;
        data[i++] = l - 0.21325 * u - 0.53291 * v;
        data[i++] = l + 2.1124 * u;
        data[i++] = 255;
      }
    }
  }
  return { width, height, data, label };
}

export interface SheetOptions {
  columns: number;
  /** Width of each cell in px. */
  cellWidth: number;
  /** Width / height of each image. */
  aspect: number;
  /** JPEG quality. Default 80. */
  quality?: number;
}

/**
 * Tile images into one labelled JPEG. One image is far cheaper for an agent to look at than a
 * dozen.
 */
export const contactSheet = Effect.fn("contact-sheet.contactSheet")(function* (
  items: Tile[],
  outPath: string,
  opts: SheetOptions,
) {
  const native = yield* nativeCanvas;
  return yield* Effect.try({
    try: () => sheetNative(native, items, outPath, opts),
    catch: (cause) =>
      new RenderError({
        message: `Could not draw the contact sheet ${outPath}: ${messageOf(cause)}`,
        cause,
      }),
  });
});

function sheetNative(
  m: typeof import("@napi-rs/canvas"),
  items: Tile[],
  outPath: string,
  opts: SheetOptions,
) {
  const gap = 12,
    labelH = 28;
  const cols = Math.max(1, Math.min(opts.columns, items.length));
  const rows = Math.ceil(items.length / cols);
  const cellW = opts.cellWidth;
  const imgH = Math.round(cellW / opts.aspect);
  const width = cols * cellW + (cols + 1) * gap;
  const height = rows * (imgH + labelH) + (rows + 1) * gap;
  const canvas = m.createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#111";
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  for (const f of overlayFontFiles())
    if (f.weight === "500")
      m.GlobalFonts.registerFromPath(f.path, OVERLAY_FAMILY, { weight: "500" });
  ctx.font = `500 13px "${OVERLAY_FAMILY}", "SF Pro Text", -apple-system, "Segoe UI", "Helvetica Neue", "DejaVu Sans", Arial, sans-serif`;
  ctx.textBaseline = "middle";
  items.forEach((it, i) => {
    const x = gap + (i % cols) * (cellW + gap);
    const y = gap + Math.floor(i / cols) * (imgH + labelH + gap);
    const img = tileImage(m, it);
    // object-fit: cover
    const k = Math.max(cellW / img.width, imgH / img.height);
    const sw = cellW / k,
      sh = imgH / k;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x, y, cellW, imgH, 4);
    ctx.clip();
    ctx.fillStyle = "#000";
    ctx.fillRect(x, y, cellW, imgH);
    ctx.drawImage(img, (img.width - sw) / 2, (img.height - sh) / 2, sw, sh, x, y, cellW, imgH);
    ctx.restore();
    let label = it.label;
    ctx.fillStyle = "#eee";
    if (ctx.measureText(label).width > cellW) {
      while (label.length > 1 && ctx.measureText(label + "…").width > cellW)
        label = label.slice(0, -1);
      label += "…";
    }
    ctx.fillText(label, x, y + imgH + labelH / 2);
  });
  writeFileSync(outPath, canvas.toBuffer("image/jpeg", opts.quality ?? 80));
}

function tileImage(m: typeof import("@napi-rs/canvas"), it: Tile) {
  if ("canvas" in it) return it.canvas;
  if ("data" in it) {
    const canvas = m.createCanvas(it.width, it.height);
    canvas.getContext("2d").putImageData(new m.ImageData(it.data, it.width, it.height), 0, 0);
    return canvas;
  }
  const raw = new m.Image();
  raw.src = readFileSync(it.file);
  if (!it.redact?.rects.length) return raw;
  const hidden = m.createCanvas(raw.width, raw.height);
  const ctx = hidden.getContext("2d");
  ctx.drawImage(raw, 0, 0);
  redactStill(ctx, raw, it.redact.rects, it.redact.cssWidth, (w, h) => m.createCanvas(w, h));
  return hidden;
}
