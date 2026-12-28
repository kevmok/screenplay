/**
 * Redaction at render time: which parts of the page each frame hides. A hidden box is worked out
 * from the captured frame at its own resolution and then drawn under the camera like the page, so
 * zooming in magnifies the smear, never the text. The pixel work is in redact-pixels.ts.
 */
import type {
  RecordedEvent,
  RecordingManifest,
  Rect,
  RedactBox,
  RedactStyle,
  ScenarioConfig,
} from "../types.js";
import { layoutRules } from "../privacy/auto-pii.js";
import type { LayoutLog } from "../layout-log.js";
import { sourceAt } from "./edits.js";

/** One box to hide, in page CSS px. */
export interface RedactRect extends Rect {
  style: Exclude<RedactStyle, "replace">;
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
export function redactLook(
  cfg: ScenarioConfig,
): { style: RedactStyle; amount: number; boxes: RedactBox[] } | null {
  const r = cfg.redact;
  if (r === false) return null;
  const obj = r && !Array.isArray(r) ? r : {};
  return {
    style: obj.style ?? REDACT_DEFAULTS.style,
    amount: obj.amount ?? REDACT_DEFAULTS.amount,
    boxes: obj.boxes ?? [],
  };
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
  at(frameT: number, tSrc: number, covered?: (id: string) => void, until?: number): RedactRect[];
  /** How many redactions the take recorded, and boxes the look adds. */
  count: number;
}

/**
 * `manifest` is the take before edits and `cfg` the look a box's times are read with, as
 * `screenplay frame` reads them. Edits change none of the take's redactions, but on the
 * edited take a box's seconds land elsewhere: a zoom added before a time-lapse moves in real time,
 * so the lapse plays later.
 */
export function planRedactions(
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  layout: LayoutLog | null = null,
): RedactPlan {
  const look = redactLook(cfg);
  if (!look) return { at: () => [], count: 0 };
  const rules = rulesOf(manifest.events);
  for (const [id, samples] of layoutRules(cfg, layout)) {
    rules.set("layout." + id, { start: 0, end: Infinity, style: "blur", samples });
  }
  const boxes = boxesOf(manifest, cfg, look.boxes, layout);
  const of = (r: Rect, style = look.style, amount = look.amount): RedactRect => ({
    x: r.x - PAD,
    y: r.y - PAD,
    width: r.width + 2 * PAD,
    height: r.height + 2 * PAD,
    style: style === "replace" ? "solid" : style,
    amount,
  });
  return {
    count: rules.size + boxes.length,
    at(frameT, tSrc, covered, until) {
      // Burning an image on disk must include a mask that starts before its next repaint.
      const active = (from: number, to: number) =>
        tSrc <= to && (tSrc >= from || (until !== undefined && from < until));
      const out: RedactRect[] = [];
      for (const [id, rule] of rules) {
        // On and off by when the frame is shown: a page that has not repainted since shows a frame
        // captured long before redact() was called.
        if (!active(rule.start, rule.end)) continue;
        const rects = rectsAround(rule.samples, frameT);
        if (rects.length) covered?.(id);
        for (const r of rects) out.push(of(r, rule.style, rule.amount));
      }
      for (const [i, b] of boxes.entries())
        if (active(b.from, b.until)) {
          covered?.("box." + i);
          out.push(of(b.rect));
        }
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
export function typingHidden(
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  layout: LayoutLog | null = null,
): (t: number) => boolean {
  const spans = [...rulesOf(manifest.events).values()].map((r) => ({
    from: r.start,
    until: r.end,
  }));
  spans.push(...boxesOf(manifest, cfg, redactLook(cfg)?.boxes ?? [], layout));
  return (t) => spans.some((s) => t >= s.from && t <= s.until);
}

/** The look's boxes, timed on the take's clock. */
function boxesOf(
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  boxes: RedactBox[],
  layout: LayoutLog | null,
) {
  return boxes.map((b) => ({
    rect: b.box,
    from: b.from === undefined ? -Infinity : sourceAt(manifest, cfg, b.from, layout),
    until: b.until === undefined ? Infinity : sourceAt(manifest, cfg, b.until, layout),
  }));
}

/** Every redaction a take recorded, by id. */
function rulesOf(events: RecordedEvent[]): Map<string, Rule> {
  const rules = new Map<string, Rule>();
  for (const e of [...events].sort((a, b) => a.t - b.t)) {
    if (e.type === "redact")
      rules.set(e.id, { start: e.t, end: Infinity, style: e.style, amount: e.amount, samples: [] });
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
  let lo = 0,
    hi = samples.length - 1,
    first = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t <= from) {
      first = mid;
      lo = mid + 1;
    } else hi = mid - 1;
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

const same = (a: Rect, b: Rect) =>
  Math.abs(a.x - b.x) < 0.5 &&
  Math.abs(a.y - b.y) < 0.5 &&
  Math.abs(a.width - b.width) < 0.5 &&
  Math.abs(a.height - b.height) < 0.5;

/** The boxes a still hides for elements measured live, padded and styled as the render does. */
export function stillRects(rects: Rect[], cfg: ScenarioConfig): RedactRect[] {
  const look = redactLook(cfg) ?? REDACT_DEFAULTS;
  return rects.map((r) => ({
    x: r.x - PAD,
    y: r.y - PAD,
    width: r.width + 2 * PAD,
    height: r.height + 2 * PAD,
    style: look.style === "replace" ? "solid" : look.style,
    amount: look.amount,
  }));
}
