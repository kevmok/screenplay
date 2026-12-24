/**
 * A look's `edits`: a take's zooms, captions, spotlights and callouts changed at render time. A zoom's target
 * was measured while the take was recorded, but the frames hold the whole page, so a zoom can go
 * anywhere on it later; the layout log says where each named element was, so it can go onto an
 * element by name.
 *
 * Edits are turned into the events a recording logs (zoom, zoomOut, autoZoomOff, autoZoomOn,
 * caption, spotlight, callout, track, calloutOff), so the camera, the cuts that keep camera
 * moves whole, and a fill crop treat an edited zoom exactly as a recorded one. This file makes
 * zoom and timing edits. The captions, spotlights and callouts are made in overlay-edits.ts.
 */
import type {
  Edit,
  CameraTarget,
  PageBox,
  RecordedEvent,
  RecordingManifest,
  ScenarioConfig,
} from "../types.js";
import type { LayoutLog } from "../layout-log.js";
import { clamp, fitScale } from "../motion.js";
import {
  buildTimeline,
  cameraBusyWindows,
  planZooms,
  planSizeError,
  retime,
  sourceToOut,
  outToSource,
  readingTime,
  type TemporalSpan,
  type ZoomSpan,
} from "./plan.js";
import {
  checkOverlaps,
  EditContext,
  EditError,
  handOver,
  isNamed,
  round,
  type EditTarget,
  type FixedSpan,
  type StepInfo,
} from "./edit-context.js";
import {
  calloutEdits,
  captionEdits,
  spotlightEdits,
  type CalloutInfo,
  type CaptionInfo,
  type SpotlightInfo,
} from "./overlay-edits.js";

export { introLength, type StepInfo } from "./edit-context.js";
export type { CalloutInfo, CaptionInfo, SpotlightInfo } from "./overlay-edits.js";

/**
 * One zoom as a render lists it, timed in seconds into the video without edits. The
 * take's own zooms are numbered from 1; one an edit added has no number.
 */
export interface ZoomInfo {
  zoom?: number;
  /** `manual` came from `s.zoom()` or an edit; `auto` from a click or typing with `zoom.auto` on. */
  kind: "manual" | "auto";
  /** The edit that changed, removed or added it. */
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
  /** The element an edit put it on, as the layout log names it. */
  element?: string;
}

/** The part of the page a camera target shows: the viewport over its scale, kept on the page. */
export function boxOf(t: CameraTarget, vw: number, vh: number): PageBox {
  const width = vw / t.scale,
    height = vh / t.scale;
  return {
    x: round(clamp(t.cx - width / 2, 0, vw - width), 0),
    y: round(clamp(t.cy - height / 2, 0, vh - height), 0),
    width: round(width, 0),
    height: round(height, 0),
  };
}

/** The camera target that frames `box`, with `zoom.margin` around it, or at `scale` on its centre. */
export function targetOf(
  box: PageBox,
  scale: number | undefined,
  vw: number,
  vh: number,
  cfg: ScenarioConfig,
): CameraTarget {
  const fit = scale ?? fitScale(box, { width: vw, height: vh }, cfg.zoom.margin);
  return {
    cx: box.x + box.width / 2,
    cy: box.y + box.height / 2,
    scale: clamp(fit, 1, cfg.zoom.maxScale),
  };
}

/** A zoom below this scale reads as a wobble, not a zoom. The same as `s.zoom()` holds to. */
const MIN_USEFUL_ZOOM = 1.15;

/**
 * The camera target for an element, by the rules `s.zoom()` frames one with: what of it is
 * drawn, fitted with `zoom.margin` around it; when that barely moves the camera, `zoom.autoScale`
 * on its centre instead.
 */
function elementTarget(
  box: PageBox,
  scale: number | undefined,
  ctx: EditContext,
  notes: string[],
  label: string,
): CameraTarget {
  const z = ctx.cfg.zoom;
  let fit = scale ?? fitScale(box, { width: ctx.vw, height: ctx.vh }, z.margin);
  if (scale === undefined && fit < MIN_USEFUL_ZOOM) {
    notes.push(
      `${label}: its element is ${Math.round(box.width)}x${Math.round(box.height)}px, too big to zoom onto whole; zoomed x${z.autoScale} on its centre. Give a scale, or name something smaller inside it.`,
    );
    fit = z.autoScale;
  }
  return {
    cx: box.x + box.width / 2,
    cy: box.y + box.height / 2,
    scale: clamp(fit, 1, z.maxScale),
  };
}

/** Timing commands keep the original clock, like zooms and overlays. */
export type TemporalEditInfo = Edit & { edit: string; kind: TemporalSpan["kind"] };

export function temporalInfo(cfg: ScenarioConfig): TemporalEditInfo[] {
  return (cfg.edits ?? []).flatMap((e, i) => {
    const kind = e.cut ? "cut" : e.freeze ? "freeze" : e.speed !== undefined ? "speed" : undefined;
    return kind ? [{ ...e, kind, edit: `edits[${i}]` }] : [];
  });
}

export interface Edited {
  temporal?: TemporalEditInfo[];
  timing?: ReturnType<typeof buildTimeline>;
  manifest: RecordingManifest;
  zooms: ZoomInfo[];
  captions: CaptionInfo[];
  spotlights: SpotlightInfo[];
  callouts: CalloutInfo[];
  /** Which callout each id in the edited take is, for `screenplay frame` to name what is on screen. */
  calloutsById?: ReadonlyMap<string, CalloutInfo>;
  timeline: StepInfo[];
  /** What an edit did that the author should know, such as an element too big to zoom onto whole. */
  notes: string[];
}

/** What one kind of edit does to the take's events. */
export interface EventChanges {
  drop: Set<RecordedEvent>;
  replace: Map<RecordedEvent, RecordedEvent>;
  add: RecordedEvent[];
}

const KINDS = ["zoom", "spotlight", "caption", "callout", "cut", "freeze", "speed"] as const;
export type EditKind = (typeof KINDS)[number];

/** Which kind an edit changes. An edit with none and a box adds a zoom, as edits first did. */
export function kindOf(e: Edit, label: string): EditKind {
  const kinds = KINDS.filter((k) => e[k] !== undefined);
  if (kinds.length > 1)
    throw new EditError(`${label} names a ${kinds.join(" and a ")}. Make one edit for each.`);
  return kinds[0] ?? "zoom";
}

const ALLOWED: Record<EditKind, (keyof Edit)[]> = {
  cut: ["cut", "chapter", "at", "step", "until", "hold"],
  freeze: ["freeze", "chapter", "at", "step", "hold"],
  speed: ["speed", "chapter", "at", "step", "until", "hold", "ramp"],
  zoom: ["zoom", "remove", "at", "step", "until", "hold", "box", "scale"],
  spotlight: ["spotlight", "remove", "at", "step", "until", "hold", "box"],
  caption: ["caption", "remove", "at", "step", "until", "hold", "text"],
  callout: ["callout", "remove", "at", "step", "until", "hold", "box", "text", "style", "side"],
};

/**
 * The take with `cfg.edits` made, and its zooms, captions, spotlights, callouts and steps as the
 * render lists them; or why an edit can't be made. Without edits the manifest is the take's own.
 * `layout` is the take's layout log, which an edit naming an element needs.
 */
export function applyEdits(
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  layout: LayoutLog | null = null,
): Edited | { error: string } {
  try {
    return edit(manifest, cfg, layout);
  } catch (e) {
    if (e instanceof EditError) return { error: e.message };
    throw e;
  }
}

function temporalSpans(ctx: EditContext, edits: TemporalEditInfo[]): TemporalSpan[] {
  const spans = edits.map((e) => {
    const { kind, edit: label } = e;
    const start = ctx.start(e, label);
    if (start === undefined) throw new EditError(`${label} ${kind} needs at or step.`);
    if (e.hold !== undefined && !(Number.isFinite(e.hold) && e.hold > 0))
      throw new EditError(`${label} needs a positive hold.`);
    if (kind === "freeze") {
      if (e.hold === undefined) throw new EditError(`${label} freeze needs hold.`);
      return { kind, label, start, end: start, still: e.hold * 1000 };
    }
    if (kind === "speed" && (!Number.isFinite(e.speed) || e.speed! <= 0))
      throw new EditError(`${label} speed must be greater than zero.`);
    if (e.ramp !== undefined && (!Number.isFinite(e.ramp) || e.ramp < 0))
      throw new EditError(`${label} ramp must be zero or more.`);
    const end = ctx.stop(e, start, label);
    if (end === undefined) throw new EditError(`${label} ${kind} needs until or hold.`);
    if (!(end > start)) throw new EditError(`${label} must cover some recorded footage.`);
    return { kind, label, start, end, speed: e.speed, ramp: (e.ramp ?? 0) * 1000 };
  });
  checkOverlaps(
    ctx,
    spans.filter((s) => s.kind !== "freeze").map((s) => ({ ...s, fixed: true })),
  );
  for (const f of spans.filter((s) => s.kind === "freeze")) {
    const cut = spans.find((s) => s.kind === "cut" && f.start >= s.start && f.start < s.end);
    if (cut) throw new EditError(`${f.label} freezes a frame removed by ${cut.label}.`);
  }
  return spans;
}

function edit(manifest: RecordingManifest, cfg: ScenarioConfig, layout: LayoutLog | null): Edited {
  const ctx = new EditContext(manifest, cfg, layout);
  const edits = (cfg.edits ?? []).map((e, i) => {
    const label = `edits[${i}]`;
    const kind = kindOf(e, label);
    const extra = (Object.keys(e) as (keyof Edit)[]).filter(
      (k) => e[k] !== undefined && !ALLOWED[kind].includes(k),
    );
    if (extra.length)
      throw new EditError(`${label} is a ${kind} edit, which takes no ${extra.join(" or ")}.`);
    return { e, label, kind };
  });
  const temporal = temporalInfo(cfg);
  const spans = temporalSpans(ctx, temporal);
  const notes: string[] = [];
  const zooms = zoomEdits(
    ctx,
    edits.filter((x) => x.kind === "zoom"),
    notes,
  );
  const captions = captionEdits(
    ctx,
    edits.filter((x) => x.kind === "caption"),
  );
  const spotlights = spotlightEdits(
    ctx,
    edits.filter((x) => x.kind === "spotlight"),
    notes,
  );
  const callouts = calloutEdits(
    ctx,
    edits.filter((x) => x.kind === "callout"),
  );
  const timeline = ctx.steps.map(({ t: _t, mark: _mark, ...step }) => step);
  const lists = {
    zooms: zooms.list,
    captions: captions.list,
    spotlights: spotlights.list,
    callouts: callouts.list,
    calloutsById: callouts.byId,
    timeline,
    notes,
  };
  if (!edits.length) return { manifest, ...lists };
  const changes = [zooms.changes, captions.changes, spotlights.changes, callouts.changes];
  const dropped = (ev: RecordedEvent) => changes.some((c) => c.drop.has(ev));
  const replaced = (ev: RecordedEvent) =>
    changes.find((c) => c.replace.has(ev))?.replace.get(ev) ?? ev;
  const events = [
    ...manifest.events.filter((ev) => !dropped(ev)).map(replaced),
    ...changes.flatMap((c) => c.add),
  ];
  const edited = { ...manifest, events };
  // Preserve the original numbers, but don't report an episode displaced by a manual edit as active.
  if (
    edits.some((e) => e.kind === "zoom") &&
    lists.zooms.some((z) => z.kind === "auto" && !z.removed)
  ) {
    const active = new Set(planZooms(edited, cfg, layout).zooms.map((z) => z.first));
    for (const info of lists.zooms) {
      if (info.kind === "auto" && info.zoom && !active.has(ctx.ref.zooms[info.zoom - 1].first))
        info.removed = true;
    }
  }
  if (!spans.length) return { manifest: edited, ...lists };
  const cut = (t: number) => spans.some((s) => s.kind === "cut" && t >= s.start && t < s.end);
  // A clear or replacement inside a cut still ends the preceding caption.
  // Resolve holds on the original clock before removing any events.
  const caps = events.filter((e) => e.type === "caption").sort((a, b) => a.t - b.t);
  const originalTime = (t: number) =>
    sourceToOut(ctx.ref.ranges, t) ?? (t < ctx.ref.ranges[0].srcStart ? 0 : ctx.ref.body);
  const intervals = caps.flatMap((e, i) => {
    if (!e.text) return [];
    const end = Math.min(
      originalTime(e.t) + (e.hold ?? readingTime(e.text)),
      caps[i + 1] ? originalTime(caps[i + 1].t) : ctx.ref.body,
      ctx.ref.body,
    );
    return [{ event: e, srcEnd: outToSource(ctx.ref.ranges, end) }];
  });
  // Do not replay discarded cues at the splice, or auto-zoom onto a deleted click.
  edited.events = events.filter(
    (e) =>
      e.type !== "caption" && (!cut(e.t) || !["sound", "say", "key", "mousedown"].includes(e.type)),
  );
  const base = buildTimeline(edited, cfg, cameraBusyWindows(planZooms(edited, cfg, layout).keys));
  const timing = retime(base, spans);
  if (!timing.ranges.length)
    throw new EditError("The cuts remove the entire recording. Keep at least one frame.");
  const sizeError = planSizeError(timing.outDuration, cfg.output.fps);
  if (sizeError) throw new EditError(sizeError);
  const editedTime = (t: number) =>
    sourceToOut(timing.ranges, t) ?? (t < timing.ranges[0].srcStart ? 0 : timing.outDuration);
  for (const { event, srcEnd } of intervals) {
    const at = editedTime(event.t);
    const hold = editedTime(srcEnd) - at;
    if (hold > 0)
      edited.events.push({
        ...event,
        t: cut(event.t) ? outToSource(timing.ranges, at) : event.t,
        hold,
      });
  }
  edited.events.sort((a, b) => a.t - b.t);
  return { manifest: edited, ...lists, temporal, timing };
}

/** The manifest with `cfg.edits` made, or why an edit can't be made. */
export function editManifest(
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  layout: LayoutLog | null = null,
): Pick<Edited, "manifest" | "timing"> | { error: string } {
  if (!cfg.edits?.length) return { manifest };
  const edited = applyEdits(manifest, cfg, layout);
  return "error" in edited
    ? edited
    : { manifest: edited.manifest, ...(edited.timing && { timing: edited.timing }) };
}

/**
 * The take's zooms, numbered as edits name them, with `cfg.edits` made: a changed zoom
 * shows its new times, box and scale, a removed one says so, and an added one comes last. With
 * edits that can't be made, the take's zooms as recorded.
 */
export function listZooms(
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  layout: LayoutLog | null = null,
): ZoomInfo[] {
  const edited = applyEdits(manifest, cfg, layout);
  return "error" in edited
    ? (applyEdits(manifest, { ...cfg, edits: [] }, layout) as Edited).zooms
    : edited.zooms;
}

/** The take's steps, numbered and timed like its zooms. */
export function listSteps(manifest: RecordingManifest, cfg: ScenarioConfig): StepInfo[] {
  return (applyEdits(manifest, { ...cfg, edits: [] }) as Edited).timeline;
}

/**
 * A take before its edits, with the look it plays in: the clock a look's own times are on,
 * as `screenplay frame` and the render's lists count seconds. A chapter's counts from the
 * chapter's start, without cards.
 */
export interface Unedited {
  manifest: RecordingManifest;
  cfg: ScenarioConfig;
}

/** Source time, in ms, that plays at `seconds` into the video without edits. */
export function sourceAt(
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  seconds: number,
  layout: LayoutLog | null = null,
): number {
  const ctx = new EditContext(manifest, cfg, layout);
  return ctx.toSource(Math.min(seconds, ctx.end), "");
}

/** How long the video is without edits, in seconds. */
export function videoLength(
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  layout: LayoutLog | null = null,
): number {
  const ctx = new EditContext(manifest, cfg, layout);
  return round(ctx.end + (cfg.cards.outro ? (cfg.cards.outro.duration ?? 2400) : 0) / 1000);
}

type Labelled = { e: Edit; label: string };

function zoomEdits(
  ctx: EditContext,
  edits: Labelled[],
  notes: string[],
): { list: ZoomInfo[]; changes: EventChanges } {
  const { ref, vw, vh, cfg, manifest } = ctx;
  const z = cfg.zoom;
  const view = (target: CameraTarget) => ({
    box: boxOf(target, vw, vh),
    scale: round(target.scale),
  });
  const list: ZoomInfo[] = ref.zooms.map((span, i) => ({
    zoom: i + 1,
    kind: span.kind,
    at: ctx.videoTime(span.start),
    until: ctx.videoTime(span.end),
    ...view(span.target),
  }));
  const added: ZoomInfo[] = [];

  const zoomIn = (t: number, target: CameraTarget): RecordedEvent => ({
    type: "zoom",
    t,
    target,
    duration: z.duration,
    easing: z.easing,
    follow: false,
    source: "manual",
  });
  const zoomOut = (t: number): RecordedEvent => ({
    type: "zoomOut",
    t,
    duration: z.duration,
    easing: z.easing,
    source: "manual",
  });
  const changes: EventChanges = { drop: new Set(), replace: new Map(), add: [] };
  const { drop, replace, add } = changes;
  // An automatic zoom is left out by turning automatic zooming off just before its first
  // interaction and back on just after its last, as `s.autoZoom(false)` would have.
  const withoutAuto = (span: ZoomSpan) =>
    add.push(
      { type: "autoZoomOff", t: span.first! - 0.5 },
      { type: "autoZoomOn", t: span.last! + 0.5 },
    );
  /** Where a zoom onto `target` points, starting at `t`, and the element it found. */
  const aim = (target: EditTarget, scale: number | undefined, t: number, label: string) => {
    const { box, found } = ctx.target(target, t, label);
    return {
      target: found
        ? elementTarget(box, scale, ctx, notes, label)
        : targetOf(box, scale, vw, vh, cfg),
      element: found?.label,
    };
  };

  /** Zooms with a set start and end once the edits are made, which must not overlap. */
  const spans: FixedSpan[] = [];
  const edited = new Map<number, string>();
  const removing = new Set(
    edits.flatMap(({ e }) => (e.remove && typeof e.zoom === "number" ? [e.zoom] : [])),
  );
  /** When an edit starts. Next to another zoom's end, as that zoom ends: its own times are checked for overlap after. */
  const begin = (e: Edit, label: string) => {
    const start = ctx.start(e, label);
    const others = ref.zooms.filter(
      (span, i) => span.kind === "manual" && e.zoom !== i + 1 && !removing.has(i + 1),
    );
    return start === undefined ? undefined : handOver(start, others);
  };

  for (const { e, label } of edits) {
    if (typeof e.zoom !== "number") {
      // Added: onto the element or box `zoom` gives, or, as edits first had it, `box`.
      const onto = e.zoom ?? e.box;
      if (e.zoom === undefined) {
        if (e.remove)
          throw new EditError(
            `${label} removes a zoom but doesn't say which: add "zoom": n, from the render's zooms list.`,
          );
        if (
          (e.at === undefined && e.step === undefined) ||
          (e.until === undefined && e.hold === undefined) ||
          !e.box
        )
          throw new EditError(`${label} adds a zoom, which needs at, until and box.`);
      } else if (e.remove || e.box) {
        throw new EditError(
          `${label} adds a zoom onto ${isNamed(e.zoom) ? "an element" : "a box"}, so it takes no ${e.remove ? "remove" : "box"}. To change zoom n, give "zoom": n.`,
        );
      }
      const start = begin(e, label);
      if (start === undefined)
        throw new EditError(`${label} adds a zoom, which needs at or step for when it starts.`);
      const stop = ctx.stop(e, start, label);
      if (stop === undefined)
        throw new EditError(`${label} adds a zoom, which needs until or hold for when it ends.`);
      const { target, element } = aim(onto!, e.scale, start, label);
      add.push(zoomIn(start, target), zoomOut(stop));
      spans.push({ label, start, end: stop, fixed: true });
      added.push({
        kind: "manual",
        edit: label,
        at: ctx.videoTime(start),
        until: ctx.videoTime(stop),
        ...view(target),
        ...(element ? { element } : {}),
      });
      continue;
    }

    const n = e.zoom;
    const span = ref.zooms[n - 1];
    if (!span) {
      const have = ref.zooms.length
        ? `${ref.zooms.length} zoom${ref.zooms.length > 1 ? "s" : ""}, numbered in the render's zooms list`
        : "no zooms";
      throw new EditError(`${label} names zoom ${n}, but the take has ${have}.`);
    }
    const earlier = edited.get(n);
    if (earlier)
      throw new EditError(`${earlier} and ${label} both change zoom ${n}. Make it one edit.`);
    edited.set(n, label);
    const info = list[n - 1];

    if (e.remove) {
      if (
        e.at !== undefined ||
        e.step !== undefined ||
        e.until !== undefined ||
        e.hold !== undefined ||
        e.box ||
        e.scale !== undefined
      ) {
        throw new EditError(`${label} removes zoom ${n}, so it takes nothing else.`);
      }
      Object.assign(info, { edit: label, removed: true });
      if (span.kind === "manual") {
        drop.add(span.event!);
        // Its zoomOut goes too, or it would end whatever zoom is on at that moment, such as one
        // an edit adds. When this zoom took over from the one before, that one now lasts until
        // the zoomOut instead, as if this zoom had never been recorded.
        const before = ref.zooms[n - 2];
        const handedOver =
          before?.kind === "manual" &&
          !before.endEvent &&
          before.end === span.start &&
          !removing.has(n - 1);
        if (span.endEvent && !handedOver) drop.add(span.endEvent);
      } else withoutAuto(span);
      continue;
    }
    if (
      e.at === undefined &&
      e.step === undefined &&
      e.until === undefined &&
      e.hold === undefined &&
      !e.box &&
      e.scale === undefined
    ) {
      throw new EditError(
        `${label} names zoom ${n} but changes nothing: give at, step, until, hold, box or scale, or remove: true.`,
      );
    }
    const start = begin(e, label) ?? span.start;
    const stop = ctx.stop(e, start, label) ?? span.end;
    if (stop <= start)
      throw new EditError(
        `${label} moves zoom ${n} to start at ${ctx.secs(start)}, after it ends at ${ctx.secs(stop)}. Give until as well.`,
      );
    const aimed = e.box ? aim(e.box, e.scale, start, label) : null;
    const target =
      aimed?.target ??
      (e.scale !== undefined
        ? { ...span.target, scale: clamp(e.scale, 1, z.maxScale) }
        : span.target);
    // Changed, an automatic zoom holds still like a manual one.
    Object.assign(info, {
      kind: "manual",
      edit: label,
      at: ctx.videoTime(start),
      until: ctx.videoTime(stop),
      ...view(target),
      ...(aimed?.element ? { element: aimed.element } : {}),
    });

    if (span.kind === "manual") {
      // Without a zoomOut, the zoom lasted until the next one took over, or to the end.
      const takenOver = !span.endEvent && span.end < manifest.duration;
      if (takenOver && stop > span.end) {
        throw new EditError(
          `${label} keeps zoom ${n} until ${ctx.secs(stop)}, but zoom ${n + 1} takes over at ${ctx.secs(span.end)}. Change zoom ${n + 1} in the same render, or end zoom ${n} before then.`,
        );
      }
      replace.set(span.event!, { ...span.event!, t: start, target });
      if (e.until !== undefined || e.hold !== undefined) {
        if (span.endEvent) replace.set(span.endEvent, { ...span.endEvent, t: stop });
        else add.push(zoomOut(stop));
      }
    } else {
      withoutAuto(span);
      add.push(zoomIn(start, target), zoomOut(stop));
    }
    spans.push({ label: `zoom ${n}`, start, end: stop, fixed: true });
  }

  // Manual zooms no edit touched still hold the camera where and when they did. An automatic
  // zoom gives way to a manual one, as it always has.
  ref.zooms.forEach((span, i) => {
    if (span.kind === "manual" && !edited.has(i + 1))
      spans.push({ label: `zoom ${i + 1}`, start: span.start, end: span.end, fixed: false });
  });
  checkOverlaps(ctx, spans);
  return { list: [...list, ...added], changes };
}
