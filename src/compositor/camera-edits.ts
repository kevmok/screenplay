/**
 * Camera edits: a take's zooms changed at render time. A zoom's target was measured while the
 * take was recorded, but the frames hold the whole page, so a zoom can go anywhere on it later.
 *
 * Edits are turned into the events a recording logs (zoom, zoomOut, autoZoomOff, autoZoomOn), so
 * the camera, the cuts that keep camera moves whole, and a fill crop treat an edited zoom exactly
 * as a recorded one.
 */
import type { CameraEdit, CameraTarget, PageBox, RecordedEvent, RecordingManifest, ScenarioConfig } from "../types.js";
import { clamp, fitScale } from "../motion.js";
import { buildTimeline, cameraBusyWindows, outToSource, planZooms, sourceToOut, type KeptRange, type ZoomSpan } from "./plan.js";

/**
 * One zoom as a render lists it, timed in seconds into the video without camera edits. The
 * take's own zooms are numbered from 1; one a camera edit added has no number.
 */
export interface ZoomInfo {
  zoom?: number;
  /** `manual` came from `s.zoom()` or a camera edit; `auto` from a click or typing with `zoom.auto` on. */
  kind: "manual" | "auto";
  /** The camera edit that changed, removed or added it. */
  edit?: string;
  /** Taken out by `edit`; the times and box are what it was. */
  removed?: true;
  /** When the camera starts moving in. */
  at: number;
  /** When it starts moving back out, or another zoom takes over. */
  until: number;
  /** The part of the page it shows, in viewport CSS pixels. */
  box: PageBox;
  scale: number;
}

/** How long the intro card plays before the take, in ms. */
export const introLength = (cfg: ScenarioConfig) => (cfg.cards.intro ? cfg.cards.intro.duration ?? 2400 : 0);

const round = (n: number, places = 2) => Math.round(n * 10 ** places) / 10 ** places;

/** The part of the page a camera target shows: the viewport over its scale, kept on the page. */
export function boxOf(t: CameraTarget, vw: number, vh: number): PageBox {
  const width = vw / t.scale, height = vh / t.scale;
  return {
    x: round(clamp(t.cx - width / 2, 0, vw - width), 0),
    y: round(clamp(t.cy - height / 2, 0, vh - height), 0),
    width: round(width, 0),
    height: round(height, 0),
  };
}

/** The camera target that frames `box`, with `zoom.margin` around it, or at `scale` on its centre. */
export function targetOf(box: PageBox, scale: number | undefined, vw: number, vh: number, cfg: ScenarioConfig): CameraTarget {
  const fit = scale ?? fitScale(box, { width: vw, height: vh }, cfg.zoom.margin);
  return { cx: box.x + box.width / 2, cy: box.y + box.height / 2, scale: clamp(fit, 1, cfg.zoom.maxScale) };
}

/**
 * The take as it plays without camera edits: its zooms and its timeline. Edits are numbered and
 * timed against this, so an edit means the same zoom and the same moment however many others
 * are made with it.
 */
interface Reference {
  zooms: ZoomSpan[];
  ranges: KeptRange[];
  intro: number;
  body: number;
}

function reference(manifest: RecordingManifest, cfg: ScenarioConfig): Reference {
  const { keys, zooms } = planZooms(manifest, cfg);
  const { ranges, outDuration } = buildTimeline(manifest, cfg, cameraBusyWindows(keys));
  return { zooms, ranges, intro: introLength(cfg), body: outDuration };
}

/** Seconds into the video at which a source moment plays. */
function videoTime(ref: Reference, tSrc: number): number {
  const out = sourceToOut(ref.ranges, tSrc);
  const body = out ?? (ref.ranges.length && tSrc < ref.ranges[0].srcStart ? 0 : ref.body);
  return round((ref.intro + body) / 1000);
}

/**
 * The take's zooms, numbered as edits name them, with `cfg.camera`'s edits made: a changed zoom
 * shows its new times, box and scale, a removed one says so, and an added one comes last. The
 * edits must be ones `applyCameraEdits` can make.
 */
export function listZooms(manifest: RecordingManifest, cfg: ScenarioConfig): ZoomInfo[] {
  const ref = reference(manifest, cfg);
  const { width: vw, height: vh } = manifest.viewport;
  const view = (target: CameraTarget) => ({ box: boxOf(target, vw, vh), scale: round(target.scale) });
  const zooms: ZoomInfo[] = ref.zooms.map((z, i) => ({ zoom: i + 1, kind: z.kind, at: videoTime(ref, z.start), until: videoTime(ref, z.end), ...view(z.target) }));
  const added: ZoomInfo[] = [];
  for (const [i, e] of (cfg.camera ?? []).entries()) {
    const edit = `camera[${i}]`;
    const target = (from?: CameraTarget) =>
      e.box ? targetOf(e.box, e.scale, vw, vh, cfg) : e.scale !== undefined && from ? { ...from, scale: clamp(e.scale, 1, cfg.zoom.maxScale) } : from!;
    if (e.zoom === undefined) {
      if (e.at !== undefined && e.until !== undefined && e.box) added.push({ kind: "manual", edit, at: e.at, until: e.until, ...view(target()) });
      continue;
    }
    const z = zooms[e.zoom - 1];
    if (!z) continue;
    if (e.remove) {
      Object.assign(z, { edit, removed: true });
      continue;
    }
    // Changed, an automatic zoom holds still like a manual one.
    Object.assign(z, { kind: "manual", edit, at: e.at ?? z.at, until: e.until ?? z.until, ...view(target(ref.zooms[e.zoom - 1].target)) });
  }
  return [...zooms, ...added];
}

/**
 * A step of the take, timed in seconds into the video: where to put a zoom the take lacks. A
 * time-lapse or a trimmed wait is one too, with the moment it ends.
 */
export interface StepInfo {
  at: number;
  step: string;
  until?: number;
}

/**
 * The take's steps, timed like its zooms, leaving out the setup before the recording starts and
 * the zoom steps, which `listZooms` already lists.
 */
export function listSteps(manifest: RecordingManifest, cfg: ScenarioConfig): StepInfo[] {
  const ref = reference(manifest, cfg);
  const steps: (StepInfo & { t: number })[] = [];
  for (const e of manifest.events) {
    if (sourceToOut(ref.ranges, e.t) === null) continue;
    if (e.type === "step" && e.name !== "zoom" && e.name !== "zoomOut") steps.push({ t: e.t, at: videoTime(ref, e.t), step: e.detail ? `${e.name} ${e.detail}` : e.name });
    // Inside a time-lapse, a second of this clock is many of the take's, and an added zoom's moves play in real time.
    const edit = e.type === "idle" ? e.edit : undefined;
    if (e.type === "idle" && (typeof edit === "number" ? edit > 1 : edit === "trim")) {
      steps.push({ t: e.t, at: videoTime(ref, e.t), step: typeof edit === "number" ? `time-lapse x${edit}` : "trimmed wait", until: videoTime(ref, e.end) });
    }
  }
  return steps.sort((a, b) => a.t - b.t).map(({ t: _t, ...step }) => step);
}

/** Source time, in ms, that plays at `seconds` into the video without camera edits. */
export function sourceAt(manifest: RecordingManifest, cfg: ScenarioConfig, seconds: number): number {
  const ref = reference(manifest, cfg);
  return outToSource(ref.ranges, clamp(seconds * 1000 - ref.intro, 0, ref.body));
}

/** How long the video is without camera edits, in seconds. */
export function videoLength(manifest: RecordingManifest, cfg: ScenarioConfig): number {
  const ref = reference(manifest, cfg);
  return round((ref.intro + ref.body + (cfg.cards.outro ? cfg.cards.outro.duration ?? 2400 : 0)) / 1000);
}

class EditError extends Error {}

/**
 * The manifest with `cfg.camera`'s edits made to its events, or why an edit can't be made.
 * Without edits it is the manifest itself.
 */
export function applyCameraEdits(manifest: RecordingManifest, cfg: ScenarioConfig): { manifest: RecordingManifest } | { error: string } {
  const edits = cfg.camera ?? [];
  if (!edits.length) return { manifest };
  try {
    return { manifest: { ...manifest, events: editedEvents(manifest, cfg, edits) } };
  } catch (e) {
    if (e instanceof EditError) return { error: e.message };
    throw e;
  }
}

function editedEvents(manifest: RecordingManifest, cfg: ScenarioConfig, edits: CameraEdit[]): RecordedEvent[] {
  const ref = reference(manifest, cfg);
  const { width: vw, height: vh } = manifest.viewport;
  const z = cfg.zoom;
  const end = round((ref.intro + ref.body) / 1000);
  const secs = (tSrc: number) => `${videoTime(ref, tSrc).toFixed(1)} s`;
  const toSource = (seconds: number, label: string) => {
    if (seconds > end) throw new EditError(`${label} is at ${seconds} s, past the end of the take at ${end.toFixed(1)} s.`);
    return outToSource(ref.ranges, clamp(seconds * 1000 - ref.intro, 0, ref.body));
  };
  const onPage = (box: PageBox, label: string) => {
    if (box.x >= vw || box.y >= vh || box.x + box.width <= 0 || box.y + box.height <= 0) {
      throw new EditError(`${label}'s box is off the ${vw}x${vh} page. Boxes are in viewport CSS pixels, as screenplay frame draws them.`);
    }
    return box;
  };

  const zoomIn = (t: number, target: CameraTarget): RecordedEvent => ({ type: "zoom", t, target, duration: z.duration, easing: z.easing, follow: false, source: "manual" });
  const zoomOut = (t: number): RecordedEvent => ({ type: "zoomOut", t, duration: z.duration, easing: z.easing, source: "manual" });
  const drop = new Set<RecordedEvent>();
  const replace = new Map<RecordedEvent, RecordedEvent>();
  const add: RecordedEvent[] = [];
  // An automatic zoom is left out by turning automatic zooming off just before its first
  // interaction and back on just after its last, as `s.autoZoom(false)` would have.
  const withoutAuto = (span: ZoomSpan) => add.push({ type: "autoZoomOff", t: span.first! - 0.5 }, { type: "autoZoomOn", t: span.last! + 0.5 });

  /** Zooms with a set start and end once the edits are made, which must not overlap. */
  const spans: { label: string; start: number; end: number; fixed: boolean }[] = [];
  const edited = new Map<number, string>();

  for (const [i, e] of edits.entries()) {
    const label = `camera[${i}]`;
    if (e.until !== undefined && e.at !== undefined && e.until <= e.at) throw new EditError(`${label} ends at ${e.until} s, before it starts at ${e.at} s.`);
    if (e.zoom === undefined) {
      if (e.remove) throw new EditError(`${label} removes a zoom but doesn't say which: add "zoom": n, from the render's zooms list.`);
      if (e.at === undefined || e.until === undefined || !e.box) throw new EditError(`${label} adds a zoom, which needs at, until and box.`);
      const start = toSource(e.at, label);
      const stop = toSource(e.until, label);
      add.push(zoomIn(start, targetOf(onPage(e.box, label), e.scale, vw, vh, cfg)), zoomOut(stop));
      spans.push({ label, start, end: stop, fixed: true });
      continue;
    }

    const n = e.zoom;
    const span = ref.zooms[n - 1];
    if (!span) {
      const have = ref.zooms.length ? `${ref.zooms.length} zoom${ref.zooms.length > 1 ? "s" : ""}, numbered in the render's zooms list` : "no zooms";
      throw new EditError(`${label} names zoom ${n}, but the take has ${have}.`);
    }
    const earlier = edited.get(n);
    if (earlier) throw new EditError(`${earlier} and ${label} both change zoom ${n}. Make it one edit.`);
    edited.set(n, label);

    if (e.remove) {
      if (e.at !== undefined || e.until !== undefined || e.box || e.scale !== undefined) throw new EditError(`${label} removes zoom ${n}, so it takes nothing else.`);
      if (span.kind === "manual") {
        drop.add(span.event!);
        // Its zoomOut goes too, or it would end whatever zoom is on at that moment, such as one
        // an edit adds. When this zoom took over from the one before, that one now lasts until
        // the zoomOut instead, as if this zoom had never been recorded.
        const before = ref.zooms[n - 2];
        const handedOver = before?.kind === "manual" && !before.endEvent && before.end === span.start;
        if (span.endEvent && !handedOver) drop.add(span.endEvent);
      } else withoutAuto(span);
      continue;
    }
    if (e.at === undefined && e.until === undefined && !e.box && e.scale === undefined) {
      throw new EditError(`${label} names zoom ${n} but changes nothing: give at, until, box or scale, or remove: true.`);
    }
    const start = e.at !== undefined ? toSource(e.at, label) : span.start;
    const stop = e.until !== undefined ? toSource(e.until, label) : span.end;
    if (stop <= start) throw new EditError(`${label} moves zoom ${n} to start at ${secs(start)}, after it ends at ${secs(stop)}. Give until as well.`);
    const target = e.box ? targetOf(onPage(e.box, label), e.scale, vw, vh, cfg) : e.scale !== undefined ? { ...span.target, scale: clamp(e.scale, 1, z.maxScale) } : span.target;

    if (span.kind === "manual") {
      // Without a zoomOut, the zoom lasted until the next one took over, or to the end.
      const takenOver = !span.endEvent && span.end < manifest.duration;
      if (takenOver && stop > span.end) {
        throw new EditError(`${label} keeps zoom ${n} until ${secs(stop)}, but zoom ${n + 1} takes over at ${secs(span.end)}. Change zoom ${n + 1} in the same render, or end zoom ${n} before then.`);
      }
      replace.set(span.event!, { ...span.event!, t: start, target });
      if (e.until !== undefined) {
        if (span.endEvent) replace.set(span.endEvent, { ...span.endEvent, t: stop });
        else add.push(zoomOut(stop));
      }
      spans.push({ label: `zoom ${n}`, start, end: stop, fixed: true });
    } else {
      // Changed, an automatic zoom becomes a manual one: it holds still on what it frames.
      withoutAuto(span);
      add.push(zoomIn(start, target), zoomOut(stop));
      spans.push({ label: `zoom ${n}`, start, end: stop, fixed: true });
    }
  }

  // Manual zooms no edit touched still hold the camera where and when they did.
  ref.zooms.forEach((span, i) => {
    if (span.kind === "manual" && !edited.has(i + 1)) spans.push({ label: `zoom ${i + 1}`, start: span.start, end: span.end, fixed: false });
  });
  // Two zooms at once would end each other early. An automatic zoom gives way to a manual one, as it always has.
  for (const [i, a] of spans.entries()) {
    for (const b of spans.slice(i + 1)) {
      if (!(a.fixed || b.fixed) || a.start >= b.end || b.start >= a.end) continue;
      const [edit, other] = a.label.startsWith("camera") || !b.fixed ? [a, b] : [b, a];
      throw new EditError(
        `${edit.label} (${secs(edit.start)} to ${secs(edit.end)}) overlaps ${other.label} (${secs(other.start)} to ${secs(other.end)}). Remove or move ${other.label} in the same render, or pick other times.`,
      );
    }
  }

  return [...manifest.events.filter((ev) => !drop.has(ev)).map((ev) => replace.get(ev) ?? ev), ...add];
}
