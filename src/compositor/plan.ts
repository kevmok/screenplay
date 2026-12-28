import type {
  CameraTarget,
  Easing,
  FrameIndexEntry,
  Point,
  RecordedEvent,
  RecordingManifest,
  ScenarioConfig,
  WaitEdit,
} from "../types.js";
import type { LayoutLog } from "../layout-log.js";
import { planAutoZoom } from "./auto-zoom.js";
import type { RedactPlan, RedactRect } from "./redact.js";
import {
  clamp,
  lerp,
  resolveEasing,
  springStep,
  type SpringOptions,
  type SpringState,
} from "../motion.js";
import { typesCharacter } from "../keys.js";
import { localeReadingTime } from "../i18n/subtitles-i18n.js";

export const MAX_PLAN_FRAMES = 600_000;

export function planSizeError(
  durationMs: number,
  fps: number,
  reservedFrames = 0,
): string | undefined {
  const count = reservedFrames + Math.max(1, Math.ceil((durationMs / 1000) * fps));
  if (
    !Number.isFinite(durationMs) ||
    durationMs < 0 ||
    fps <= 0 ||
    !Number.isSafeInteger(count) ||
    count > MAX_PLAN_FRAMES
  )
    return `Invalid render duration or frame count. Limit the video to ${MAX_PLAN_FRAMES} frames at ${fps} fps.`;
}

/**
 * Recording segments as [start, end] in ms. Implicit whole-run segment if the scenario never
 * opted in. Here rather than in the runner, so rendering does not load the runner.
 */
export function recordingSegments(
  events: RecordingManifest["events"],
  duration: number,
): [number, number][] {
  const segs: [number, number][] = [];
  let open: number | null = null;
  let sawAny = false;
  // In time order, so a pause and resume added to the end of a hand-edited manifest still apply.
  for (const ev of [...events].sort((a, b) => a.t - b.t)) {
    if (ev.type !== "recording") continue;
    sawAny = true;
    if ((ev.state === "start" || ev.state === "resume") && open === null) open = ev.t;
    if ((ev.state === "pause" || ev.state === "stop") && open !== null) {
      segs.push([open, ev.t]);
      open = null;
    }
  }
  if (open !== null) segs.push([open, duration]);
  if (!sawAny) return [[0, duration]];
  return segs;
}

/**
 * A stretch of source time that is kept in the output. `rate` is how fast source time
 * advances relative to output time: 1 is real time, 8 means the stretch plays 8x faster
 * (time-lapse), so it occupies `(srcEnd - srcStart) / rate` of output time.
 *
 * A range with `rateEnd` changes pace as it plays: its rate moves in a straight line, over output
 * time, from `rate` at its start to `rateEnd` at its end. That is how a sped-up loading span eases
 * into and out of its faster pace without a jump. It occupies its source time over the average of
 * the two rates.
 */
export interface KeptRange {
  srcStart: number;
  srcEnd: number;
  outStart: number;
  rate: number;
  rateEnd?: number;
  /**
   * A hold: the video stays on the frame at `srcStart` for this many ms of output, with `rate` 0
   * and `srcEnd` equal to `srcStart`. A freeze holds the current frame. A speech hold waits before an action.
   */
  still?: number;
  freeze?: true;
}

/**
 * Source-time windows a cut must not touch, and a time-lapse must not speed up: the full
 * span of every camera animation, plus a small settling margin on each side. Cutting inside
 * one of these would jump the camera mid-move and read as a broken zoom.
 */
export function cameraBusyWindows(keys: CameraKeyframe[], margin = 120): [number, number][] {
  return keys
    .map((k) => [k.t - margin, k.t + k.duration + margin] as [number, number])
    .sort((a, b) => a[0] - b[0]);
}

/**
 * Piece of source time with the rate it plays at: `rate` 1 is real time, higher is faster.
 * A `rate` of Infinity is dropped entirely.
 */
interface Piece {
  srcStart: number;
  srcEnd: number;
  rate: number;
  /** The rate at the piece's end, when its pace changes as it plays. See {@link KeptRange}. */
  rateEnd?: number;
}

type Paced = Pick<Piece, "srcStart" | "srcEnd" | "rate" | "rateEnd">;

/** How long a range or piece plays in the video: its source time over its average rate. */
const outLength = (p: Paced) =>
  p.rateEnd === undefined
    ? (p.srcEnd - p.srcStart) / p.rate
    : (2 * (p.srcEnd - p.srcStart)) / (p.rate + p.rateEnd);

/**
 * Source time into a range at `tau` of output time into it. A changing pace covers
 * `rate * tau + (rateEnd - rate) * tau² / (2 * length)`.
 */
function srcInto(p: Paced, tau: number): number {
  if (p.rateEnd === undefined) return tau * p.rate;
  const len = outLength(p);
  const t = clamp(tau, 0, len);
  return p.rate * t + ((p.rateEnd - p.rate) * t * t) / (2 * len);
}

/**
 * Output time into a range at which source time `d` into it plays: {@link srcInto} solved for
 * tau. Written as `2d / (rate + √…)` so a pace that barely changes loses no precision.
 */
function outInto(p: Paced, d: number): number {
  if (p.rateEnd === undefined) return d / p.rate;
  const a = (p.rateEnd - p.rate) / (2 * outLength(p));
  return (2 * d) / (p.rate + Math.sqrt(Math.max(0, p.rate * p.rate + 4 * a * d)));
}

/** Part of a piece, from source time `from` to `to`, playing at the pace the whole piece has there. */
function clipPiece(p: Piece, from: number, to: number): Piece {
  if (p.rateEnd === undefined) return { srcStart: from, srcEnd: to, rate: p.rate };
  const { rate, rateEnd } = p;
  const len = outLength(p);
  const rateAt = (src: number) => rate + ((rateEnd - rate) * outInto(p, src - p.srcStart)) / len;
  return { srcStart: from, srcEnd: to, rate: rateAt(from), rateEnd: rateAt(to) };
}

/** How long a range lasts in the output, a hold included. */
const rangeLength = (r: KeptRange) => (r.rate === 0 ? (r.still ?? 0) : outLength(r));

/**
 * The timeline with the video held still at each of `holds`: `at` is ms of output on the timeline
 * as given, and the frame there stays up for `ms` before the video goes on. Holds at one moment
 * add up. A hold at or past the end holds the last frame.
 */
export function holdStill(
  ranges: KeptRange[],
  holds: { at: number; ms: number; freeze?: true }[],
): { ranges: KeptRange[]; added: number } {
  const queue = holds.filter((h) => h.ms > 0).sort((a, b) => a.at - b.at);
  if (!queue.length || !ranges.length) return { ranges, added: 0 };
  const out: KeptRange[] = [];
  let shift = 0;
  let q = 0;
  for (const r of ranges) {
    const end = r.outStart + rangeLength(r);
    let piece = { ...r };
    while (q < queue.length && queue[q].at < end) {
      const at = Math.max(queue[q].at, piece.outStart);
      const src =
        piece.rate === 0
          ? piece.srcStart
          : Math.min(piece.srcEnd, piece.srcStart + srcInto(piece, at - piece.outStart));
      if (piece.rate === 0) {
        // A speech pause can land inside an explicit freeze.
        if (at > piece.outStart)
          out.push({ ...piece, outStart: piece.outStart + shift, still: at - piece.outStart });
        piece = { ...piece, outStart: at, still: end - at };
      }
      // Each part keeps the pace the whole range has there, so a hold inside a ramp doesn't change it.
      if (at > piece.outStart)
        out.push({
          ...piece,
          ...clipPiece(piece, piece.srcStart, src),
          outStart: piece.outStart + shift,
        });
      out.push({
        srcStart: src,
        srcEnd: src,
        outStart: at + shift,
        rate: 0,
        still: queue[q].ms,
        ...(queue[q].freeze && { freeze: true as const }),
      });
      shift += queue[q].ms;
      piece = { ...piece, ...clipPiece(piece, src, piece.srcEnd), outStart: at };
      q++;
    }
    if (end > piece.outStart || piece.rate === 0)
      out.push({ ...piece, outStart: piece.outStart + shift });
  }
  const last = ranges[ranges.length - 1];
  const total = last.outStart + rangeLength(last);
  for (; q < queue.length; q++) {
    out.push({
      srcStart: last.srcEnd,
      srcEnd: last.srcEnd,
      outStart: total + shift,
      rate: 0,
      still: queue[q].ms,
      ...(queue[q].freeze && { freeze: true as const }),
    });
    shift += queue[q].ms;
  }
  return { ranges: out, added: shift };
}

/**
 * An idle event's edit mode. Manifests get edited by hand, so a factor of 1 or less plays in
 * real time, and a value screenplay doesn't know is an error rather than a silent trim.
 */
function editMode(ev: Extract<RecordedEvent, { type: "idle" }>): WaitEdit {
  const edit: unknown = ev.edit ?? "keep";
  if (typeof edit === "number") return edit > 1 ? edit : "keep";
  if (edit === "keep" || edit === "trim") return edit;
  throw new Error(
    `Idle event at t=${ev.t} (${ev.reason}) has an unknown edit ${JSON.stringify(edit)}. Use "keep", "trim" or a time-lapse factor such as 8.`,
  );
}

/** Source time an idle stretch keeps, and how fast it plays, given its edit mode. */
function editIdle(
  ev: Extract<RecordedEvent, { type: "idle" }>,
  cfg: ScenarioConfig,
  protect: [number, number][],
): Piece[] {
  // Waiting is the default: a wait is shown in real time unless it asks otherwise.
  const mode = editMode(ev);
  const len = ev.end - ev.t;

  if (mode === "keep") return [{ srcStart: ev.t, srcEnd: ev.end, rate: 1 }];
  if (typeof mode === "number" && mode > 1) {
    // Time-lapse: the whole wait is shown, compressed. Camera moves inside it still play in
    // real time, so a zoom reads as a zoom rather than a snap.
    return realTimeSpans(ev, protect, mode);
  }

  // Trim: keep the opening, and keep any camera work that happens during the wait, but
  // drop what lies between them. A zoom inside a long wait therefore still plays in full,
  // with the dead time on either side of it removed.
  if (!cfg.idleTrim.enabled) return [{ srcStart: ev.t, srcEnd: ev.end, rate: 1 }];
  if (len <= cfg.idleTrim.threshold) return [{ srcStart: ev.t, srcEnd: ev.end, rate: 1 }];

  // Spans that must survive: the opening build-up, plus every camera move in the wait.
  const opening: [number, number][] =
    cfg.idleTrim.keep > 0 ? [[ev.t, ev.t + cfg.idleTrim.keep]] : [];
  return realTimeSpans(ev, [...opening, ...protect], Infinity);
}

/**
 * Split a wait into pieces: the parts inside `spans` play in real time, and the rest plays
 * at `rate`. An infinite rate drops the rest.
 */
function realTimeSpans(
  ev: { t: number; end: number },
  spans: [number, number][],
  rate: number,
): Piece[] {
  const keepSpans: [number, number][] = [];
  for (const [w0, w1] of spans) {
    const a = Math.max(w0, ev.t);
    const b = Math.min(w1, ev.end);
    if (b > a) keepSpans.push([a, b]);
  }
  keepSpans.sort((x, y) => x[0] - y[0]);
  const merged: [number, number][] = [];
  for (const span of keepSpans) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push([span[0], span[1]]);
  }

  // Cover the whole wait explicitly so the caller never keeps an implicit gap.
  const pieces: Piece[] = [];
  let cursor = ev.t;
  for (const [a, b] of merged) {
    if (a > cursor) pieces.push({ srcStart: cursor, srcEnd: a, rate });
    pieces.push({ srcStart: a, srcEnd: b, rate: 1 });
    cursor = b;
  }
  if (cursor < ev.end) pieces.push({ srcStart: cursor, srcEnd: ev.end, rate });
  return pieces;
}

/** Stretches of time, sorted, with any that touch or overlap joined. */
function joined(spans: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const [a, b] of [...spans].sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else if (b > a) out.push([a, b]);
  }
  return out;
}

/** What is left of `spans` once every stretch in `cuts` is taken out. */
function without(spans: [number, number][], cuts: [number, number][]): [number, number][] {
  const holes = joined(cuts);
  return spans.flatMap(([a, b]) => {
    const left: [number, number][] = [];
    let cursor = a;
    for (const [c0, c1] of holes) {
      if (c1 <= cursor || c0 >= b) continue;
      if (c0 > cursor) left.push([cursor, c0]);
      cursor = Math.max(cursor, c1);
    }
    if (cursor < b) left.push([cursor, b]);
    return left;
  });
}

/**
 * Play a stretch at `speed`, rising to it from real time over `ramp` ms of output and falling back
 * the same way, so the viewer sees the pace pick up rather than jump. A rise covers
 * `ramp * (1 + speed) / 2` of source time. A stretch too short for both at full speed peaks lower,
 * still taking `ramp` each way, and one too short to get past real time is left as it is.
 */
function rampPieces(a: number, b: number, speed: number, ramp: number, explicit = false): Piece[] {
  const len = b - a;
  if (ramp <= 0) return [{ srcStart: a, srcEnd: b, rate: speed }];
  const rise = Math.min(explicit ? len / 2 : Infinity, (ramp * (1 + speed)) / 2);
  if (2 * rise <= len) {
    const middle: Piece[] =
      len - 2 * rise > 1e-6 ? [{ srcStart: a + rise, srcEnd: b - rise, rate: speed }] : [];
    return [
      { srcStart: a, srcEnd: a + rise, rate: 1, rateEnd: speed },
      ...middle,
      { srcStart: b - rise, srcEnd: b, rate: speed, rateEnd: 1 },
    ];
  }
  // Up for `ramp` and straight back down: the two halves cover `ramp * (1 + peak)` of source time.
  const peak = len / ramp - 1;
  if (peak <= 1.01) return [];
  const mid = a + len / 2;
  return [
    { srcStart: a, srcEnd: mid, rate: 1, rateEnd: peak },
    { srcStart: mid, srcEnd: b, rate: peak, rateEnd: 1 },
  ];
}

/** A loading span the render plays faster, in source time, and how long it plays in the video. */
export interface LoadingSpeedUp {
  t: number;
  end: number;
  what: string;
  speed: number;
  /** Source ms of it on camera, and the ms of video they play in. */
  shown: number;
  out: number;
}

/**
 * The loading spans the look speeds up, as pieces of the timeline. A span plays faster only where
 * it is on camera and the scenario has not edited the time itself: a wait with an edit of its own
 * (`s.lapse`, `s.trim`, `s.keep`, `edit:`) keeps that edit, so nothing is sped up twice, and a
 * camera move inside a span plays in real time, as it does in a time-lapse.
 */
export function planLoading(
  { events, duration }: Pick<RecordingManifest, "events" | "duration">,
  cfg: ScenarioConfig,
  protect: [number, number][] = [],
): { pieces: Piece[]; spans: LoadingSpeedUp[] } {
  const look = cfg.loading;
  const logged = events.filter(
    (ev): ev is Extract<RecordedEvent, { type: "loading" }> => ev.type === "loading",
  );
  if (!look || !(look.speed > 1) || !logged.length) return { pieces: [], spans: [] };
  const segments = recordingSegments(events, duration);
  const claimed = events.flatMap((ev): [number, number][] =>
    ev.type === "idle" && ev.edit !== undefined ? [[ev.t, ev.end]] : [],
  );
  // The page logs one span at a time; a hand-edited manifest may not, so overlapping spans join.
  const spans: { t: number; end: number; what: string }[] = [];
  for (const ev of [...logged].sort((x, y) => x.t - y.t)) {
    const last = spans[spans.length - 1];
    if (last && ev.t <= last.end) last.end = Math.max(last.end, ev.end);
    else if (ev.end > ev.t) spans.push({ t: ev.t, end: ev.end, what: ev.what });
  }

  const pieces: Piece[] = [];
  const out: LoadingSpeedUp[] = [];
  for (const span of spans) {
    const whole: [number, number][] = [[span.t, span.end]];
    // The span less its time off camera: before recording starts, while paused, after it stops.
    const onCamera = without(whole, without(whole, segments));
    const shown = onCamera.reduce((n, [a, b]) => n + b - a, 0);
    if (shown < look.minDuration) continue;
    const mine = without(onCamera, [...claimed, ...protect]).flatMap(([a, b]) =>
      rampPieces(a, b, look.speed, look.ramp),
    );
    if (!mine.length) continue;
    const sped = mine.reduce((n, p) => n + p.srcEnd - p.srcStart, 0);
    pieces.push(...mine);
    out.push({
      ...span,
      speed: look.speed,
      shown,
      out: shown - sped + mine.reduce((n, p) => n + outLength(p), 0),
    });
  }
  return { pieces, spans: out };
}

/**
 * Build the mapping from output time to source time.
 *
 * Recording segments are split by every wait's edit mode. Cuts never begin inside a camera
 * animation: when a wait and a zoom overlap, the wait plays through the zoom whole and only
 * the remainder is trimmed. Time-lapse waits replay at their own rate instead of jumping,
 * and slow down to real time for any zoom inside them. Loading spans play faster too, where the
 * look asks, easing in and out of their pace.
 */
export function buildTimeline(
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  busy: [number, number][] = [],
): { ranges: KeptRange[]; outDuration: number; loading: LoadingSpeedUp[] } {
  const segments = recordingSegments(manifest.events, manifest.duration);
  const protect = cfg.idleTrim.protectCamera ? busy : [];

  // Every wait becomes pieces covering its own span. Those in real time are left out: real time
  // is what fills the gaps between pieces anyway, and a loading span may speed up a plain wait.
  const loading = planLoading(manifest, cfg, protect);
  const edits = manifest.events
    .filter((ev): ev is Extract<RecordedEvent, { type: "idle" }> => ev.type === "idle")
    .flatMap((ev) => editIdle(ev, cfg, protect))
    .filter((p) => p.srcEnd > p.srcStart && p.rate !== 1)
    .concat(loading.pieces)
    .sort((a, b) => a.srcStart - b.srcStart);

  const ranges: KeptRange[] = [];
  let out = 0;
  let ei = 0;
  for (const [segStart, segEnd] of segments) {
    let cursor = segStart;
    while (cursor < segEnd) {
      // Skip edits that end before the cursor or start after the segment.
      while (ei < edits.length && edits[ei].srcEnd <= cursor) ei++;
      const next = ei < edits.length && edits[ei].srcStart < segEnd ? edits[ei] : null;

      if (!next) {
        const end = segEnd;
        ranges.push({ srcStart: cursor, srcEnd: end, outStart: out, rate: 1 });
        out += end - cursor;
        cursor = end;
        break;
      }

      // Real time up to the start of this edit.
      if (next.srcStart > cursor) {
        ranges.push({ srcStart: cursor, srcEnd: next.srcStart, outStart: out, rate: 1 });
        out += next.srcStart - cursor;
        cursor = next.srcStart;
      }

      const from = Math.max(cursor, next.srcStart);
      const to = Math.min(next.srcEnd, segEnd);
      if (Number.isFinite(next.rate)) {
        const piece =
          from === next.srcStart && to === next.srcEnd ? next : clipPiece(next, from, to);
        ranges.push({
          srcStart: from,
          srcEnd: to,
          outStart: out,
          rate: piece.rate,
          ...(piece.rateEnd === undefined ? {} : { rateEnd: piece.rateEnd }),
        });
        out += outLength(piece);
      }
      // Infinite rate (a trimmed tail) contributes no output and is simply skipped.
      cursor = to;
      ei++;
    }
  }
  return { ranges, outDuration: out, loading: loading.spans };
}

export interface TemporalSpan {
  kind: "cut" | "speed" | "freeze";
  start: number;
  end: number;
  speed?: number;
  ramp?: number;
  still?: number;
}

/** Explicit rates replace automatic pacing only on retained footage. Never restore paused or trimmed frames. */
export function retime(timeline: ReturnType<typeof buildTimeline>, spans: TemporalSpan[]) {
  const pieces = spans
    .flatMap((s): Piece[] => {
      if (s.kind === "freeze") return [];
      if (s.kind === "cut") return [{ srcStart: s.start, srcEnd: s.end, rate: Infinity }];
      // Shorten both ramps symmetrically when there isn't room for a plateau.
      return rampPieces(s.start, s.end, s.speed!, s.ramp ?? 0, true);
    })
    .sort((a, b) => a.srcStart - b.srcStart);
  const ranges: KeptRange[] = [];
  let outDuration = 0;
  const append = (p: Piece, from: number, to: number) => {
    if (to <= from || !Number.isFinite(p.rate)) return;
    const part = clipPiece(p, from, to);
    ranges.push({ ...part, outStart: outDuration });
    outDuration += outLength(part);
  };
  for (const r of timeline.ranges) {
    let cursor = r.srcStart;
    for (const p of pieces) {
      if (p.srcEnd <= cursor) continue;
      if (p.srcStart >= r.srcEnd) break;
      append(r, cursor, p.srcStart);
      const end = Math.min(p.srcEnd, r.srcEnd);
      append(p, Math.max(cursor, p.srcStart), end);
      cursor = end;
    }
    append(r, cursor, r.srcEnd);
  }
  const holds = spans.flatMap((s) =>
    s.kind === "freeze"
      ? [{ at: sourceToOut(ranges, s.start) ?? outDuration, ms: s.still!, freeze: true as const }]
      : [],
  );
  const held = holdStill(ranges, holds);
  return { ranges: held.ranges, outDuration: outDuration + held.added, loading: timeline.loading };
}

export function outToSource(ranges: KeptRange[], tOut: number): number {
  let lo = 0,
    hi = ranges.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ranges[mid].outStart <= tOut) lo = mid;
    else hi = mid - 1;
  }
  const r = ranges[lo];
  // Advance source time at the range's own pace, clamped to the end of the range.
  return Math.min(r.srcEnd, r.srcStart + srcInto(r, tOut - r.outStart));
}

/**
 * Output time at which a source moment plays. A moment inside a cut plays where the cut lands;
 * one outside every recorded stretch never plays (null).
 */
export function sourceToOut(ranges: KeptRange[], tSrc: number): number | null {
  if (!ranges.length || tSrc < ranges[0].srcStart) return null;
  for (const [i, r] of ranges.entries()) {
    if (tSrc < r.srcStart) return r.outStart;
    if (tSrc > r.srcEnd) continue;
    // A freeze shows the event immediately. A narration pause waits for it.
    if (r.freeze) return r.outStart;
    if (r.rate === 0) {
      if (ranges[i + 1]?.rate === 0 && ranges[i + 1].srcStart === tSrc) continue;
      return r.outStart + (r.still ?? 0);
    }
    if (tSrc === r.srcEnd && ranges[i + 1]?.rate === 0) continue;
    return r.outStart + outInto(r, tSrc - r.srcStart);
  }
  return null;
}

/**
 * Did source time actually get dropped between two source times?
 *
 * Two adjacent ranges are not a cut: when range A ends exactly where range B starts, source
 * time flows continuously across the boundary and the output is identical to one range. Only
 * a genuine gap means a jump, so this compares source continuity rather than range indices.
 * A time-lapse is not a cut either: source time runs faster there, but it never jumps.
 */
export function crossesCut(ranges: KeptRange[], srcA: number, srcB: number): boolean {
  if (srcB <= srcA) return false;
  for (let i = 1; i < ranges.length; i++) {
    const start = ranges[i].srcStart;
    if (start > srcB) break;
    if (start > srcA && start > ranges[i - 1].srcEnd + 0.5) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Camera
// ---------------------------------------------------------------------------

export interface CameraKeyframe {
  spring?: SpringOptions;
  t: number;
  target: CameraTarget;
  duration: number;
  easing: Easing;
  follow: boolean;
  /** Keep the fitted target in view, even in a fill crop. */
  framed?: boolean;
}

const FULL = (vw: number, vh: number): CameraTarget => ({ cx: vw / 2, cy: vh / 2, scale: 1 });

/**
 * One zoom of a take, from when the camera starts moving in to when it starts moving out (or
 * another zoom takes over), in source time. A look's `edits` name zooms by their place in this list.
 */
export interface ZoomSpan {
  kind: "manual" | "auto";
  start: number;
  end: number;
  /** Where the camera went first. An automatic zoom may re-centre on later clicks. */
  target: CameraTarget;
  /** A manual zoom's event, and the zoomOut that ended it, if one did. */
  event?: Extract<RecordedEvent, { type: "zoom" }>;
  endEvent?: Extract<RecordedEvent, { type: "zoomOut" }>;
  /** An automatic zoom's first and last interaction. */
  first?: number;
  last?: number;
}

/**
 * Turn zoom events plus (optionally) click and typing events into a camera keyframe list.
 * Auto zooms start slightly before the interaction, which is only possible because we
 * do this in post.
 */
export function planCamera(
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  layout: LayoutLog | null = null,
): CameraKeyframe[] {
  return planZooms(manifest, cfg, layout).keys;
}

/** {@link planCamera}, with the zooms the keyframes make. */
export function planZooms(
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  layout: LayoutLog | null = null,
): { keys: CameraKeyframe[]; zooms: ZoomSpan[] } {
  const { width, height } = manifest.viewport;
  const keys: CameraKeyframe[] = [];
  const zooms: ZoomSpan[] = [];
  const events = [...manifest.events].sort((a, b) => a.t - b.t);

  // Plan explicit moves first, including edits, so even a future zoom can veto an episode.
  let open: ZoomSpan | undefined;
  const manual: [number, number][] = [];
  for (const ev of events) {
    if (ev.type !== "zoom" && ev.type !== "zoomOut") continue;
    if (open) open.end = ev.t;
    if (ev.type === "zoom") {
      keys.push({
        t: ev.t,
        target: ev.target,
        duration: ev.duration,
        easing: ev.easing,
        follow: ev.follow ?? false,
        framed: true,
      });
      open = { kind: "manual", event: ev, start: ev.t, end: manifest.duration, target: ev.target };
      zooms.push(open);
    } else {
      keys.push({
        t: ev.t,
        target: FULL(width, height),
        duration: ev.duration,
        easing: ev.easing,
        follow: false,
      });
      if (open) open.endEvent = ev;
      // Even a standalone zoomOut owns the camera through its transition.
      manual.push([ev.t, ev.t + ev.duration]);
      open = undefined;
    }
  }
  if (cfg.zoom.auto || events.some((e) => e.type === "autoZoomOn")) {
    for (const span of zooms) manual.push([span.start, span.end]);
    // A dropped interaction must not rescue itself from a trim by scheduling a camera move.
    const { ranges } = buildTimeline(manifest, cfg, cameraBusyWindows(keys));
    const auto = planAutoZoom({
      events,
      viewport: manifest.viewport,
      zoom: cfg.zoom,
      layout,
      ranges,
      manual,
    });
    keys.push(...auto.keys);
    zooms.push(...auto.zooms);
    keys.sort((a, b) => a.t - b.t);
    zooms.sort((a, b) => a.start - b.start);
  }
  const spring = cfg.zoom.spring;
  if (cfg.camera?.physics === "spring" || (cfg.camera?.physics !== "bezier" && spring)) {
    for (const key of keys) key.spring = spring && spring !== true ? spring : "smooth";
  }
  return { keys, zooms };
}

export interface CameraState extends CameraTarget {
  follow: boolean;
  framed: boolean;
}

interface Rig {
  cx: SpringState;
  cy: SpringState;
  logScale: SpringState;
}

function atRest(target: CameraTarget): Rig {
  return {
    cx: { position: target.cx, velocity: 0 },
    cy: { position: target.cy, velocity: 0 },
    logScale: { position: Math.log(target.scale), velocity: 0 },
  };
}

/** Store the exact carry at each key, so scrubbing and rendering in parallel agree. */
export function makeCameraEvaluator(keys: CameraKeyframe[], vw: number, vh: number) {
  const initial = atRest(FULL(vw, vh));
  const starts: Rig[] = [];
  function rigAt(i: number, t: number): Rig {
    if (i < 0) return initial;
    const k = keys[i],
      from = starts[i];
    const goal = atRest(k.target);
    if (k.duration <= 0) return goal;
    const elapsed = t - k.t;
    if (!k.spring) {
      const e = resolveEasing(k.easing)(clamp(elapsed / k.duration, 0, 1));
      const axis = (name: keyof Rig) => ({
        position: lerp(from[name].position, goal[name].position, e),
        velocity: 0,
      });
      return { cx: axis("cx"), cy: axis("cy"), logScale: axis("logScale") };
    }
    // Tune at the default 700ms move. Convert the velocity to and from local
    // seconds so a faster retarget doesn't multiply the incoming momentum.
    const rate = 700 / k.duration;
    const axis = (name: keyof Rig): SpringState => {
      const { position, velocity } = from[name];
      const next = springStep(
        { position, velocity: velocity / rate },
        goal[name].position,
        (elapsed * rate) / 1000,
        k.spring,
      );
      return { position: next.position, velocity: next.velocity * rate };
    };
    return { cx: axis("cx"), cy: axis("cy"), logScale: axis("logScale") };
  }
  for (let i = 0; i < keys.length; i++) starts.push(rigAt(i - 1, keys[i].t));
  return (t: number): CameraState => {
    const i = keys.length && t >= keys[0].t ? frameIndexAt(keys, t) : -1;
    const { cx, cy, logScale } = rigAt(i, t);
    return {
      cx: cx.position,
      cy: cy.position,
      // A spring can overshoot full view on the return. Keep the rig's momentum
      // but never expose the unpainted area outside the backdrop.
      scale: Math.exp(keys[i]?.spring ? Math.max(0, logScale.position) : logScale.position),
      follow: keys[i]?.follow ?? false,
      framed: keys[i]?.framed ?? false,
    };
  };
}

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

export interface CursorSample extends Point {
  variant?: MouseVariant;
  t: number;
}

export function extractCursor(events: RecordedEvent[]): {
  samples: CursorSample[];
  downs: { t: number; up: number; x: number; y: number }[];
} {
  const samples: CursorSample[] = [];
  const downs: { t: number; up: number; x: number; y: number }[] = [];
  for (const ev of events) {
    if (ev.type === "mouse" || ev.type === "mousedown" || ev.type === "mouseup") {
      const variant = cursorVariant("cursor" in ev ? ev.cursor : undefined);
      samples.push({ t: ev.t, x: ev.x, y: ev.y, ...(variant && { variant }) });
    }
    if (ev.type === "mousedown") downs.push({ t: ev.t, up: Infinity, x: ev.x, y: ev.y });
    if (ev.type === "mouseup") {
      const last = [...downs].reverse().find((d) => d.up === Infinity);
      if (last) last.up = ev.t;
    }
  }
  samples.sort((a, b) => a.t - b.t);
  return { samples, downs };
}

export function cursorAt(samples: CursorSample[], t: number): Point {
  if (!samples.length) return { x: 0, y: 0 };
  if (t <= samples[0].t) return samples[0];
  if (t >= samples[samples.length - 1].t) return samples[samples.length - 1];
  let lo = 0,
    hi = samples.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = samples[lo],
    b = samples[hi];
  const span = b.t - a.t;
  // A long gap between samples means the cursor was parked; hold rather than drift.
  if (span > 400) return t - a.t < span / 2 ? a : b;
  const k = span === 0 ? 0 : (t - a.t) / span;
  return { x: lerp(a.x, b.x, k), y: lerp(a.y, b.y, k) };
}

/** How long a touch indicator takes to appear before a tap lands, and to fade after it lifts, ms. */
const TOUCH_IN = 100,
  TOUCH_OUT = 320;

/**
 * Where a finger is at `t`, and how far its indicator has faded in, or null between taps. It
 * appears where the tap lands just before it lands, follows a drag while down, and fades where it
 * lifted, so the cursor's travel to the next tap never shows.
 */
export function touchAt(
  samples: CursorSample[],
  downs: { t: number; up: number; x: number; y: number }[],
  t: number,
): { x: number; y: number; alpha: number; pressed: boolean } | null {
  for (let i = downs.length - 1; i >= 0; i--) {
    const d = downs[i];
    if (t < d.t - TOUCH_IN || t > d.up + TOUCH_OUT) continue;
    if (t < d.t) return { x: d.x, y: d.y, alpha: 1 - (d.t - t) / TOUCH_IN, pressed: false };
    if (t <= d.up) return { ...cursorAt(samples, t), alpha: 1, pressed: true };
    const lift = cursorAt(samples, d.up);
    const p = (t - d.up) / TOUCH_OUT;
    // Eased out, so it lingers a moment before it goes.
    return { x: lift.x, y: lift.y, alpha: 1 - p * p, pressed: false };
  }
  return null;
}

export interface TouchSample extends Point {
  t: number;
  radius?: number;
  force?: number;
}

export interface TouchTrack {
  id: number;
  start: number;
  end: number;
  samples: TouchSample[];
}

export interface ActiveTouch {
  id: number;
  x: number;
  y: number;
  alpha: number;
  pressed: boolean;
  trail: Point[];
  ripple: number | null;
}

const TOUCH_TRAIL_MS = 160;
const TOUCH_RIPPLE_MS = 450;

/** Group `touch` contact-point events into per-finger tracks for simultaneous multi-touch rendering. */
export function extractTouches(events: RecordedEvent[]): TouchTrack[] {
  const open = new Map<number, TouchTrack>();
  const tracks: TouchTrack[] = [];
  const sorted = [...events].sort((a, b) => a.t - b.t);
  for (const ev of sorted) {
    if (ev.type !== "touch") continue;
    for (const pt of ev.points) {
      const sample: TouchSample = {
        t: ev.t,
        x: pt.x,
        y: pt.y,
        ...(pt.radius !== undefined ? { radius: pt.radius } : {}),
        ...(pt.force !== undefined ? { force: pt.force } : {}),
      };
      if (ev.phase === "start") {
        // Close any stale contact sharing the same id before opening a new track.
        const prev = open.get(pt.id);
        if (prev) {
          prev.end = ev.t;
          open.delete(pt.id);
        }
        const track: TouchTrack = { id: pt.id, start: ev.t, end: Infinity, samples: [sample] };
        open.set(pt.id, track);
        tracks.push(track);
      } else if (ev.phase === "move") {
        const track = open.get(pt.id);
        if (track) track.samples.push(sample);
      } else {
        const track = open.get(pt.id);
        if (track) {
          track.samples.push(sample);
          track.end = ev.t;
          open.delete(pt.id);
        }
      }
    }
  }
  return tracks;
}

const samplePointAt = (samples: TouchSample[], t: number): Point => {
  if (t <= samples[0].t) return { x: samples[0].x, y: samples[0].y };
  const last = samples[samples.length - 1];
  if (t >= last.t) return { x: last.x, y: last.y };
  let lo = 0;
  let hi = samples.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = samples[lo];
  const b = samples[hi];
  const span = b.t - a.t;
  const k = span === 0 ? 0 : (t - a.t) / span;
  return { x: lerp(a.x, b.x, k), y: lerp(a.y, b.y, k) };
};

/** Evaluate all visible finger contacts, velocity trails, and ring ripples at source time `t`. */
export function touchesAt(
  tracks: readonly TouchTrack[],
  t: number,
  withRipple = true,
): ActiveTouch[] {
  const out: ActiveTouch[] = [];
  for (const track of tracks) {
    if (!track.samples.length) continue;
    const tail = Math.max(track.end + TOUCH_OUT, withRipple ? track.start + TOUCH_RIPPLE_MS : 0);
    if (t < track.start - TOUCH_IN || t > tail) continue;
    const activeEnd = Math.min(t, track.end);
    const pt =
      t < track.start
        ? { x: track.samples[0].x, y: track.samples[0].y }
        : samplePointAt(track.samples, activeEnd);
    let alpha = 0;
    let pressed = false;
    if (t < track.start) {
      alpha = 1 - (track.start - t) / TOUCH_IN;
    } else if (t <= track.end) {
      alpha = 1;
      pressed = true;
    } else if (t <= track.end + TOUCH_OUT) {
      const p = (t - track.end) / TOUCH_OUT;
      alpha = 1 - p * p;
    }
    const trail: Point[] = [];
    if (t >= track.start) {
      const fromT = Math.max(track.start, activeEnd - TOUCH_TRAIL_MS);
      for (const s of track.samples) {
        if (s.t >= fromT && s.t < activeEnd) trail.push({ x: s.x, y: s.y });
      }
    }
    const ripple =
      withRipple && t >= track.start && t - track.start < TOUCH_RIPPLE_MS
        ? (t - track.start) / TOUCH_RIPPLE_MS
        : null;
    out.push({ id: track.id, x: pt.x, y: pt.y, alpha, pressed, trail, ripple });
  }
  return out;
}

/** Index of the last frame whose timestamp is <= t. */
export function frameIndexAt(frames: { t: number }[], t: number): number {
  if (!frames.length) return -1;
  let lo = 0,
    hi = frames.length - 1;
  if (t < frames[0].t) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (frames[mid].t <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** How long after its step a step sheet's tile is taken, so the page has repainted. */
const TILE_AFTER = 150;

/**
 * The frame a step sheet shows for the step that ended at `t`, and what it hides. A page that has
 * not repainted since may have sent that frame long before the step, before a redact() even, so
 * a redaction is on or off by when the tile is shown, as it is in the video.
 *
 * That moment stays inside the step's recording segment, as the video does. A step just before a
 * pause or stop is shown as the video leaves it: an unredact() off camera, a moment later, would
 * otherwise uncover the last frame, which still holds what was redacted.
 */
export function stepTile(
  manifest: Pick<RecordingManifest, "frames" | "events" | "duration">,
  hidden: RedactPlan,
  t: number,
): { frame: FrameIndexEntry; rects: RedactRect[] } {
  const segments = recordingSegments(manifest.events, manifest.duration);
  // The segment the step is in, or the last before it: an off-camera step shows what the video last did.
  const segment = segments.filter(([a]) => a <= t).at(-1) ?? segments[0];
  const shown = segment ? clamp(t + TILE_AFTER, segment[0], segment[1]) : t;
  const frame = manifest.frames[frameIndexAt(manifest.frames, shown)];
  return { frame, rects: hidden.at(frame.t, shown) };
}

// ---------------------------------------------------------------------------
// Key overlay
// ---------------------------------------------------------------------------

export type KeyToast =
  | { kind: "shortcut"; start: number; end: number; groups: string[][] }
  | { kind: "text"; start: number; end: number; chars: { t: number; ch: string }[] };

const macGlyphs: Record<string, string> = {
  Meta: "⌘",
  Control: "⌃",
  Alt: "⌥",
  Shift: "⇧",
  Enter: "↩",
  Escape: "esc",
  Backspace: "⌫",
  Tab: "⇥",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Space: "␣",
  Delete: "⌦",
  " ": "␣",
};
const winGlyphs: Record<string, string> = {
  Meta: "Win",
  Control: "Ctrl",
  Alt: "Alt",
  Shift: "Shift",
  Enter: "Enter",
  Escape: "Esc",
  Backspace: "⌫",
  Tab: "Tab",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Space: "Space",
  Delete: "Del",
  " ": "Space",
};

/** Turn a Playwright key string like "Control+Shift+K" into display labels. */
export function keyLabels(key: string, platform: "mac" | "windows"): string[] {
  const g = platform === "mac" ? macGlyphs : winGlyphs;
  const parts = key
    .split("+")
    .map((p) => (p === "ControlOrMeta" ? (platform === "mac" ? "Meta" : "Control") : p));
  return parts.map(
    (p) => g[p] ?? (p.length === 1 ? p.toUpperCase() : p.replace(/^Key/, "").replace(/^Digit/, "")),
  );
}

const isSpecial = (key: string) => key.includes("+") || key.length > 1;

/**
 * The key overlay's pills. `hidden` says when typing stays off it (see `typingHidden` in
 * redact.ts): a character typed then is left out, and so is a key pressed that types one, such
 * as "KeyS", as a take recorded before the session hid it logged it as pressed.
 */
export function planKeyToasts(
  events: RecordedEvent[],
  cfg: ScenarioConfig,
  hidden: (t: number) => boolean = () => false,
): KeyToast[] {
  const k = cfg.keys;
  if (k.mode === "off") return [];
  const toasts: KeyToast[] = [];
  let shortcut: Extract<KeyToast, { kind: "shortcut" }> | null = null;
  let text: Extract<KeyToast, { kind: "text" }> | null = null;
  // A new pill replaces whatever is on screen; end the previous one at that moment.
  const cutPrevious = (t: number) => {
    const last = toasts[toasts.length - 1];
    if (last && last.end > t) last.end = t;
  };
  for (const ev of events) {
    if (ev.type !== "key" || ev.key === "insertText") continue;
    const fromPress = ev.source !== "type";
    if ((!fromPress || typesCharacter(ev.key)) && hidden(ev.t)) continue;
    let show: boolean;
    if (ev.show !== undefined) show = ev.show;
    else if (k.mode === "manual") show = false;
    else if (k.mode === "all") show = true;
    else show = fromPress && isSpecial(ev.key);
    if (!show) continue;

    const special = isSpecial(ev.key);
    // Backspace typed as part of text edits the pill; Backspace from press() is shown as a key.
    if (special && !(ev.key === "Backspace" && !fromPress)) {
      // Shortcut / special key: append to an active shortcut pill or start one.
      text = null;
      const labels = keyLabels(ev.key, k.platform);
      if (shortcut && ev.t - shortcut.end + k.hold < k.gap && shortcut.groups.length < 4) {
        shortcut.groups.push(labels);
        shortcut.end = ev.t + k.hold;
      } else {
        cutPrevious(ev.t);
        shortcut = { kind: "shortcut", start: ev.t, end: ev.t + k.hold, groups: [labels] };
        toasts.push(shortcut);
      }
      continue;
    }
    // Typed character (or backspace) joins the current text pill.
    shortcut = null;
    if (!text || ev.t - text.end + k.hold > k.gap) {
      cutPrevious(ev.t);
      text = { kind: "text", start: ev.t, end: ev.t + k.hold, chars: [] };
      toasts.push(text);
    }
    text.chars.push({ t: ev.t, ch: ev.key });
    text.end = ev.t + k.hold;
  }
  return toasts;
}

export interface KeyHud {
  kind: "shortcut" | "text";
  alpha: number;
  /** For shortcuts: groups of key labels. For text: a single label. */
  groups: string[][];
}

const FADE_IN = 120,
  FADE_OUT = 260;

export function keyHudAt(toasts: KeyToast[], t: number): KeyHud | null {
  for (let i = toasts.length - 1; i >= 0; i--) {
    const toast = toasts[i];
    if (t < toast.start || t > toast.end + FADE_OUT) continue;
    const alpha =
      t < toast.start + FADE_IN
        ? (t - toast.start) / FADE_IN
        : t > toast.end
          ? 1 - (t - toast.end) / FADE_OUT
          : 1;
    if (toast.kind === "shortcut") return { kind: "shortcut", alpha, groups: toast.groups };
    let s = "";
    for (const c of toast.chars) {
      if (c.t > t) break;
      if (c.ch === "Backspace") s = s.slice(0, -1);
      else s += c.ch;
    }
    if (!s) return null;
    return { kind: "text", alpha, groups: [[s]] };
  }
  return null;
}

/** How long a caption stays up when the scenario does not say: locale-aware character/script budget. */
export function readingTime(text: string, locale?: string): number {
  return localeReadingTime(text, locale);
}

/** Time words by their share of the cue. A longer word gets a longer beat. */
export function kineticWord(text: string, progress: number) {
  const words = text.match(/\S+/gu) ?? [];
  if (!words.length) return;
  const beats = words.map((word) => Math.sqrt(Array.from(word).length));
  let at = clamp(progress, 0, 1) * beats.reduce((a, b) => a + b, 0);
  for (const [index, duration] of beats.entries()) {
    if (at < duration || index === beats.length - 1) {
      const t = clamp(at / duration, 0, 1);
      // Land back at the measured width before moving on to the next word.
      return { index, scale: 1 + 0.12 * Math.sin(Math.PI * t) ** 2 };
    }
    at -= duration;
  }
}

export function cardEntrance(
  entrance: ScenarioConfig["cards"]["entrance"],
  elapsedMs: number,
  durationMs: number,
  height: number,
) {
  if (!entrance) return;
  const span = Math.min(680, Math.max(1, durationMs * 0.65));
  const line = (delay: number) => {
    const t = clamp((elapsedMs / span - delay) / 0.76, 0, 1);
    const alpha = resolveEasing("easeOut")(Math.min(1, t * 1.6));
    const travel =
      entrance === "spring"
        ? springStep({ position: 0, velocity: 0 }, 1, t * 0.6, "snappy").position
        : resolveEasing("easeOut")(t);
    return { alpha, offset: entrance === "fade" || t === 1 ? 0 : height * 0.052 * (1 - travel) };
  };
  return { title: line(0), subtitle: line(0.24) };
}

type MouseVariant = NonNullable<ScenarioConfig["cursor"]["variant"]>;

/** DOM cursor values from a capture can be overridden by the look. */
export function cursorVariant(hint: unknown): MouseVariant | undefined {
  switch (hint) {
    case "pointer":
    case "grab":
    case "grabbing":
    case "ibeam":
    case "arrow":
      return hint;
    case "text":
    case "vertical-text":
      return "ibeam";
    case "default":
      return "arrow";
  }
}

/** Keep the hotspot fixed through a press. Allow short taps to finish compressing before release. */
export function cursorPose(
  samples: CursorSample[],
  downs: { t: number; up: number }[],
  t: number,
  cursor: ScenarioConfig["cursor"],
  cut: boolean,
) {
  const variant = cursor.variant ?? samples[frameIndexAt(samples, t)]?.variant;
  if (!variant) return;
  const dx = cursorAt(samples, t).x - cursorAt(samples, t - 50).x;
  const angle = cut ? 0 : 0.2 * Math.tanh(dx / 65);
  const down = downs[frameIndexAt(downs, t)];
  let press = 0;
  if (cursor.clickScale && down && t >= down.t && t < down.up + 500) {
    const hold = Math.max(65, down.up - down.t);
    const elapsed = t - down.t;
    const compressed = springStep({ position: 0, velocity: 0 }, 1, Math.min(hold, elapsed) / 1000, {
      stiffness: 1800,
      damping: 58,
    });
    press = springStep(compressed, 0, (elapsed - hold) / 1000, {
      stiffness: 780,
      damping: 30,
    }).position;
  }
  return { variant, angle, press };
}
