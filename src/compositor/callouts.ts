/**
 * Callouts: a label pointing at an element, with an arrow or a box round it, following the
 * element as the page moves. The plan picks each label's side once and keeps it while it fits,
 * so a label does not jump sides as its element scrolls; the drawing measures the real text and
 * keeps the label inside the frame. Where the take has a layout log, a label picks the side that
 * covers the least of the page: the named elements the log has, and, for what it does not name
 * (a logo, a heading in plain text), how busy that part of the frame is.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Point, RecordedEvent, Rect, ScenarioConfig } from "../types.js";
import type { LayoutSnapshot } from "../layout-log.js";
import { clamp, resolveEasing } from "../motion.js";
import type { LabelLook } from "./theme.js";

export type Side = "top" | "bottom" | "left" | "right";

/** One callout on one frame. Its element's box is in output px, after the camera. */
export interface CalloutDraw {
  text: string;
  style: "arrow" | "box";
  side: Side;
  /** How far the label sits from centred on its element, along its side, output px. */
  shift: number;
  /** 0..1, for the fade in and out. */
  alpha: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Fade lengths, ms. Coming in is a little slower than going, so the eye finds the label. */
const FADE_IN = 220,
  FADE_OUT = 180;

/** Room kept between a label and the frame's edge, as a share of the font size. */
const EDGE = 0.8;

interface Span {
  id: string;
  start: number;
  end: number;
  text: string;
  style: "arrow" | "box";
  side?: Side;
  samples: { t: number; rect: Rect | null }[];
}

/** The take's callouts, in the order they came on. */
export function planCallouts(events: RecordedEvent[], cfg: ScenarioConfig): Span[] {
  // `callouts: false`: the video goes without them, for labels added in an editor later.
  if (cfg.callouts === false) return [];
  const spans = new Map<string, Span>();
  for (const e of [...events].sort((a, b) => a.t - b.t)) {
    if (e.type === "callout")
      spans.set(e.id, {
        id: e.id,
        start: e.t,
        end: Infinity,
        text: e.text,
        style: e.style ?? cfg.callouts.style,
        side: e.side,
        samples: [],
      });
    else if (e.type === "calloutOff") {
      const s = spans.get(e.id);
      if (s) s.end = Math.min(s.end, e.t);
    } else if (e.type === "track")
      spans.get(e.id)?.samples.push({ t: e.t, rect: e.rects[0] ?? null });
  }
  return [...spans.values()];
}

/**
 * Chromium stamps a frame about one frame (15 to 17 ms) after the page measured what it shows.
 * A report up to 10 ms before the stamp is the one the frame shows: the next is a frame later.
 */
const LATENCY = 10;

/** Each callout on screen at source time `tSrc`, over the frame captured at `frameT`: its element's box in CSS px and its fade. */
export function calloutsAt(
  spans: Span[],
  frameT: number,
  tSrc: number,
): { span: Span; rect: Rect; alpha: number }[] {
  const ease = resolveEasing("easeOut");
  const out: { span: Span; rect: Rect; alpha: number }[] = [];
  for (const s of spans) {
    if (tSrc < s.start || tSrc > s.end + FADE_OUT) continue;
    // Where the element was as the frame was drawn. A frame older than the first report shows the
    // page as that report found it: the page has not repainted since.
    let at = s.samples[0];
    for (const sample of s.samples) {
      if (sample.t > frameT - LATENCY) break;
      at = sample;
    }
    // Scrolled out of view or gone: the label goes with it, and comes back with it.
    const rect = at?.rect;
    if (!rect) continue;
    const alpha =
      tSrc > s.end ? 1 - (tSrc - s.end) / FADE_OUT : ease(clamp((tSrc - s.start) / FADE_IN, 0, 1));
    out.push({ span: s, rect, alpha: clamp(alpha, 0, 1) });
  }
  return out;
}

/** A label's size before the real text is measured: Inter's semibold averages about 0.56 em a character. */
function estimate(text: string, fs: number, maxW: number) {
  const padX = fs * 0.7,
    padY = fs * 0.42,
    lh = fs * 1.3;
  const textW = text.length * fs * 0.56;
  const lines = Math.max(1, Math.ceil(textW / maxW));
  return { w: Math.min(textW, maxW) + 2 * padX, h: lines * lh + 2 * padY };
}

/** The gap between an element and its label: an arrow's length, or a box's edge. */
export const gapOf = (style: "arrow" | "box", fs: number) =>
  style === "arrow" ? fs * 2.1 : fs * 0.45;

/** Where a label goes for a side: its box, before it is kept inside the frame. */
export function labelBox(
  side: Side,
  el: { x: number; y: number; w: number; h: number },
  size: { w: number; h: number },
  gap: number,
  shift: number,
) {
  const cx = el.x + el.w / 2,
    cy = el.y + el.h / 2;
  if (side === "top")
    return { x: cx - size.w / 2 + shift, y: el.y - gap - size.h, w: size.w, h: size.h };
  if (side === "bottom")
    return { x: cx - size.w / 2 + shift, y: el.y + el.h + gap, w: size.w, h: size.h };
  if (side === "left")
    return { x: el.x - gap - size.w, y: cy - size.h / 2 + shift, w: size.w, h: size.h };
  return { x: el.x + el.w + gap, y: cy - size.h / 2 + shift, w: size.w, h: size.h };
}

type Box = { x: number; y: number; w: number; h: number };

const overlaps = (a: Box, b: Box, m = 0) =>
  a.x < b.x + b.w + m && b.x < a.x + a.w + m && a.y < b.y + b.h + m && b.y < a.y + a.h + m;
const overlapArea = (a: Box, b: Box) =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
const contains = (outer: Box, inner: Box, m: number) =>
  outer.x <= inner.x + m &&
  outer.y <= inner.y + m &&
  outer.x + outer.w >= inner.x + inner.w - m &&
  outer.y + outer.h >= inner.y + inner.h - m;

const ORDER: Side[] = ["top", "bottom", "right", "left"];
/** How far a label slides along its side to clear what is in the way, in steps: unmoved first, then out either way. */
const SHIFTS = [0, 1, -1, 2, -2, 3, -3, 4, -4];

/** What a label keeps off on one frame, in output px. */
export interface Surroundings {
  /** The caption and the key pill on screen. A label never covers them, as it never covers another label. */
  overlays: Box[];
  /**
   * What the page shows there, from the take's layout log; absent for a take without one, whose
   * labels go where there is room, as they always have. Asked for only when a label picks a side.
   */
  page?: () => PageView;
}

/** The page under a frame, in output px. */
export interface PageView {
  /** The named elements on screen: each one's role, its whole box, and what of it is drawn. */
  elements: { role: string; box: Box; ink: Box }[];
  /** The share, 0 to 1, of a box over which the source frame shows something; absent when its frames can't be read. */
  busy?: (b: Box) => number;
}

/**
 * A side that covers less than this share of what is round its label counts as clear of the
 * page. The repro's header text under a label measured 0.049, open page 0; a hairline border
 * alone stays under it.
 */
const CLEAN = 0.02;

/** Room round a label that counts as under it: text right up against a label reads as covered. */
const PAD = 0.3;

/**
 * What a step along a side costs, against the share of the page covered: a label slid away from
 * its element reads as about something else, so it has to clear five points more for each step.
 */
const SLIDE = 0.05;

/** Roles that sit over the page, hiding what the log still has under them. */
const MODAL = new Set(["dialog", "alertdialog"]);

/**
 * Picks each callout's side frame by frame, keeping the side it had while it still fits, so the
 * label stays put as its element moves. A side fits when the label has room there inside the
 * frame and stays clear of the other labels, the called-out elements, the caption and the key
 * pill. Where two labels would still meet, the later one moves along its side until it clears.
 *
 * A label without a side, or whose side no longer fits, picks one. An author's `side` is tried
 * first, and so is every side in turn when the take has no layout log. With one, the label goes
 * where it covers least of the page: unmoved before moved along a side, and in the order top,
 * bottom, right, left among sides that cover as little. The page is only read then, so a label
 * that keeps its side costs nothing.
 */
export function calloutPlacer(W: number, H: number, fs: number, maxW: number) {
  const sides = new Map<string, Side>();
  return (
    items: { span: Span; box: Box }[],
    around: Surroundings = { overlays: [] },
  ): { side: Side; shift: number }[] => {
    const placed: Box[] = [];
    const m = fs * EDGE;
    let page: PageView | undefined;
    return items.map(({ span, box }, i) => {
      const size = estimate(span.text, fs, maxW);
      const gap = gapOf(span.style, fs);
      const others = items.filter((_, j) => j !== i).map((o) => o.box);
      const room = (side: Side) => {
        const b = labelBox(side, box, size, gap, 0);
        return side === "top"
          ? b.y >= m
          : side === "bottom"
            ? b.y + b.h <= H - m
            : side === "left"
              ? b.x >= m
              : b.x + b.w <= W - m;
      };
      const clear = (b: Box) =>
        !placed.some((p) => overlaps(p, b, fs * 0.3)) &&
        !around.overlays.some((o) => overlaps(o, b, fs * 0.3)) &&
        !others.some((o) => overlaps(o, b));
      const kept = (side: Side, shift: number) => {
        const b = labelBox(side, box, size, gap, shift);
        return { x: clamp(b.x, m, W - m - b.w), y: clamp(b.y, m, H - m - b.h), w: b.w, h: b.h };
      };
      // Slide along the side, a label's height or width at a time, to clear what is in the way.
      const step = (side: Side) =>
        side === "top" || side === "bottom" ? size.w * 0.55 : size.h * 1.15;
      /** The first place along `side` that is clear, unmoved first. */
      const along = (side: Side) => {
        if (!room(side)) return null;
        for (const k of SHIFTS)
          if (clear(kept(side, k * step(side)))) return { side, shift: k * step(side) };
        return null;
      };
      const prev = sides.get(span.id);
      let pick = prev ? along(prev) : null;
      if (!pick && around.page && !span.side) {
        page ??= around.page();
        pick = leastCovering(
          page,
          box,
          fs,
          (side, k) =>
            room(side) && clear(kept(side, k * step(side))) ? kept(side, k * step(side)) : null,
          step,
        );
      }
      // The side it already has came first; then the one the author asked for, then the rest.
      for (const side of pick ? [] : [...new Set([...(span.side ? [span.side] : []), ...ORDER])]) {
        pick = along(side);
        if (pick) break;
      }
      pick ??= {
        side:
          [...(prev ? [prev] : []), ...(span.side ? [span.side] : []), ...ORDER].find(room) ??
          prev ??
          span.side ??
          "top",
        shift: 0,
      };
      sides.set(span.id, pick.side);
      placed.push(kept(pick.side, pick.shift));
      return pick;
    });
  };
}

/**
 * Of the places a label fits, the one that covers least of the page round it: the named
 * elements other than its own and those holding it, and the busy share of the frame. The first
 * that is clean wins, unmoved places before moved ones; failing that, the least covered, each
 * step along a side counting against it.
 */
function leastCovering(
  page: PageView,
  own: Box,
  fs: number,
  at: (side: Side, k: number) => Box | null,
  step: (side: Side) => number,
) {
  const m = fs * 0.15;
  const holders = page.elements.filter((e) => contains(e.box, own, m));
  // In a dialog, the log still has the page under it, which the dialog hides: only the dialog's own elements count.
  const modal = holders
    .filter((e) => MODAL.has(e.role))
    .sort((a, b) => a.box.w * a.box.h - b.box.w * b.box.h)[0];
  // A label sits inside the elements that hold its own (the page's main region, its card), so they don't count.
  const content = page.elements
    .filter((e) => !holders.includes(e) && (!modal || contains(modal.box, e.box, m)))
    .map((e) => e.ink);
  const cost = (b: Box) => {
    const r = {
      x: b.x - fs * PAD,
      y: b.y - fs * PAD,
      w: b.w + 2 * fs * PAD,
      h: b.h + 2 * fs * PAD,
    };
    const area = r.w * r.h;
    const named = Math.min(
      1,
      content.reduce((n, e) => n + overlapArea(r, e) / area, 0),
    );
    return named + (page.busy?.(r) ?? 0);
  };
  let best: { side: Side; shift: number; cost: number } | null = null;
  for (const k of SHIFTS) {
    for (const side of ORDER) {
      const b = at(side, k);
      if (!b) continue;
      const c = cost(b);
      if (c < CLEAN) return { side, shift: k * step(side) };
      const slid = c + SLIDE * Math.abs(k);
      if (!best || slid < best.cost) best = { side, shift: k * step(side), cost: slid };
    }
  }
  return best && { side: best.side, shift: best.shift };
}

// ---------------------------------------------------------------------------
// What is under a label
// ---------------------------------------------------------------------------

/**
 * How busy a source frame is, measured on a grid of 8 CSS px cells: a cell is busy when its
 * lightest and darkest pixels differ by more than BUSY_RANGE, as text, an icon, a picture or
 * a strong edge make them. Open page and a hairline border do not. Summed, so the busy share of
 * any box is four lookups.
 */
export interface BusyGrid {
  cols: number;
  rows: number;
  /** CSS px per cell. */
  cell: number;
  /** `sum[r * (cols + 1) + c]`: busy cells above row r and left of column c. */
  sum: Uint32Array;
}

/** Levels out of 255. Text measured 128 to 255 on the repro, a light grey card border under 40. */
const BUSY_RANGE = 40;

/** The grid of an RGBA image of the page at `scale` image px per CSS px, `px` image px to a cell. */
export function busyGrid(
  rgba: Uint8Array | Uint8ClampedArray,
  w: number,
  h: number,
  scale: number,
  px = 4,
): BusyGrid {
  const cols = Math.ceil(w / px),
    rows = Math.ceil(h / px);
  const lo = new Uint8Array(cols * rows).fill(255),
    hi = new Uint8Array(cols * rows);
  for (let y = 0; y < h; y++) {
    const row = ((y / px) | 0) * cols;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const l = (rgba[i] * 54 + rgba[i + 1] * 183 + rgba[i + 2] * 19) >> 8;
      const k = row + ((x / px) | 0);
      if (l < lo[k]) lo[k] = l;
      if (l > hi[k]) hi[k] = l;
    }
  }
  const sum = new Uint32Array((cols + 1) * (rows + 1));
  for (let r = 0; r < rows; r++) {
    let line = 0;
    for (let c = 0; c < cols; c++) {
      line += hi[r * cols + c] - lo[r * cols + c] > BUSY_RANGE ? 1 : 0;
      sum[(r + 1) * (cols + 1) + c + 1] = sum[r * (cols + 1) + c + 1] + line;
    }
  }
  return { cols, rows, cell: px / scale, sum };
}

/** The busy share of a box in CSS px; what of it is off the page counts as open. */
export function busyShare(g: BusyGrid, b: Box): number {
  const area = (b.w / g.cell) * (b.h / g.cell);
  if (area <= 0) return 0;
  const c0 = clamp(Math.floor(b.x / g.cell), 0, g.cols),
    c1 = clamp(Math.ceil((b.x + b.w) / g.cell), 0, g.cols);
  const r0 = clamp(Math.floor(b.y / g.cell), 0, g.rows),
    r1 = clamp(Math.ceil((b.y + b.h) / g.cell), 0, g.rows);
  const at = (r: number, c: number) => g.sum[r * (g.cols + 1) + c];
  const busy = at(r1, c1) - at(r0, c1) - at(r1, c0) + at(r0, c0);
  return Math.min(1, busy / Math.max(area, 1));
}

type Canvas = typeof import("@napi-rs/canvas");

/**
 * Reads a take's source frames into busy grids, at half the page's CSS size: enough to tell
 * text from open page, and about 10 ms a frame. Only the few frames a label picks a side on
 * are read, and the last few are kept. A frame that can't be read reads as open page.
 */
export function frameReader(
  canvas: Canvas,
  framesDir: string,
  vw: number,
  vh: number,
): (file: string) => BusyGrid | null {
  const scale = 0.5;
  const w = Math.round(vw * scale),
    h = Math.round(vh * scale);
  const small = canvas.createCanvas(w, h);
  const ctx = small.getContext("2d");
  const grids = new Map<string, BusyGrid | null>();
  return (file) => {
    if (grids.has(file)) return grids.get(file)!;
    let grid: BusyGrid | null = null;
    try {
      const im = new canvas.Image();
      im.src = readFileSync(join(framesDir, file));
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(im, 0, 0, w, h);
      grid = busyGrid(ctx.getImageData(0, 0, w, h).data, w, h, scale);
    } catch {
      // A frame missing or unreadable only costs the label its measure of the page: the video
      // still draws, and the named elements still count.
      grid = null;
    }
    grids.set(file, grid);
    if (grids.size > 4) grids.delete(grids.keys().next().value!);
    return grid;
  };
}

/**
 * The page under a frame in output px: the snapshot's named elements, and the frame's busy
 * grid. `toOut` takes a point in viewport CSS px to output px, the camera included.
 */
export function pageView(
  snapshot: LayoutSnapshot | null,
  toOut: (p: Point) => Point,
  grid: BusyGrid | null,
): PageView {
  const o = toOut({ x: 0, y: 0 }),
    u = toOut({ x: 1, y: 1 });
  const sx = u.x - o.x,
    sy = u.y - o.y;
  const out = (b: { x: number; y: number; width: number; height: number }): Box => ({
    x: o.x + b.x * sx,
    y: o.y + b.y * sy,
    w: b.width * sx,
    h: b.height * sy,
  });
  return {
    elements: (snapshot?.elements ?? []).map((e) => ({
      role: e.role,
      box: out(e.box),
      ink: out(e.ink ?? e.box),
    })),
    ...(grid
      ? {
          busy: (b: Box) =>
            busyShare(grid, { x: (b.x - o.x) / sx, y: (b.y - o.y) / sy, w: b.w / sx, h: b.h / sy }),
        }
      : {}),
  };
}

/**
 * Where the caption and the key pill are drawn, roughly, in output px: what a label keeps off.
 * Sized as `estimate` sizes a label, from the text, as draw.ts lays them out.
 */
export function overlayBoxes(
  caption: { text: string | null; alpha: number } | null | undefined,
  hud: { groups: string[][] } | null | undefined,
  look: {
    captions: { fontSize: number; position: "top" | "bottom"; offset: number; maxWidth: number };
    keys: { fontSize: number; position: "top" | "bottom"; offset: number };
  },
  W: number,
  H: number,
): Box[] {
  const out: Box[] = [];
  let above: number | null = null;
  if (caption?.text && caption.alpha > 0.001) {
    const fs = look.captions.fontSize,
      padX = fs * 0.8;
    const textW = caption.text.length * fs * 0.56,
      maxW = Math.max(fs, W * look.captions.maxWidth - 2 * padX);
    const bw = Math.min(textW, maxW) + 2 * padX,
      bh = Math.ceil(textW / maxW) * fs * 1.3 + fs;
    const y =
      look.captions.position === "top"
        ? H * look.captions.offset
        : H - H * look.captions.offset - bh;
    out.push({ x: (W - bw) / 2, y, w: bw, h: bh });
    if (look.captions.position === "bottom") above = y;
  }
  if (hud?.groups.length) {
    const fs = look.keys.fontSize;
    const chars = hud.groups.flat().reduce((n, k) => n + k.length, 0);
    const keys = hud.groups.flat().length;
    const pillW = chars * fs * 0.6 + keys * fs * 1.6 + hud.groups.length * fs * 0.8 + fs * 1.6,
      pillH = fs * 3.3;
    let y = look.keys.position === "top" ? H * look.keys.offset : H - H * look.keys.offset - pillH;
    if (above !== null && look.keys.position === "bottom")
      y = Math.min(y, above - pillH - fs * 0.5);
    out.push({ x: (W - pillW) / 2, y, w: pillW, h: pillH });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

export interface CalloutLook {
  fontSize: number;
  color: string;
  /** The widest a label gets before it wraps, output px. */
  maxWidth: number;
}

/**
 * Draw the frame's callouts in output px, over the page and under the cursor. The label is the
 * caption's dark pill and white semibold text, smaller; the arrow or box carries the colour. A
 * theme's `label` replaces the pill's colour, its text's and its corners.
 */
export function drawCallouts(
  ctx: any,
  list: CalloutDraw[],
  look: CalloutLook,
  W: number,
  H: number,
  font: string,
  label: LabelLook = {},
) {
  const fs = look.fontSize,
    padX = fs * 0.7,
    padY = fs * 0.42,
    lh = fs * 1.3,
    m = fs * EDGE;
  for (const c of list) {
    if (c.alpha <= 0.001) continue;
    ctx.save();
    ctx.globalAlpha = c.alpha;
    ctx.font = `600 ${fs}px ${font}`;
    ctx.textBaseline = "middle";
    const lines = wrap(ctx, c.text, look.maxWidth - 2 * padX);
    const size = {
      w: Math.max(...lines.map((l) => ctx.measureText(l).width)) + 2 * padX,
      h: lines.length * lh + 2 * padY,
    };
    const el = { x: c.x, y: c.y, w: c.w, h: c.h };
    const ringPad = c.style === "box" ? fs * 0.28 : 0;
    const ring = {
      x: el.x - ringPad,
      y: el.y - ringPad,
      w: el.w + 2 * ringPad,
      h: el.h + 2 * ringPad,
    };
    let b = labelBox(c.side, ring, size, gapOf(c.style, fs), c.shift);
    // It slides in toward its element as it fades in.
    const slide = (1 - c.alpha) * fs * 0.35;
    const away =
      c.side === "top"
        ? { x: 0, y: -slide }
        : c.side === "bottom"
          ? { x: 0, y: slide }
          : c.side === "left"
            ? { x: -slide, y: 0 }
            : { x: slide, y: 0 };
    b = {
      x: clamp(b.x + away.x, m, W - m - b.w),
      y: clamp(b.y + away.y, m, H - m - b.h),
      w: b.w,
      h: b.h,
    };

    ctx.strokeStyle = look.color;
    ctx.fillStyle = look.color;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    // A dark halo keeps the colour readable on a light page and a dark one.
    ctx.shadowColor = "rgba(0,0,0,0.45)";
    ctx.shadowBlur = fs * 0.35;
    if (c.style === "box") {
      ctx.lineWidth = fs * 0.12;
      ctx.beginPath();
      ctx.roundRect(
        ring.x,
        ring.y,
        ring.w,
        ring.h,
        Math.min(label.radius ?? fs * 0.35, ring.w / 2, ring.h / 2),
      );
      ctx.stroke();
    } else drawArrow(ctx, c.side, b, el, fs);

    ctx.shadowColor = "rgba(0,0,0,0.35)";
    ctx.shadowBlur = fs * 0.8;
    ctx.shadowOffsetY = fs * 0.15;
    ctx.beginPath();
    ctx.roundRect(b.x, b.y, b.w, b.h, Math.min(b.h / 2, label.radius ?? fs * 0.6));
    ctx.fillStyle = label.surface ?? "rgba(14,14,18,0.86)";
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.fillStyle = label.text ?? "#fff";
    ctx.textAlign = "center";
    lines.forEach((l, i) =>
      ctx.fillText(l, b.x + b.w / 2, b.y + padY + lh * (i + 0.5) + fs * 0.05),
    );
    ctx.restore();
  }
}

/** A line from the label's edge to the element's, ending in a head just short of the element. */
function drawArrow(
  ctx: any,
  side: Side,
  b: { x: number; y: number; w: number; h: number },
  el: { x: number; y: number; w: number; h: number },
  fs: number,
) {
  const inset = Math.min(fs * 0.4, el.w / 2, el.h / 2);
  const off = fs * 0.22;
  let from: { x: number; y: number }, to: { x: number; y: number };
  if (side === "top" || side === "bottom") {
    const x = clamp(b.x + b.w / 2, el.x + inset, el.x + el.w - inset);
    from = {
      x: clamp(x, b.x + fs * 0.6, b.x + b.w - fs * 0.6),
      y: side === "top" ? b.y + b.h : b.y,
    };
    to = { x, y: side === "top" ? el.y - off : el.y + el.h + off };
  } else {
    const y = clamp(b.y + b.h / 2, el.y + inset, el.y + el.h - inset);
    from = {
      x: side === "left" ? b.x + b.w : b.x,
      y: clamp(y, b.y + fs * 0.4, b.y + b.h - fs * 0.4),
    };
    to = { x: side === "left" ? el.x - off : el.x + el.w + off, y };
  }
  const len = Math.hypot(to.x - from.x, to.y - from.y);
  // A label kept inside the frame can end up over its element, with no room for an arrow.
  if (len < fs * 0.9) return;
  const ux = (to.x - from.x) / len,
    uy = (to.y - from.y) / len;
  const head = fs * 0.5;
  ctx.lineWidth = fs * 0.12;
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(to.x - ux * head * 0.6, to.y - uy * head * 0.6);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(to.x - ux * head - uy * head * 0.55, to.y - uy * head + ux * head * 0.55);
  ctx.lineTo(to.x - ux * head + uy * head * 0.55, to.y - uy * head - ux * head * 0.55);
  ctx.closePath();
  ctx.fill();
}

function wrap(ctx: any, text: string, maxW: number): string[] {
  const lines: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/)) {
      const next = line ? line + " " + word : word;
      if (line && ctx.measureText(next).width > maxW) {
        lines.push(line);
        line = word;
      } else line = next;
    }
    lines.push(line);
  }
  return lines;
}
