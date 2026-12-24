/**
 * What every render-time edit is measured against: the take as it plays without edits. Edits
 * are numbered and timed on it, so an edit means the same zoom, caption, spotlight or callout and the
 * same moment however many others are made with it. Also where an edit's start, end and named
 * element are worked out, the same way for every kind.
 */
import type {
  Edit,
  EditSeconds,
  NamedElement,
  PageBox,
  RecordingManifest,
  ScenarioConfig,
} from "../types.js";
import { clamp } from "../motion.js";
import {
  closestNames,
  describeElement,
  drawnBox,
  findIn,
  snapshotAt,
  type LayoutElement,
  type LayoutLog,
} from "../layout-log.js";
import {
  buildTimeline,
  cameraBusyWindows,
  outToSource,
  planZooms,
  sourceToOut,
  type KeptRange,
  type LoadingSpeedUp,
  type ZoomSpan,
} from "./plan.js";

/** An edit that can't be made. Its message names the edit and says what to do. */
export class EditError extends Error {}

/** How long the intro card plays before the take, in ms. */
export const introLength = (cfg: ScenarioConfig) =>
  cfg.cards.intro ? (cfg.cards.intro.duration ?? 2400) : 0;

export const round = (n: number, places = 2) => Math.round(n * 10 ** places) / 10 ** places;

/** `4.2` or `"4.2s"` as a number of seconds. */
export const seconds = (v: EditSeconds): number => (typeof v === "number" ? v : parseFloat(v));

/**
 * A step of the take, timed in seconds into the video: where to put an edit the take lacks. The
 * steps are numbered from 1, as an edit's `step` names them. A time-lapse, a trimmed wait or a
 * sped-up loading span is listed too, unnumbered, with the moment it ends.
 */
export interface StepInfo {
  step?: number;
  at: number;
  name: string;
  until?: number;
}

export interface Reference {
  zooms: ZoomSpan[];
  ranges: KeptRange[];
  loading: LoadingSpeedUp[];
  intro: number;
  body: number;
}

export function reference(
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  layout: LayoutLog | null = null,
): Reference {
  const { keys, zooms } = planZooms(manifest, cfg, layout);
  const { ranges, outDuration, loading } = buildTimeline(manifest, cfg, cameraBusyWindows(keys));
  return { zooms, ranges, loading, intro: introLength(cfg), body: outDuration };
}

/** Seconds into the video at which a source moment plays. Before the recording is its start; after it, its end. */
export function videoTime(ref: Reference, tSrc: number): number {
  const out = sourceToOut(ref.ranges, tSrc);
  const body = out ?? (ref.ranges.length && tSrc < ref.ranges[0].srcStart ? 0 : ref.body);
  return round((ref.intro + body) / 1000);
}

/** The step's text as the timeline lists it, and the name a mark is found by. */
const stepName = (name: string, detail?: string) => (detail ? `${name} ${detail}` : name);

/** Steps the render lists as zooms, captions, spotlights and callouts, rather than in the timeline. */
const LISTED_ELSEWHERE = new Set([
  "zoom",
  "zoomOut",
  "caption",
  "spotlight",
  "spotlightOff",
  "callout",
  "calloutOff",
]);

/**
 * The take's steps on camera, numbered, and its time-lapses, trimmed waits and sped-up loading
 * spans, leaving out the zoom, caption, spotlight and callout steps, which have lists of their own. `t` is
 * each one's source time.
 */
export function takeSteps(
  manifest: RecordingManifest,
  ref: Reference,
): (StepInfo & { t: number; mark?: string })[] {
  const steps: (StepInfo & { t: number; mark?: string })[] = [];
  for (const e of manifest.events) {
    if (sourceToOut(ref.ranges, e.t) === null) continue;
    if (e.type === "step" && !LISTED_ELSEWHERE.has(e.name)) {
      steps.push({
        t: e.t,
        at: videoTime(ref, e.t),
        name: stepName(e.name, e.detail),
        ...(e.name === "mark" && e.detail ? { mark: e.detail } : {}),
      });
    }
    // Inside a time-lapse, a second of this clock is many of the take's, and an added zoom's moves play in real time.
    const edit = e.type === "idle" ? e.edit : undefined;
    if (e.type === "idle" && (typeof edit === "number" ? edit > 1 : edit === "trim")) {
      steps.push({
        t: e.t,
        at: videoTime(ref, e.t),
        name: typeof edit === "number" ? `time-lapse x${edit}` : "trimmed wait",
        until: videoTime(ref, e.end),
      });
    }
  }
  // A sped-up loading span runs that clock faster too.
  for (const s of ref.loading)
    steps.push({
      t: s.t,
      at: videoTime(ref, s.t),
      name: `loading x${s.speed} (${s.what})`,
      until: videoTime(ref, s.end),
    });
  steps.sort((a, b) => a.t - b.t);
  let n = 0;
  for (const s of steps) if (s.until === undefined) s.step = ++n;
  return steps;
}

/** A zoom, spotlight or callout's target as an edit gives it: a box, or an element of the layout log. */
export type EditTarget = PageBox | NamedElement;
export const isNamed = (t: EditTarget): t is NamedElement => "role" in t;

/** Where an edit's element was: its box as drawn, and how it is written. */
export interface FoundElement {
  box: PageBox;
  element: LayoutElement;
  /** `group "Live deployment"`, to list with the edit. */
  label: string;
}

/** The pieces every kind of edit is worked out with, for one take and one look. */
export class EditContext {
  readonly ref: Reference;
  readonly steps: ReturnType<typeof takeSteps>;
  readonly vw: number;
  readonly vh: number;
  /** When the video's body ends, in seconds. */
  readonly end: number;

  constructor(
    readonly manifest: RecordingManifest,
    readonly cfg: ScenarioConfig,
    readonly layout: LayoutLog | null,
  ) {
    this.ref = reference(manifest, cfg, layout);
    this.steps = takeSteps(manifest, this.ref);
    this.vw = manifest.viewport.width;
    this.vh = manifest.viewport.height;
    this.end = round((this.ref.intro + this.ref.body) / 1000);
  }

  videoTime(tSrc: number) {
    return videoTime(this.ref, tSrc);
  }

  /** A source moment as an error message says it: `4.2 s`. */
  secs(tSrc: number) {
    return `${this.videoTime(tSrc).toFixed(1)} s`;
  }

  /** The source moment that plays at `at` seconds into the video. */
  toSource(at: number, label: string): number {
    if (!this.ref.ranges.length) throw new EditError(`${label} needs recorded footage.`);
    if (!Number.isFinite(at) || at < 0) throw new EditError(`${label} needs a non-negative time.`);
    if (at > this.end)
      throw new EditError(
        `${label} is at ${at} s, past the end of the take at ${this.end.toFixed(1)} s.`,
      );
    return outToSource(this.ref.ranges, clamp(at * 1000 - this.ref.intro, 0, this.ref.body));
  }

  /** The step an edit's `step` names: its number in the timeline, a mark's name, or words of the step. */
  step(which: number | string, label: string) {
    const numbered = this.steps.filter((s) => s.step !== undefined);
    const list = () =>
      numbered
        .slice(0, 12)
        .map((s) => `${s.step}. ${s.name}`)
        .join("; ");
    if (typeof which === "number") {
      const found = numbered.find((s) => s.step === which);
      if (!found)
        throw new EditError(
          `${label} starts at step ${which}, but the take has ${numbered.length} step${numbered.length === 1 ? "" : "s"} on camera, numbered in the render's timeline: ${list()}.`,
        );
      return found;
    }
    const want = which.trim().toLowerCase();
    const marks = numbered.filter((s) => s.mark?.toLowerCase() === want);
    const exact = numbered.filter((s) => s.name.toLowerCase() === want);
    const words = numbered.filter((s) => s.name.toLowerCase().includes(want));
    const matches = marks.length ? marks : exact.length ? exact : words;
    if (matches.length === 1) return matches[0];
    if (!matches.length)
      throw new EditError(
        `${label} starts at step ${JSON.stringify(which)}, which no step on camera matches. Give its number from the render's timeline: ${list()}.`,
      );
    throw new EditError(
      `${label} starts at step ${JSON.stringify(which)}, which ${matches.length} steps match: ${matches
        .slice(0, 6)
        .map((s) => `${s.step}. ${s.name}`)
        .join("; ")}. Give its number instead.`,
    );
  }

  /** The source moment an edit starts at, from its `at` or its `step`, or undefined when it gives neither. */
  start(e: Edit, label: string): number | undefined {
    if (e.at !== undefined && e.step !== undefined)
      throw new EditError(`${label} gives both at and step. Give one.`);
    if (e.step !== undefined) return this.step(e.step, label).t;
    return e.at !== undefined ? this.toSource(seconds(e.at), label) : undefined;
  }

  /**
   * The source moment an edit ends at, from its `until`, or its `hold` counted from `start` in
   * video time, or undefined when it gives neither.
   */
  stop(e: Edit, start: number, label: string): number | undefined {
    if (e.until !== undefined && e.hold !== undefined)
      throw new EditError(`${label} gives both until and hold. Give one.`);
    // A step can be between the hundredths shown in the list. Keep the exact
    // boundary for timing edits so neighbouring source spans meet cleanly.
    const at =
      e.cut || e.speed !== undefined
        ? (this.ref.intro + (sourceToOut(this.ref.ranges, start) ?? 0)) / 1000
        : this.videoTime(start);
    const until =
      e.until !== undefined ? seconds(e.until) : e.hold !== undefined ? at + e.hold : undefined;
    if (until === undefined) return undefined;
    if (until <= at)
      throw new EditError(
        `${label} ends at ${round(until)} s, before it starts at ${this.secs(start)}.`,
      );
    return this.toSource(round(until, 3), label);
  }

  /** A box an edit gives, checked to be on the page. */
  onPage(box: PageBox, label: string): PageBox {
    const { vw, vh } = this;
    if (box.x >= vw || box.y >= vh || box.x + box.width <= 0 || box.y + box.height <= 0) {
      throw new EditError(
        `${label}'s box is off the ${vw}x${vh} page. Boxes are in viewport CSS pixels, as screenplay frame draws them.`,
      );
    }
    return box;
  }

  /**
   * The element an edit names, as the layout log has it at `tSrc`: what of it was drawn, which is
   * what a zoom or spotlight recorded onto it frames. Fails, listing the names on screen then that
   * are closest, when the log lacks it, and says so when the take has no layout log.
   */
  element(target: NamedElement, tSrc: number, label: string): FoundElement {
    const named = describeElement(target);
    if (!this.layout) {
      throw new EditError(
        `${label} names ${named}, which needs the take's layout log (layout.jsonl), and this take has none: it was recorded before screenplay wrote one. Record it again with this version, or give a box read from \`screenplay frame <take> --at <seconds>\`.`,
      );
    }
    const snapshot = snapshotAt(this.layout, tSrc);
    const found = snapshot && findIn(snapshot, target);
    if (found)
      return {
        box: drawnBox(found),
        element: found,
        label: describeElement({ ...found, nth: target.nth }),
      };
    const when = this.secs(tSrc);
    if (!snapshot)
      throw new EditError(`${label} names ${named}, but the take's layout log is empty.`);
    // The element may be on screen a moment earlier or later: say when.
    const seen = this.layout.snapshots.filter((s) => findIn(s, target)).map((s) => s.t);
    const nearest = seen.sort((a, b) => Math.abs(a - tSrc) - Math.abs(b - tSrc))[0];
    const elsewhere = nearest !== undefined ? ` It is on screen at ${this.secs(nearest)}.` : "";
    const several =
      snapshot.elements.filter(
        (e) =>
          e.role === target.role && e.name.toLowerCase().includes(target.name.trim().toLowerCase()),
      ).length > 1;
    const what =
      several && target.nth === undefined
        ? `${named} matches several elements on screen at ${when}; add nth to pick one`
        : `there is no ${named} on screen at ${when}`;
    throw new EditError(
      `${label} names ${named}, but ${what}.${elsewhere} Closest there: ${closestNames(snapshot, target).join(", ")}.`,
    );
  }

  /** What an edit's target frames at `tSrc`: its box, or its element's drawn box. */
  target(t: EditTarget, tSrc: number, label: string): { box: PageBox; found?: FoundElement } {
    if (!isNamed(t)) return { box: this.onPage(t, label) };
    const found = this.element(t, tSrc, label);
    return { box: found.box, found };
  }
}

/** How soon before another of its kind ends an edit may start and still start as that one ends. */
const HANDOVER = 150;

/**
 * A start a moment before another of the same kind ends, as when a step's `zoomOut()` is logged
 * just after the step, moved to that end, so the camera or the light moves straight on. `ends`
 * are the ends of the ones no edit moves.
 */
export function handOver(start: number, ends: { start: number; end: number }[]): number {
  const ending = ends.filter((s) => s.start < start && s.end > start && s.end - start <= HANDOVER);
  return ending.length ? Math.max(...ending.map((s) => s.end)) : start;
}

/** A span an edit fixes in place, which another of its kind must not overlap. */
export interface FixedSpan {
  label: string;
  start: number;
  end: number;
  /** Set by an edit, rather than left as the take had it. */
  fixed: boolean;
}

/**
 * Two of a kind at once would end each other early. `what` is the kind, for the message. The
 * edit is named first, and what it overlaps second.
 */
export function checkOverlaps(ctx: EditContext, spans: FixedSpan[]) {
  for (const [i, a] of spans.entries()) {
    for (const b of spans.slice(i + 1)) {
      if (!(a.fixed || b.fixed) || a.start >= b.end || b.start >= a.end) continue;
      const [edit, other] = a.label.startsWith("edits[") || !b.fixed ? [a, b] : [b, a];
      throw new EditError(
        `${edit.label} (${ctx.secs(edit.start)} to ${ctx.secs(edit.end)}) overlaps ${other.label} (${ctx.secs(other.start)} to ${ctx.secs(other.end)}). Remove or move ${other.label} in the same render, or pick other times.`,
      );
    }
  }
}
