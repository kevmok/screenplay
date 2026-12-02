/**
 * Redaction at render time: which parts of the page each frame hides, and the pixel work that
 * hides them. A hidden box is worked out from the captured frame at its own resolution and then
 * drawn under the camera like the page, so zooming in magnifies the smear, never the text.
 */
import type { RecordedEvent, RecordingManifest, Rect, RedactBox, RedactStyle, ScenarioConfig } from "../types.js";
import { sourceAt } from "./camera-edits.js";

/** One box to hide, in page CSS px. */
export interface RedactRect extends Rect {
  style: RedactStyle;
  /** Strength in page CSS px: the blur's radius or a block's size. */
  amount: number;
}

export const REDACT_DEFAULTS = { style: "blur" as RedactStyle, amount: 12 };

/**
 * How far back a frame looks for where a moving element was. Chromium stamps a frame about one
 * frame (16 ms) after the page measured what it shows, and a busy machine adds a frame or two,
 * so every place the element held in the last 50 ms is hidden: a scroll can only over-cover.
 */
const LOOKBACK = 50;

/**
 * How long after a frame's time a report can still be that frame's. A deterministic frame's time
 * is rounded down to the ms, and moving the page's stamp of its report onto the take's clock adds
 * float error, so the report can land a fraction of a ms after the frame. The next frame's report
 * comes at least 8 ms later, at 120 fps.
 */
const AHEAD = 1;

/** Room round each box, CSS px, for antialiasing, descenders and italics that overhang it. */
const PAD = 3;

/** The look's redaction settings, filled out. `null`: render without any. */
export function redactLook(cfg: ScenarioConfig): { style: RedactStyle; amount: number; boxes: RedactBox[] } | null {
  const r = cfg.redact;
  if (r === false) return null;
  const obj = r && !Array.isArray(r) ? r : {};
  return { style: obj.style ?? REDACT_DEFAULTS.style, amount: obj.amount ?? REDACT_DEFAULTS.amount, boxes: obj.boxes ?? [] };
}

interface Rule {
  start: number;
  end: number;
  style?: RedactStyle;
  amount?: number;
  /** Where its elements were, in time order. */
  samples: { t: number; rects: Rect[] }[];
}

/** The take's redactions and the look's boxes, as a lookup by frame time. */
export interface RedactPlan {
  /** Boxes to hide on the frame captured at `frameT`, shown at source time `tSrc`. */
  at(frameT: number, tSrc: number): RedactRect[];
  /** How many redactions the take recorded, and boxes the look adds. */
  count: number;
}

/**
 * `manifest` is the take before camera edits and `cfg` the look a box's times are read with, as
 * `screenplay frame` reads them. Camera edits change none of the take's redactions, but on the
 * edited take a box's seconds land elsewhere: a zoom added before a time-lapse moves in real time,
 * so the lapse plays later.
 */
export function planRedactions(manifest: RecordingManifest, cfg: ScenarioConfig): RedactPlan {
  const look = redactLook(cfg);
  if (!look) return { at: () => [], count: 0 };
  const rules = rulesOf(manifest.events);
  const boxes = boxesOf(manifest, cfg, look.boxes);
  const of = (r: Rect, style = look.style, amount = look.amount): RedactRect => ({
    x: r.x - PAD, y: r.y - PAD, width: r.width + 2 * PAD, height: r.height + 2 * PAD, style, amount,
  });
  return {
    count: rules.size + boxes.length,
    at(frameT, tSrc) {
      const out: RedactRect[] = [];
      for (const rule of rules.values()) {
        // On and off by when the frame is shown: a page that has not repainted since shows a frame
        // captured long before redact() was called.
        if (tSrc < rule.start || tSrc > rule.end) continue;
        for (const r of rectsAround(rule.samples, frameT)) out.push(of(r, rule.style, rule.amount));
      }
      for (const b of boxes) if (tSrc >= b.from && tSrc <= b.until) out.push(of(b.rect));
      return out;
    },
  };
}

/**
 * Whether what was typed at source time `t` stays off the key overlay: while anything was redacted,
 * by the take or by one of the look's boxes, as the session hides typing while it records (see
 * `typingHidden` in session.ts). It is read from the take's redactions, so a take recorded before
 * the session hid typing is covered too, and `redact: false` leaves it hidden: that render shows
 * what the redactions covered on the page, not what was typed.
 */
export function typingHidden(manifest: RecordingManifest, cfg: ScenarioConfig): (t: number) => boolean {
  const spans = [...rulesOf(manifest.events).values()].map((r) => ({ from: r.start, until: r.end }));
  spans.push(...boxesOf(manifest, cfg, redactLook(cfg)?.boxes ?? []));
  return (t) => spans.some((s) => t >= s.from && t <= s.until);
}

/** The look's boxes, timed on the take's clock. */
function boxesOf(manifest: RecordingManifest, cfg: ScenarioConfig, boxes: RedactBox[]) {
  return boxes.map((b) => ({
    rect: b.box,
    from: b.from === undefined ? -Infinity : sourceAt(manifest, cfg, b.from),
    until: b.until === undefined ? Infinity : sourceAt(manifest, cfg, b.until),
  }));
}

/** Every redaction a take recorded, by id. */
function rulesOf(events: RecordedEvent[]): Map<string, Rule> {
  const rules = new Map<string, Rule>();
  for (const e of [...events].sort((a, b) => a.t - b.t)) {
    if (e.type === "redact") rules.set(e.id, { start: e.t, end: Infinity, style: e.style, amount: e.amount, samples: [] });
    else if (e.type === "unredact") {
      const r = rules.get(e.id);
      if (r) r.end = Math.min(r.end, e.t);
    } else if (e.type === "track") rules.get(e.id)?.samples.push({ t: e.t, rects: e.rects });
  }
  return rules;
}

/**
 * Every place the elements held from `LOOKBACK` ms before `t` up to its own report, `AHEAD` ms
 * after it at the latest. A frame older than the first report shows the page as that report found
 * it: had the page repainted in between, there would be a newer frame.
 */
function rectsAround(samples: { t: number; rects: Rect[] }[], t: number): Rect[] {
  const from = t - LOOKBACK;
  // The last sample at or before the window opens, then every one inside it.
  let lo = 0, hi = samples.length - 1, first = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t <= from) { first = mid; lo = mid + 1; } else hi = mid - 1;
  }
  const out: Rect[] = [];
  const add = (i: number) => {
    for (const r of samples[i].rects) if (!out.some((o) => same(o, r))) out.push(r);
  };
  let i = Math.max(0, first);
  for (; i < samples.length && samples[i].t <= t + AHEAD; i++) add(i);
  if (i === 0 && samples.length) add(0);
  return out;
}

const same = (a: Rect, b: Rect) => Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5;

// ---------------------------------------------------------------------------
// Pixels
// ---------------------------------------------------------------------------

/** A hidden box, worked out: an image to draw over the box, and whether to draw it smoothed. */
export interface Patch {
  canvas: any;
  smooth: boolean;
}

/**
 * The image that hides `src` (a box in the image's own pixels). `amount` is in the same pixels,
 * and is raised to a third of the box's height, so a headline is hidden as surely as small text.
 *
 * Blur shrinks the box with its surroundings to about four pixels per blur radius, blurs that
 * three times with a box filter (close to a Gaussian), and is drawn back smoothed. Pixelate
 * averages blocks of `amount` pixels and is drawn back without smoothing. Solid is the box's
 * average colour. None of them keeps detail finer than `amount`, at any zoom.
 */
export function makePatch(img: any, src: { x: number; y: number; w: number; h: number }, style: RedactStyle, amount: number, makeCanvas: (w: number, h: number) => any): Patch | null {
  const size = Math.max(amount, src.h / 3);
  if (src.w < 1 || src.h < 1) return null;
  if (style === "solid" || style === "pixelate") {
    const cols = style === "solid" ? 1 : Math.max(1, Math.round(src.w / size));
    const rows = style === "solid" ? 1 : Math.max(1, Math.round(src.h / size));
    const c = makeCanvas(cols, rows);
    const g = c.getContext("2d");
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = "high";
    // Halving until close to the target averages every pixel; one big step would sample a few.
    const small = shrink(img, src, cols, rows, makeCanvas);
    g.drawImage(small.canvas, small.x, small.y, small.w, small.h, 0, 0, cols, rows);
    return { canvas: c, smooth: false };
  }
  // Blur: the margin lets the edges blur with what is round them rather than fade to nothing.
  const margin = Math.ceil(size * 2);
  const x0 = Math.max(0, Math.floor(src.x - margin)), y0 = Math.max(0, Math.floor(src.y - margin));
  const x1 = Math.min(img.width, Math.ceil(src.x + src.w + margin)), y1 = Math.min(img.height, Math.ceil(src.y + src.h + margin));
  if (x1 - x0 < 1 || y1 - y0 < 1) return null;
  const k = Math.max(1, size / 4);
  const w = Math.max(1, Math.round((x1 - x0) / k)), h = Math.max(1, Math.round((y1 - y0) / k));
  const small = shrink(img, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, w, h, makeCanvas);
  const c = makeCanvas(w, h);
  const g = c.getContext("2d");
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = "high";
  g.drawImage(small.canvas, small.x, small.y, small.w, small.h, 0, 0, w, h);
  const data = g.getImageData(0, 0, w, h);
  const radius = Math.max(1, Math.round(size / k / 1.7));
  for (let pass = 0; pass < 3; pass++) {
    boxBlur(data.data, w, h, radius, true);
    boxBlur(data.data, w, h, radius, false);
  }
  g.putImageData(data, 0, 0);
  // Only the box itself is drawn, from where it sits in the blurred surroundings.
  const out = makeCanvas(Math.max(1, Math.round(src.w / k)), Math.max(1, Math.round(src.h / k)));
  const og = out.getContext("2d");
  og.drawImage(c, (src.x - x0) / k, (src.y - y0) / k, src.w / k, src.h / k, 0, 0, out.width, out.height);
  return { canvas: out, smooth: true };
}

/** `src` of the image scaled to about `w` x `h`, in steps of a half so every pixel is averaged in. */
function shrink(img: any, src: { x: number; y: number; w: number; h: number }, w: number, h: number, makeCanvas: (w: number, h: number) => any) {
  let cur: { canvas: any; x: number; y: number; w: number; h: number } = { canvas: img, ...src };
  while (cur.w / 2 > w * 1.5 || cur.h / 2 > h * 1.5) {
    const nw = Math.max(w, Math.ceil(cur.w / 2)), nh = Math.max(h, Math.ceil(cur.h / 2));
    const c = makeCanvas(nw, nh);
    const g = c.getContext("2d");
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = "high";
    g.drawImage(cur.canvas, cur.x, cur.y, cur.w, cur.h, 0, 0, nw, nh);
    cur = { canvas: c, x: 0, y: 0, w: nw, h: nh };
  }
  return cur;
}

/** One pass of a box blur over RGBA, along rows or columns. Edges repeat their last pixel. */
function boxBlur(px: Uint8ClampedArray, w: number, h: number, r: number, rows: boolean) {
  const n = rows ? w : h, lines = rows ? h : w;
  const step = rows ? 4 : w * 4;
  const line = new Float32Array(n * 4);
  const span = 2 * r + 1;
  for (let l = 0; l < lines; l++) {
    const base = rows ? l * w * 4 : l * 4;
    for (let i = 0; i < n; i++) for (let c = 0; c < 4; c++) line[i * 4 + c] = px[base + i * step + c];
    for (let c = 0; c < 4; c++) {
      let sum = 0;
      for (let i = -r; i <= r; i++) sum += line[Math.min(n - 1, Math.max(0, i)) * 4 + c];
      for (let i = 0; i < n; i++) {
        px[base + i * step + c] = sum / span;
        sum += line[Math.min(n - 1, i + r + 1) * 4 + c] - line[Math.max(0, i - r) * 4 + c];
      }
    }
  }
}

/** Draw a patch over the box `dest` in the context's current coordinates, its corners rounded by `radius`. */
export function drawPatch(ctx: any, patch: Patch, dest: { x: number; y: number; w: number; h: number }, radius: number) {
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(dest.x, dest.y, dest.w, dest.h, Math.min(radius, dest.w / 2, dest.h / 2));
  ctx.clip();
  ctx.imageSmoothingEnabled = patch.smooth;
  if (patch.smooth) ctx.imageSmoothingQuality = "high";
  ctx.drawImage(patch.canvas, 0, 0, patch.canvas.width, patch.canvas.height, dest.x, dest.y, dest.w, dest.h);
  ctx.restore();
}

/**
 * Hide boxes on a still image drawn at its own size at the origin of `ctx`: a screenshot, a
 * step sheet's tile. `rects` are in page CSS px, `cssWidth` the page's width in them.
 */
export function redactStill(ctx: any, img: any, rects: RedactRect[], cssWidth: number, makeCanvas: (w: number, h: number) => any) {
  const k = img.width / cssWidth;
  for (const r of rects) {
    const src = clip({ x: r.x * k, y: r.y * k, w: r.width * k, h: r.height * k }, img.width, img.height);
    if (!src) continue;
    const patch = makePatch(img, src, r.style, r.amount * k, makeCanvas);
    if (patch) drawPatch(ctx, patch, src, 4 * k);
  }
}

/** A box cut to the image. */
export function clip(b: { x: number; y: number; w: number; h: number }, W: number, H: number) {
  const x0 = Math.max(0, b.x), y0 = Math.max(0, b.y), x1 = Math.min(W, b.x + b.w), y1 = Math.min(H, b.y + b.h);
  return x1 - x0 >= 1 && y1 - y0 >= 1 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

/**
 * A JPEG screenshot with boxes hidden, as a JPEG. `rects` are in page CSS px over a page
 * `cssWidth` wide. Used for the stills a take or a rehearsal writes: views, dry-run shots.
 */
export function redactJpeg(native: typeof import("@napi-rs/canvas"), jpeg: Buffer, rects: RedactRect[], cssWidth: number, quality = 80): Buffer {
  if (!rects.length) return jpeg;
  const img = new native.Image();
  img.src = jpeg;
  const canvas = native.createCanvas(img.width, img.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  redactStill(ctx, img, rects, cssWidth, (w, h) => native.createCanvas(w, h));
  return canvas.toBuffer("image/jpeg", quality);
}

/** The boxes a still hides for elements measured live, padded and styled as the render does. */
export function stillRects(rects: Rect[], cfg: ScenarioConfig): RedactRect[] {
  const look = redactLook(cfg) ?? REDACT_DEFAULTS;
  return rects.map((r) => ({ x: r.x - PAD, y: r.y - PAD, width: r.width + 2 * PAD, height: r.height + 2 * PAD, style: look.style, amount: look.amount }));
}
