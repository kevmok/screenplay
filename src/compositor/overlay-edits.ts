/**
 * Caption, spotlight and callout edits: what is drawn over a take, changed at render time the way
 * its zooms are (see edits.ts). Each kind is numbered in the order they come up, as the render's
 * `captions`, `spotlights` and `callouts` lists number them.
 */
import type { Edit, PageBox, RecordedEvent, Rect } from "../types.js";
import { drawnBox, findIn, type LayoutElement } from "../layout-log.js";
import { readingTime, sourceToOut } from "./plan.js";
import {
  checkOverlaps,
  EditError,
  handOver,
  isNamed,
  round,
  seconds,
  type EditContext,
  type FixedSpan,
} from "./edit-context.js";
import type { EventChanges } from "./edits.js";

type Labelled = { e: Edit; label: string };
type CaptionEvent = Extract<RecordedEvent, { type: "caption" }>;
type SpotlightEvent = Extract<RecordedEvent, { type: "spotlight" }>;

/** One caption as a render lists it, timed in seconds into the video. */
export interface CaptionInfo {
  caption?: number;
  edit?: string;
  removed?: true;
  at: number;
  until: number;
  text: string;
}

/** One spotlight as a render lists it, timed in seconds into the video, with the box it lights first. */
export interface SpotlightInfo {
  spotlight?: number;
  edit?: string;
  removed?: true;
  at: number;
  until: number;
  box: PageBox;
  /** The element an edit put it on, as the layout log names it. */
  element?: string;
}

const noChanges = (): EventChanges => ({ drop: new Set(), replace: new Map(), add: [] });

// ----------------------------------------------------------------------
// Captions
// ----------------------------------------------------------------------

/** A caption event and when it is on screen, in ms of the video's body. */
interface CaptionSpan {
  event: CaptionEvent;
  start: number;
  end: number;
  /** The caption event after it, which ends it if its own time has not run out first. */
  next?: CaptionEvent;
}

/**
 * The captions of `events`, timed as `planCaptions` in render.ts times them: one set before the
 * recording starts comes up with its first frame, one after it ends never does, and each stays
 * for its hold or its reading time, or until the next caption or clear.
 */
function captionSpans(events: RecordedEvent[], ctx: EditContext): CaptionSpan[] {
  const { ranges } = ctx.ref;
  const caps = [...events]
    .sort((a, b) => a.t - b.t)
    .flatMap((e) => {
      if (e.type !== "caption") return [];
      const at = ranges.length && e.t < ranges[0].srcStart ? 0 : sourceToOut(ranges, e.t);
      return at === null ? [] : [{ event: e, at }];
    });
  return caps.flatMap((c, i) => {
    if (!c.event.text) return [];
    const next = caps[i + 1];
    return [
      {
        event: c.event,
        start: c.at,
        end: Math.min(
          c.at + (c.event.hold ?? readingTime(c.event.text)),
          next ? next.at : Infinity,
        ),
        next: next?.event,
      },
    ];
  });
}

export function captionEdits(
  ctx: EditContext,
  edits: Labelled[],
): { list: CaptionInfo[]; changes: EventChanges } {
  const sec = (bodyMs: number) => round((ctx.ref.intro + Math.min(bodyMs, ctx.ref.body)) / 1000);
  const spans = captionSpans(ctx.manifest.events, ctx);
  const list: CaptionInfo[] = spans.map((s, i) => ({
    caption: i + 1,
    at: sec(s.start),
    until: sec(s.end),
    text: s.event.text!,
  }));
  const changes = noChanges();
  if (!edits.length) return { list, changes };
  const { drop, replace, add } = changes;
  const added: CaptionInfo[] = [];
  /** Captions given an end, which nothing may cut short: the event, its edit, and its end in video seconds. */
  const ends: { event: CaptionEvent; label: string; until: number }[] = [];
  const edited = new Map<number, string>();
  /** How an error names a caption event: by its number, or the edit that added it. */
  const names = new Map<CaptionEvent, string>(spans.map((s, i) => [s.event, `caption ${i + 1}`]));
  const removing = new Set(
    edits.flatMap(({ e }) => (e.remove && typeof e.caption === "number" ? [e.caption] : [])),
  );

  /** The hold, in ms of video, for an edit's until or hold from `start` seconds, if it gives one. */
  const holdOf = (e: Edit, start: number, label: string): number | undefined => {
    if (e.until !== undefined && e.hold !== undefined)
      throw new EditError(`${label} gives both until and hold. Give one.`);
    const until =
      e.until !== undefined ? seconds(e.until) : e.hold !== undefined ? start + e.hold : undefined;
    if (until === undefined) return undefined;
    if (until <= start)
      throw new EditError(
        `${label} ends at ${round(until)} s, before it starts at ${start.toFixed(1)} s.`,
      );
    if (until > ctx.end)
      throw new EditError(
        `${label} is at ${round(until)} s, past the end of the take at ${ctx.end.toFixed(1)} s.`,
      );
    return Math.round((until - start) * 1000);
  };
  const words = (text: string, label: string) => {
    if (!text.trim())
      throw new EditError(
        `${label} gives a caption no words. To take a caption out, give "caption": n with remove: true.`,
      );
    return text;
  };

  for (const { e, label } of edits) {
    if (typeof e.caption === "string") {
      if (e.remove || e.text !== undefined)
        throw new EditError(
          `${label} adds a caption, so it takes no ${e.remove ? "remove" : "text"}: its words are "caption".`,
        );
      const start = ctx.start(e, label);
      if (start === undefined)
        throw new EditError(
          `${label} adds a caption, which needs at or step for when it comes up.`,
        );
      const at = ctx.videoTime(start);
      const hold = holdOf(e, at, label);
      const event: CaptionEvent = {
        type: "caption",
        t: start,
        text: words(e.caption, label),
        ...(hold !== undefined ? { hold } : {}),
      };
      add.push(event);
      names.set(event, label);
      if (hold !== undefined) ends.push({ event, label, until: round(at + hold / 1000) });
      added.push({
        edit: label,
        at,
        until: round(at + (hold ?? readingTime(event.text!)) / 1000),
        text: event.text!,
      });
      continue;
    }

    const n = e.caption!;
    const span = spans[n - 1];
    if (!span)
      throw new EditError(
        `${label} names caption ${n}, but the take has ${spans.length ? `${spans.length} caption${spans.length > 1 ? "s" : ""}, numbered in the render's captions list` : "no captions"}.`,
      );
    const earlier = edited.get(n);
    if (earlier)
      throw new EditError(`${earlier} and ${label} both change caption ${n}. Make it one edit.`);
    edited.set(n, label);
    const info = list[n - 1];
    // A clear right after the caption ended it.
    const clear = span.next && !span.next.text ? span.next : undefined;

    if (e.remove) {
      if (
        e.at !== undefined ||
        e.step !== undefined ||
        e.until !== undefined ||
        e.hold !== undefined ||
        e.text !== undefined
      ) {
        throw new EditError(`${label} removes caption ${n}, so it takes nothing else.`);
      }
      Object.assign(info, { edit: label, removed: true });
      drop.add(span.event);
      // Its clear goes too, unless the caption before it was still up when it came, which then
      // lasts until the clear, as if this caption had never been recorded.
      const before = spans[n - 2];
      const cutShort =
        before &&
        !removing.has(n - 1) &&
        before.next === span.event &&
        before.start + (before.event.hold ?? readingTime(before.event.text!)) > span.start;
      if (clear && !cutShort) drop.add(clear);
      continue;
    }
    if (
      e.at === undefined &&
      e.step === undefined &&
      e.until === undefined &&
      e.hold === undefined &&
      e.text === undefined
    ) {
      throw new EditError(
        `${label} names caption ${n} but changes nothing: give text, at, step, until or hold, or remove: true.`,
      );
    }
    const start = ctx.start(e, label) ?? span.event.t;
    const at = e.at !== undefined || e.step !== undefined ? ctx.videoTime(start) : info.at;
    const hold = holdOf(e, at, label);
    const text = e.text !== undefined ? words(e.text, label) : span.event.text!;
    const event: CaptionEvent = {
      ...span.event,
      t: start,
      text,
      ...(hold !== undefined ? { hold } : {}),
    };
    replace.set(span.event, event);
    names.set(event, `caption ${n}`);
    if (hold !== undefined) {
      // Given an end, the caption keeps it: its own clear no longer ends it.
      if (clear) drop.add(clear);
      ends.push({ event, label, until: round(at + hold / 1000) });
    }
    const until =
      hold !== undefined
        ? round(at + hold / 1000)
        : e.at !== undefined || e.step !== undefined
          ? round(at + (span.end - span.start) / 1000)
          : info.until;
    Object.assign(info, { edit: label, at, until, text });
  }

  // A caption given an end must stay up until it: whatever comes up before then would replace it.
  if (ends.length) {
    const events = [
      ...ctx.manifest.events.filter((ev) => !drop.has(ev)).map((ev) => replace.get(ev) ?? ev),
      ...add,
    ];
    for (const end of ends) {
      const now = captionSpans(events, ctx).find((s) => s.event === end.event);
      const cut = now ? round((ctx.ref.intro + now.end) / 1000) : 0;
      if (now && cut < end.until - 0.01 && now.next) {
        const by =
          names.get(now.next) ?? (now.next.text ? "another caption" : "a clear (s.caption(null))");
        throw new EditError(
          `${end.label} keeps its caption until ${end.until.toFixed(1)} s, but ${by} comes at ${cut.toFixed(1)} s and ends it. Change that in the same render, or end this caption before then.`,
        );
      }
    }
  }
  return { list: [...list, ...added], changes };
}

// ----------------------------------------------------------------------
// Spotlights
// ----------------------------------------------------------------------

/** One `s.spotlight()`: the event that turned it on, the ones that followed its element, and what ended it. */
interface SpotSpan {
  start: SpotlightEvent;
  follows: SpotlightEvent[];
  /** The `spotlightOff()`, or the element going away, that ended it. Without one, the next spotlight took over, or the take ended. */
  off?: SpotlightEvent;
  end: number;
  /** It glided on to the next one. */
  handedOver: boolean;
}

/**
 * The take's spotlights. A spotlight event logged just before a `spotlight` step turned one on;
 * any other with a box moved it after its element.
 */
function spotSpans(events: RecordedEvent[], duration: number): SpotSpan[] {
  const spans: SpotSpan[] = [];
  let open: SpotSpan | null = null;
  events.forEach((e, i) => {
    if (e.type !== "spotlight") return;
    if (!e.rect) {
      if (open) Object.assign(open, { off: e, end: e.t });
      open = null;
      return;
    }
    const nextStep = events.slice(i + 1).find((x) => x.type === "step");
    const turnedOn = !open || (nextStep?.type === "step" && nextStep.name === "spotlight");
    if (!turnedOn) {
      open!.follows.push(e);
      return;
    }
    if (open) Object.assign(open, { end: e.t, handedOver: true });
    open = { start: e, follows: [], end: duration, handedOver: false };
    spans.push(open);
  });
  return spans;
}

const asBox = (r: Rect): PageBox => ({
  x: Math.round(r.x),
  y: Math.round(r.y),
  width: Math.round(r.width),
  height: Math.round(r.height),
});
const moved = (a: PageBox, b: PageBox) =>
  Math.abs(a.x - b.x) +
    Math.abs(a.y - b.y) +
    Math.abs(a.width - b.width) +
    Math.abs(a.height - b.height) >=
  2;

export function spotlightEdits(
  ctx: EditContext,
  edits: Labelled[],
  notes: string[],
): { list: SpotlightInfo[]; changes: EventChanges } {
  const { ref, manifest } = ctx;
  const first = ref.ranges[0]?.srcStart ?? 0;
  const last = ref.ranges.at(-1)?.srcEnd ?? manifest.duration;
  // Numbered when the video shows them: one on as the recording starts counts, one over before it doesn't.
  const spans = spotSpans(manifest.events, manifest.duration).filter(
    (s) => s.end > first && s.start.t < last,
  );
  const list: SpotlightInfo[] = spans.map((s, i) => ({
    spotlight: i + 1,
    at: ctx.videoTime(s.start.t),
    until: ctx.videoTime(s.end),
    box: asBox(s.start.rect!),
  }));
  const changes = noChanges();
  if (!edits.length) return { list, changes };
  const { drop, add } = changes;
  const added: SpotlightInfo[] = [];
  const fixed: FixedSpan[] = [];
  const edited = new Map<number, string>();
  const removing = new Set(
    edits.flatMap(({ e }) => (e.remove && typeof e.spotlight === "number" ? [e.spotlight] : [])),
  );
  /** When an edit starts. Next to another spotlight's end, as that one ends: its own times are checked for overlap after. */
  const begin = (e: Edit, label: string) => {
    const start = ctx.start(e, label);
    const others = spans
      .filter((_, i) => e.spotlight !== i + 1 && !removing.has(i + 1))
      .map((s) => ({ start: s.start.t, end: s.end }));
    return start === undefined ? undefined : handOver(start, others);
  };

  /**
   * The events that light `target` from `start` until `stop`: one to turn it on and, for an
   * element, one each time the layout log has it somewhere else, as the recording follows a
   * spotlit element. The event that turns it off is the caller's.
   */
  const light = (target: NonNullable<Edit["box"]>, start: number, stop: number, label: string) => {
    const { box, found } = ctx.target(target, start, label);
    const events: SpotlightEvent[] = [{ type: "spotlight", t: start, rect: box }];
    if (found && ctx.layout && isNamed(target)) {
      let at = box;
      for (const snap of ctx.layout.snapshots) {
        if (snap.t <= start || snap.t >= stop) continue;
        const el: LayoutElement | null = findIn(snap, target);
        if (!el) {
          events.push({ type: "spotlight", t: snap.t, rect: null });
          notes.push(
            `${label}: ${found.label} went away at ${ctx.secs(snap.t)}, so its spotlight ended there.`,
          );
          return { events, box, element: found.label, ended: true };
        }
        const now = drawnBox(el);
        if (moved(now, at)) events.push({ type: "spotlight", t: snap.t, rect: (at = now) });
      }
    }
    return { events, box, element: found?.label, ended: false };
  };

  for (const { e, label } of edits) {
    if (typeof e.spotlight !== "number") {
      if (e.remove || e.box)
        throw new EditError(
          `${label} adds a spotlight onto ${isNamed(e.spotlight!) ? "an element" : "a box"}, so it takes no ${e.remove ? "remove" : "box"}. To change spotlight n, give "spotlight": n.`,
        );
      const start = begin(e, label);
      if (start === undefined)
        throw new EditError(
          `${label} adds a spotlight, which needs at or step for when it comes on.`,
        );
      const stop = ctx.stop(e, start, label);
      if (stop === undefined)
        throw new EditError(
          `${label} adds a spotlight, which needs until or hold for when it goes off.`,
        );
      const lit = light(e.spotlight!, start, stop, label);
      add.push(...lit.events);
      if (!lit.ended) add.push({ type: "spotlight", t: stop, rect: null });
      fixed.push({ label, start, end: stop, fixed: true });
      added.push({
        edit: label,
        at: ctx.videoTime(start),
        until: ctx.videoTime(stop),
        box: asBox(lit.box),
        ...(lit.element ? { element: lit.element } : {}),
      });
      continue;
    }

    const n = e.spotlight;
    const span = spans[n - 1];
    if (!span)
      throw new EditError(
        `${label} names spotlight ${n}, but the take has ${spans.length ? `${spans.length} spotlight${spans.length > 1 ? "s" : ""}, numbered in the render's spotlights list` : "no spotlights"}.`,
      );
    const earlier = edited.get(n);
    if (earlier)
      throw new EditError(`${earlier} and ${label} both change spotlight ${n}. Make it one edit.`);
    edited.set(n, label);
    const info = list[n - 1];
    drop.add(span.start);
    for (const f of span.follows) drop.add(f);

    if (e.remove) {
      if (
        e.at !== undefined ||
        e.step !== undefined ||
        e.until !== undefined ||
        e.hold !== undefined ||
        e.box
      )
        throw new EditError(`${label} removes spotlight ${n}, so it takes nothing else.`);
      Object.assign(info, { edit: label, removed: true });
      // Its end goes too, unless the spotlight before glided into it, which then lasts until
      // that end, as if this one had never been recorded.
      const before = spans[n - 2];
      if (span.off && !(before?.handedOver && before.end === span.start.t && !removing.has(n - 1)))
        drop.add(span.off);
      continue;
    }
    if (
      e.at === undefined &&
      e.step === undefined &&
      e.until === undefined &&
      e.hold === undefined &&
      !e.box
    ) {
      throw new EditError(
        `${label} names spotlight ${n} but changes nothing: give at, step, until, hold or box, or remove: true.`,
      );
    }
    const start = begin(e, label) ?? span.start.t;
    const given = ctx.stop(e, start, label);
    // Without an end of its own it still ends where it did: at its off, or as the next one takes over.
    const stop = given ?? span.end;
    if (stop <= start)
      throw new EditError(
        `${label} moves spotlight ${n} to come on at ${ctx.secs(start)}, after it ends at ${ctx.secs(stop)}. Give until as well.`,
      );
    if (span.off) drop.add(span.off);
    let box = asBox(span.start.rect!);
    let element: string | undefined;
    let ended = false;
    if (e.box) {
      const lit = light(e.box, start, stop, label);
      add.push(...lit.events);
      ({ box, element, ended } = { box: asBox(lit.box), element: lit.element, ended: lit.ended });
    } else {
      // The same element, followed as the recording followed it, for as long as it is now on.
      add.push(
        { ...span.start, t: start },
        ...span.follows.filter((f) => f.t > start && f.t < stop),
      );
    }
    if (!ended && (span.off || given !== undefined))
      add.push({ type: "spotlight", t: stop, rect: null });
    Object.assign(info, {
      edit: label,
      at: ctx.videoTime(start),
      until: ctx.videoTime(stop),
      box,
      ...(element ? { element } : {}),
    });
    fixed.push({ label: `spotlight ${n}`, start, end: stop, fixed: true });
  }

  // Spotlights no edit touched get in the way only while their own events play: a later one of
  // theirs would take the light back.
  spans.forEach((s, i) => {
    if (edited.has(i + 1)) return;
    const own = [s.start, ...s.follows, ...(s.off ? [s.off] : [])].map((x) => x.t);
    fixed.push({
      label: `spotlight ${i + 1}`,
      start: s.start.t,
      end: s.handedOver ? Math.max(...own) + 1 : s.end,
      fixed: false,
    });
  });
  checkOverlaps(ctx, fixed);
  return { list: [...list, ...added], changes };
}

// ----------------------------------------------------------------------
// Callouts
// ----------------------------------------------------------------------

type CalloutEvent = Extract<RecordedEvent, { type: "callout" }>;
type CalloutOffEvent = Extract<RecordedEvent, { type: "calloutOff" }>;
type TrackEvent = Extract<RecordedEvent, { type: "track" }>;

/** One callout as a render lists it, timed in seconds into the video, with its words and where its element was as it came on. */
export interface CalloutInfo {
  callout?: number;
  edit?: string;
  removed?: true;
  at: number;
  until: number;
  text: string;
  style: "arrow" | "box";
  /** The side its label was given. Without one, the render puts it where it covers least of the page. */
  side?: "top" | "bottom" | "left" | "right";
  /** Its element's box as it came on, in viewport CSS px; absent when the element was off screen then. */
  box?: PageBox;
  /** The element an edit put it on, as the layout log names it. */
  element?: string;
}

/** One `s.callout()`: the event that put it on, the moves of its element, and the `calloutOff()` that ended it, if one did. */
interface CalloutSpan {
  start: CalloutEvent;
  tracks: TrackEvent[];
  off?: CalloutOffEvent;
  end: number;
}

/** The take's callouts in the order they came on. A redaction's moves have ids of their own, so they are left out. */
function calloutSpans(events: RecordedEvent[], duration: number): CalloutSpan[] {
  const byId = new Map<string, CalloutSpan>();
  for (const e of [...events].sort((a, b) => a.t - b.t)) {
    if (e.type === "callout") byId.set(e.id, { start: e, tracks: [], end: duration });
    else if (e.type === "calloutOff") {
      const s = byId.get(e.id);
      if (s && !s.off) Object.assign(s, { off: e, end: e.t });
    } else if (e.type === "track") byId.get(e.id)?.tracks.push(e);
  }
  return [...byId.values()];
}

/** The callouts of a take with its edits made, and which callout each id in the edited take is. */
export interface CalloutList {
  list: CalloutInfo[];
  changes: EventChanges;
  byId: Map<string, CalloutInfo>;
}

export function calloutEdits(ctx: EditContext, edits: Labelled[]): CalloutList {
  const { ref, manifest, cfg } = ctx;
  const first = ref.ranges[0]?.srcStart ?? 0;
  const last = ref.ranges.at(-1)?.srcEnd ?? manifest.duration;
  // Numbered when the video shows them, as spotlights are.
  const spans = calloutSpans(manifest.events, manifest.duration).filter(
    (s) => s.end > first && s.start.t < last,
  );
  const styleOf = (e: CalloutEvent) => e.style ?? (cfg.callouts ? cfg.callouts.style : "arrow");
  const firstBox = (tracks: TrackEvent[]) => {
    const r = tracks.find((t) => t.rects.length)?.rects[0];
    return r ? { box: asBox(r) } : {};
  };
  const list: CalloutInfo[] = spans.map((s, i) => ({
    callout: i + 1,
    at: ctx.videoTime(s.start.t),
    until: ctx.videoTime(s.end),
    text: s.start.text,
    style: styleOf(s.start),
    ...(s.start.side ? { side: s.start.side } : {}),
    ...firstBox(s.tracks),
  }));
  const byId = new Map(spans.map((s, i) => [s.start.id, list[i]]));
  const changes = noChanges();
  if (!edits.length) return { list, changes, byId };
  const { drop, replace, add } = changes;
  const added: CalloutInfo[] = [];
  const edited = new Map<number, string>();
  const words = (text: string, label: string) => {
    if (!text.trim())
      throw new EditError(
        `${label} gives a callout no words. To take a callout out, give "callout": n with remove: true.`,
      );
    return text;
  };

  /**
   * The moves that point callout `id` at `target` from `start` until `stop`: where it is then
   * and, for an element, each time the layout log has it somewhere else, as the recording follows
   * a called-out element. Gone from the log, its label goes, and comes back with it.
   */
  const follow = (
    target: NonNullable<Edit["box"]>,
    id: string,
    start: number,
    stop: number,
    label: string,
  ) => {
    const { box, found } = ctx.target(target, start, label);
    const tracks: TrackEvent[] = [{ type: "track", t: start, id, rects: [box] }];
    if (found && ctx.layout && isNamed(target)) {
      let at: PageBox | null = box;
      for (const snap of ctx.layout.snapshots) {
        if (snap.t <= start || snap.t >= stop) continue;
        const el = findIn(snap, target);
        const now = el ? drawnBox(el) : null;
        if (now ? !at || moved(now, at) : at)
          tracks.push({ type: "track", t: snap.t, id, rects: now ? [now] : [] });
        at = now;
      }
    }
    return { tracks, box: asBox(box), element: found?.label };
  };
  /** The look an edit gives a callout, over the one it had. */
  const looks = (e: Edit, was?: CalloutEvent) => {
    const style = e.style ?? was?.style;
    const side = e.side ?? was?.side;
    return { ...(style ? { style } : {}), ...(side ? { side } : {}) };
  };

  for (const { e, label } of edits) {
    if (typeof e.callout !== "number") {
      if (e.remove || e.box)
        throw new EditError(
          `${label} adds a callout onto ${isNamed(e.callout!) ? "an element" : "a box"}, so it takes no ${e.remove ? "remove" : "box"}. To change callout n, give "callout": n.`,
        );
      if (e.text === undefined)
        throw new EditError(`${label} adds a callout, which needs text: the words of its label.`);
      const text = words(e.text, label);
      const start = ctx.start(e, label);
      if (start === undefined)
        throw new EditError(
          `${label} adds a callout, which needs at or step for when it comes on.`,
        );
      const stop = ctx.stop(e, start, label);
      if (stop === undefined)
        throw new EditError(
          `${label} adds a callout, which needs until or hold for when it goes off.`,
        );
      const on = follow(e.callout!, label, start, stop, label);
      const event: CalloutEvent = {
        type: "callout",
        t: start,
        id: label,
        target: on.element ?? `box ${on.box.x},${on.box.y} ${on.box.width}x${on.box.height}`,
        text,
        ...looks(e),
      };
      add.push(event, ...on.tracks, { type: "calloutOff", t: stop, id: label });
      const info: CalloutInfo = {
        edit: label,
        at: ctx.videoTime(start),
        until: ctx.videoTime(stop),
        text,
        style: styleOf(event),
        ...(event.side ? { side: event.side } : {}),
        box: on.box,
        ...(on.element ? { element: on.element } : {}),
      };
      added.push(info);
      byId.set(label, info);
      continue;
    }

    const n = e.callout;
    const span = spans[n - 1];
    if (!span)
      throw new EditError(
        `${label} names callout ${n}, but the take has ${spans.length ? `${spans.length} callout${spans.length > 1 ? "s" : ""}, numbered in the render's callouts list` : "no callouts"}.`,
      );
    const earlier = edited.get(n);
    if (earlier)
      throw new EditError(`${earlier} and ${label} both change callout ${n}. Make it one edit.`);
    edited.set(n, label);
    const info = list[n - 1];

    if (e.remove) {
      if (
        e.at !== undefined ||
        e.step !== undefined ||
        e.until !== undefined ||
        e.hold !== undefined ||
        e.box ||
        e.text !== undefined ||
        e.style ||
        e.side
      ) {
        throw new EditError(`${label} removes callout ${n}, so it takes nothing else.`);
      }
      Object.assign(info, { edit: label, removed: true });
      drop.add(span.start);
      for (const t of span.tracks) drop.add(t);
      if (span.off) drop.add(span.off);
      continue;
    }
    if (
      e.at === undefined &&
      e.step === undefined &&
      e.until === undefined &&
      e.hold === undefined &&
      !e.box &&
      e.text === undefined &&
      !e.style &&
      !e.side
    ) {
      throw new EditError(
        `${label} names callout ${n} but changes nothing: give text, style, side, at, step, until, hold or box, or remove: true.`,
      );
    }
    const start = ctx.start(e, label) ?? span.start.t;
    const given = ctx.stop(e, start, label);
    // Without an end of its own it still goes where it did: at its calloutOff, or with the take.
    const stop = given ?? span.end;
    if (stop <= start)
      throw new EditError(
        `${label} moves callout ${n} to come on at ${ctx.secs(start)}, after it goes off at ${ctx.secs(stop)}. Give until as well.`,
      );
    const text = e.text !== undefined ? words(e.text, label) : span.start.text;
    const { style: _style, side: _side, ...rest } = span.start;
    const event: CalloutEvent = { ...rest, t: start, text, ...looks(e, span.start) };
    replace.set(span.start, event);
    if (given !== undefined) {
      if (span.off) replace.set(span.off, { ...span.off, t: stop });
      else add.push({ type: "calloutOff", t: stop, id: span.start.id });
    }
    let moves: { box?: PageBox; element?: string } = {};
    if (e.box) {
      // Onto another element or box: the moves of the one it pointed at go.
      for (const t of span.tracks) drop.add(t);
      const on = follow(e.box, span.start.id, start, stop, label);
      add.push(...on.tracks);
      moves = { box: on.box, ...(on.element ? { element: on.element } : {}) };
    }
    // Its side is now the edit's, or none.
    delete info.side;
    Object.assign(info, {
      edit: label,
      at: ctx.videoTime(start),
      until: ctx.videoTime(stop),
      text,
      style: styleOf(event),
      ...(event.side ? { side: event.side } : {}),
      ...moves,
    });
  }
  return { list: [...list, ...added], changes, byId };
}
