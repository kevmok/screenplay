/**
 * Callouts: a label pointing at an element, with an arrow or a box round it, following the
 * element as the page moves. The plan picks each label's side once and keeps it while it fits,
 * so a label does not jump sides as its element scrolls; the drawing measures the real text and
 * keeps the label inside the frame.
 */
import type { RecordedEvent, Rect, ScenarioConfig } from "../types.js";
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
const FADE_IN = 220, FADE_OUT = 180;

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
  const spans = new Map<string, Span>();
  for (const e of [...events].sort((a, b) => a.t - b.t)) {
    if (e.type === "callout") spans.set(e.id, { id: e.id, start: e.t, end: Infinity, text: e.text, style: e.style ?? cfg.callouts.style, side: e.side, samples: [] });
    else if (e.type === "calloutOff") {
      const s = spans.get(e.id);
      if (s) s.end = Math.min(s.end, e.t);
    } else if (e.type === "track") spans.get(e.id)?.samples.push({ t: e.t, rect: e.rects[0] ?? null });
  }
  return [...spans.values()];
}

/**
 * Chromium stamps a frame about one frame (15 to 17 ms) after the page measured what it shows.
 * A report up to 10 ms before the stamp is the one the frame shows: the next is a frame later.
 */
const LATENCY = 10;

/** Each callout on screen at source time `tSrc`, over the frame captured at `frameT`: its element's box in CSS px and its fade. */
export function calloutsAt(spans: Span[], frameT: number, tSrc: number): { span: Span; rect: Rect; alpha: number }[] {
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
    const alpha = tSrc > s.end ? 1 - (tSrc - s.end) / FADE_OUT : ease(clamp((tSrc - s.start) / FADE_IN, 0, 1));
    out.push({ span: s, rect, alpha: clamp(alpha, 0, 1) });
  }
  return out;
}

/** A label's size before the real text is measured: Inter's semibold averages about 0.56 em a character. */
function estimate(text: string, fs: number, maxW: number) {
  const padX = fs * 0.7, padY = fs * 0.42, lh = fs * 1.3;
  const textW = text.length * fs * 0.56;
  const lines = Math.max(1, Math.ceil(textW / maxW));
  return { w: Math.min(textW, maxW) + 2 * padX, h: lines * lh + 2 * padY };
}

/** The gap between an element and its label: an arrow's length, or a box's edge. */
export const gapOf = (style: "arrow" | "box", fs: number) => (style === "arrow" ? fs * 2.1 : fs * 0.45);

/** Where a label goes for a side: its box, before it is kept inside the frame. */
export function labelBox(side: Side, el: { x: number; y: number; w: number; h: number }, size: { w: number; h: number }, gap: number, shift: number) {
  const cx = el.x + el.w / 2, cy = el.y + el.h / 2;
  if (side === "top") return { x: cx - size.w / 2 + shift, y: el.y - gap - size.h, w: size.w, h: size.h };
  if (side === "bottom") return { x: cx - size.w / 2 + shift, y: el.y + el.h + gap, w: size.w, h: size.h };
  if (side === "left") return { x: el.x - gap - size.w, y: cy - size.h / 2 + shift, w: size.w, h: size.h };
  return { x: el.x + el.w + gap, y: cy - size.h / 2 + shift, w: size.w, h: size.h };
}

const overlaps = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }, m = 0) =>
  a.x < b.x + b.w + m && b.x < a.x + a.w + m && a.y < b.y + b.h + m && b.y < a.y + a.h + m;

const ORDER: Side[] = ["top", "bottom", "right", "left"];

/**
 * Picks each callout's side frame by frame, keeping the side it had while it still fits, so the
 * label stays put as its element moves. A side fits when the label has room there inside the
 * frame and stays clear of the other labels and called-out elements. Where two labels would
 * still meet, the later one moves along its side until it clears.
 */
export function calloutPlacer(W: number, H: number, fs: number, maxW: number) {
  const sides = new Map<string, Side>();
  return (items: { span: Span; box: { x: number; y: number; w: number; h: number } }[]): { side: Side; shift: number }[] => {
    const placed: { x: number; y: number; w: number; h: number }[] = [];
    const m = fs * EDGE;
    return items.map(({ span, box }, i) => {
      const size = estimate(span.text, fs, maxW);
      const gap = gapOf(span.style, fs);
      const others = items.filter((_, j) => j !== i).map((o) => o.box);
      const room = (side: Side) => {
        const b = labelBox(side, box, size, gap, 0);
        return side === "top" ? b.y >= m : side === "bottom" ? b.y + b.h <= H - m : side === "left" ? b.x >= m : b.x + b.w <= W - m;
      };
      const clear = (b: { x: number; y: number; w: number; h: number }) => !placed.some((p) => overlaps(p, b, fs * 0.3)) && !others.some((o) => overlaps(o, b));
      const kept = (side: Side, shift: number) => {
        const b = labelBox(side, box, size, gap, shift);
        return { x: clamp(b.x, m, W - m - b.w), y: clamp(b.y, m, H - m - b.h), w: b.w, h: b.h };
      };
      const prev = sides.get(span.id);
      // The side it already has comes first, then the one the author asked for.
      const wanted = [...new Set([...(prev ? [prev] : []), ...(span.side ? [span.side] : []), ...ORDER])];
      let pick: { side: Side; shift: number } | null = null;
      for (const side of wanted) {
        if (!room(side)) continue;
        if (clear(kept(side, 0))) { pick = { side, shift: 0 }; break; }
        // Slide along the side, a label's height or width at a time, to clear what is in the way.
        const step = side === "top" || side === "bottom" ? size.w * 0.55 : size.h * 1.15;
        for (let k = 1; k <= 4 && !pick; k++) {
          for (const dir of [1, -1]) {
            if (clear(kept(side, dir * k * step))) { pick = { side, shift: dir * k * step }; break; }
          }
        }
        if (pick) break;
      }
      pick ??= { side: wanted.find(room) ?? prev ?? span.side ?? "top", shift: 0 };
      sides.set(span.id, pick.side);
      placed.push(kept(pick.side, pick.shift));
      return pick;
    });
  };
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
export function drawCallouts(ctx: any, list: CalloutDraw[], look: CalloutLook, W: number, H: number, font: string, label: LabelLook = {}) {
  const fs = look.fontSize, padX = fs * 0.7, padY = fs * 0.42, lh = fs * 1.3, m = fs * EDGE;
  for (const c of list) {
    if (c.alpha <= 0.001) continue;
    ctx.save();
    ctx.globalAlpha = c.alpha;
    ctx.font = `600 ${fs}px ${font}`;
    ctx.textBaseline = "middle";
    const lines = wrap(ctx, c.text, look.maxWidth - 2 * padX);
    const size = { w: Math.max(...lines.map((l) => ctx.measureText(l).width)) + 2 * padX, h: lines.length * lh + 2 * padY };
    const el = { x: c.x, y: c.y, w: c.w, h: c.h };
    const ringPad = c.style === "box" ? fs * 0.28 : 0;
    const ring = { x: el.x - ringPad, y: el.y - ringPad, w: el.w + 2 * ringPad, h: el.h + 2 * ringPad };
    let b = labelBox(c.side, ring, size, gapOf(c.style, fs), c.shift);
    // It slides in toward its element as it fades in.
    const slide = (1 - c.alpha) * fs * 0.35;
    const away = c.side === "top" ? { x: 0, y: -slide } : c.side === "bottom" ? { x: 0, y: slide } : c.side === "left" ? { x: -slide, y: 0 } : { x: slide, y: 0 };
    b = { x: clamp(b.x + away.x, m, W - m - b.w), y: clamp(b.y + away.y, m, H - m - b.h), w: b.w, h: b.h };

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
      ctx.roundRect(ring.x, ring.y, ring.w, ring.h, Math.min(label.radius ?? fs * 0.35, ring.w / 2, ring.h / 2));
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
    lines.forEach((l, i) => ctx.fillText(l, b.x + b.w / 2, b.y + padY + lh * (i + 0.5) + fs * 0.05));
    ctx.restore();
  }
}

/** A line from the label's edge to the element's, ending in a head just short of the element. */
function drawArrow(ctx: any, side: Side, b: { x: number; y: number; w: number; h: number }, el: { x: number; y: number; w: number; h: number }, fs: number) {
  const inset = Math.min(fs * 0.4, el.w / 2, el.h / 2);
  const off = fs * 0.22;
  let from: { x: number; y: number }, to: { x: number; y: number };
  if (side === "top" || side === "bottom") {
    const x = clamp(b.x + b.w / 2, el.x + inset, el.x + el.w - inset);
    from = { x: clamp(x, b.x + fs * 0.6, b.x + b.w - fs * 0.6), y: side === "top" ? b.y + b.h : b.y };
    to = { x, y: side === "top" ? el.y - off : el.y + el.h + off };
  } else {
    const y = clamp(b.y + b.h / 2, el.y + inset, el.y + el.h - inset);
    from = { x: side === "left" ? b.x + b.w : b.x, y: clamp(y, b.y + fs * 0.4, b.y + b.h - fs * 0.4) };
    to = { x: side === "left" ? el.x - off : el.x + el.w + off, y };
  }
  const len = Math.hypot(to.x - from.x, to.y - from.y);
  // A label kept inside the frame can end up over its element, with no room for an arrow.
  if (len < fs * 0.9) return;
  const ux = (to.x - from.x) / len, uy = (to.y - from.y) / len;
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
      if (line && ctx.measureText(next).width > maxW) { lines.push(line); line = word; } else line = next;
    }
    lines.push(line);
  }
  return lines;
}
