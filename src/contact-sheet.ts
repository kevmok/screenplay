import { chromium } from "playwright";
import { Effect } from "effect";
import { OVERLAY_FAMILY, overlayFontFiles } from "./compositor/fonts.js";
import { readFileSync, writeFileSync } from "node:fs";
import { extname } from "node:path";
import type { BrowserConfig } from "./types.js";
import { ensureChromium, resolveExecutablePath } from "./browser.js";
import { nativeCanvas } from "./compositor/canvas.js";
import { BrowserError, RenderError } from "./errors.js";

export interface SheetItem {
  file: string;
  label: string;
}

export interface SheetOptions {
  columns: number;
  /** Width of each cell in px. */
  cellWidth: number;
  /** Width / height of each image. */
  aspect: number;
  browser: BrowserConfig;
  /** JPEG quality. Default 80. */
  quality?: number;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Tile images into one labelled JPEG. One image is far cheaper for an agent to look at than a
 * dozen. Drawn with the native canvas, or in a throwaway Chromium page where that does not load.
 */
export const contactSheet = Effect.fn("contact-sheet.contactSheet")(function* (items: SheetItem[], outPath: string, opts: SheetOptions) {
  const native = yield* nativeCanvas.pipe(
    // No Skia on this machine: Chromium draws the same sheet.
    Effect.catchTag("RenderError", () => Effect.succeed(null)),
  );
  if (native) {
    return yield* Effect.try({
      try: () => sheetNative(native, items, outPath, opts),
      catch: (cause) => new RenderError({ message: `Could not draw the contact sheet ${outPath}: ${message(cause)}`, cause }),
    });
  }
  yield* Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => {
            ensureChromium(opts.browser);
            return chromium.launch({ headless: true, executablePath: resolveExecutablePath(opts.browser) });
          },
          catch: (cause) => new BrowserError({ message: `Could not start Chromium to draw the contact sheet: ${message(cause)}`, cause }),
        }),
        (b) => Effect.promise(() => b.close()),
      );
      yield* Effect.tryPromise({
        try: () => sheetInPage(browser, items, outPath, opts),
        catch: (cause) => new BrowserError({ message: `Could not draw the contact sheet ${outPath}: ${message(cause)}`, cause }),
      });
    }),
  );
});

/** {@link contactSheet} as a Promise. It rejects with the `RenderError` or `BrowserError`. */
export function makeContactSheet(items: SheetItem[], outPath: string, opts: SheetOptions): Promise<void> {
  return Effect.runPromise(contactSheet(items, outPath, opts));
}

async function sheetInPage(browser: import("playwright").Browser, items: SheetItem[], outPath: string, opts: SheetOptions) {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  const gap = 12, labelH = 28;
  const cols = Math.max(1, Math.min(opts.columns, items.length));
  const rows = Math.ceil(items.length / cols);
  const cellW = opts.cellWidth;
  const imgH = Math.round(cellW / opts.aspect);
  const width = cols * cellW + (cols + 1) * gap;
  const height = rows * (imgH + labelH) + (rows + 1) * gap;
  const cells = items
    .map((it) => {
      const mime = extname(it.file).toLowerCase() === ".png" ? "image/png" : "image/jpeg";
      const data = readFileSync(it.file).toString("base64");
      return `<div class="cell"><img src="data:${mime};base64,${data}"><div class="label">${escapeHtml(it.label)}</div></div>`;
    })
    .join("");
  await page.setViewportSize({ width, height });
  await page.setContent(`<!doctype html><html><head><style>
    body{margin:0;background:#111;font-family:ui-sans-serif,system-ui,sans-serif;color:#eee}
    .grid{display:grid;grid-template-columns:repeat(${cols},${cellW}px);gap:${gap}px;padding:${gap}px}
    .cell img{width:${cellW}px;height:${imgH}px;object-fit:cover;display:block;background:#000;border-radius:4px}
    .label{height:${labelH}px;line-height:${labelH}px;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  </style></head><body><div class="grid">${cells}</div></body></html>`);
  await page.screenshot({ path: outPath, type: "jpeg", quality: opts.quality ?? 80, fullPage: true });
}

function sheetNative(m: typeof import("@napi-rs/canvas"), items: SheetItem[], outPath: string, opts: SheetOptions) {
  const gap = 12, labelH = 28;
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
  for (const f of overlayFontFiles()) if (f.weight === 500) m.GlobalFonts.registerFromPath(f.path, OVERLAY_FAMILY, { weight: "500" });
  ctx.font = `500 13px "${OVERLAY_FAMILY}", "SF Pro Text", -apple-system, "Segoe UI", "Helvetica Neue", "DejaVu Sans", Arial, sans-serif`;
  ctx.textBaseline = "middle";
  items.forEach((it, i) => {
    const x = gap + (i % cols) * (cellW + gap);
    const y = gap + Math.floor(i / cols) * (imgH + labelH + gap);
    const img = new m.Image();
    img.src = readFileSync(it.file);
    // object-fit: cover
    const k = Math.max(cellW / img.width, imgH / img.height);
    const sw = cellW / k, sh = imgH / k;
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
      while (label.length > 1 && ctx.measureText(label + "…").width > cellW) label = label.slice(0, -1);
      label += "…";
    }
    ctx.fillText(label, x, y + imgH + labelH / 2);
  });
  writeFileSync(outPath, canvas.toBuffer("image/jpeg", opts.quality ?? 80));
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}
