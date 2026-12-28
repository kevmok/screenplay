import type { StageTake } from "../schema/take.js";
import type { RecordedEvent, RecordingManifest, Rect } from "../types.js";
import type { CausalSignal, DirectorConfig } from "./signals.js";

export interface CausalLinkDraw {
  start: number;
  end: number;
  from: string;
  to: string;
  fromRect?: Rect;
  toRect?: Rect;
  badge?: string;
}

type Idle = Extract<RecordedEvent, { type: "idle" }>;
type Activity = Pick<RecordingManifest, "frames" | "events">;
export interface DirectorInput {
  take: Pick<StageTake, "surfaces" | "stageEvents"> &
    Partial<Pick<StageTake, "signals" | "director">>;
  signals?: readonly CausalSignal[];
  rules?: DirectorConfig;
  durationMs: number;
  /** Every producer contributes activity, even when its card is off screen. */
  activity?: readonly Activity[];
  masterEvents?: readonly RecordedEvent[];
}

interface Bridge {
  cause: CausalSignal;
  reaction: CausalSignal;
  priority: number;
}

const receiver = (s: CausalSignal) => s.from ?? s.to;
const passive = new Set(["browser.dom", "browser.nav", "browser.response"]);
const compatible = (a: CausalSignal, b: CausalSignal) =>
  !a.correlationId || !b.correlationId || a.correlationId === b.correlationId;

/** Prefer an addressed edge, then a shared request ID, then adjacent actions on different tracks. */
function bridges(signals: CausalSignal[], window: number, pulse: number) {
  const pending = new Map<string, CausalSignal>();
  const requests = new Map<string, CausalSignal>();
  const candidates: Bridge[] = [];
  for (const [i, s] of signals.entries()) {
    const id = receiver(s);
    if (!id) continue;
    if (s.from && s.to) {
      // An explicit bridge is useful even when the destination has no instrumentation.
      const dest = s.to;
      let reaction: CausalSignal | undefined;
      for (let j = i + 1; j < signals.length; j++) {
        const r = signals[j];
        if (!s.correlationId && r.t - s.t > window) break;
        if (receiver(r) !== dest || !compatible(s, r)) continue;
        if (s.correlationId && r.correlationId === s.correlationId) {
          reaction = r;
          break;
        }
        if (r.t - s.t <= window) reaction ??= r;
        if (!s.correlationId) break;
      }
      candidates.push({
        cause: s,
        reaction: reaction ?? { name: s.name, t: s.t, from: dest },
        priority: 3,
      });
      pending.delete(id);
      continue;
    }
    const request = s.correlationId && requests.get(s.correlationId);
    if (request && request.from !== id) {
      candidates.push({ cause: request, reaction: s, priority: 2 });
      requests.delete(s.correlationId!);
      pending.delete(request.from!);
    } else {
      if (s.correlationId && s.from && !request) requests.set(s.correlationId, s);
      let latest: CausalSignal | undefined;
      for (const [source, cause] of pending) {
        if (s.t - cause.t > window) pending.delete(source);
        else if (source !== id && compatible(cause, s) && (!latest || latest.t <= cause.t))
          latest = cause;
      }
      if (latest) {
        candidates.push({ cause: latest, reaction: s, priority: 1 });
        pending.delete(latest.from!);
      }
    }
    if (s.from && !passive.has(s.name)) pending.set(id, s);
  }
  // A busy app can emit several notifications for the same interaction. Never cut away from
  // a known request to follow a speculative pairing that happened while it was in flight.
  const chosen: Bridge[] = [];
  for (const candidate of candidates.sort(
    (a, b) => b.priority - a.priority || a.cause.t - b.cause.t,
  )) {
    if (
      !chosen.some(
        (b) =>
          b.cause.t === candidate.cause.t ||
          (b.cause.t < candidate.reaction.t && candidate.cause.t < b.reaction.t) ||
          (candidate.priority < b.priority &&
            candidate.cause.t >= b.cause.t &&
            candidate.cause.t < Math.max(b.cause.t + pulse, b.reaction.t + pulse * 0.35)),
      )
    )
      chosen.push(candidate);
  }
  return chosen.sort((a, b) => a.cause.t - b.cause.t);
}

// Network signals have no geometry. Pick up the click that sent the request and the
// first visible mutation after its response, without changing the recorded timestamps.
function withRegions(signals: CausalSignal[]) {
  const last = new Map<string, CausalSignal>();
  const next = new Map<string, CausalSignal>();
  const regions = new Map<CausalSignal, Rect>();
  for (const s of signals) {
    if (!s.from) continue;
    if (s.rect) last.set(s.from, s);
    const source = last.get(s.from);
    if (source?.rect && s.t - source.t <= 500) regions.set(s, source.rect);
  }
  for (let i = signals.length - 1; i >= 0; i--) {
    const s = signals[i];
    if (!s.from) continue;
    if (s.name === "browser.dom") next.set(s.from, s);
    const target = next.get(s.from);
    if (
      target?.rect &&
      !s.rect &&
      (s.name === "browser.response" || s.name === "browser.nav") &&
      target.t - s.t <= 400
    )
      regions.set(s, target.rect);
  }
  return regions;
}

/** A quiet interval is a gap in the union, not the sum, of the tracks' busy times. Leave
 * handles around each change and keep explicit waits and camera animations in real time. */
function sharedIdle(input: DirectorInput, signals: CausalSignal[], rules: DirectorConfig): Idle[] {
  if (rules.compressIdle === false) return [];
  const busy: [number, number][] = [
    [0, 0],
    [input.durationMs, input.durationMs],
  ];
  function events(list: readonly RecordedEvent[]) {
    for (const e of list) {
      if (e.type === "idle" || e.type === "loading") {
        busy.push([e.t, e.type === "idle" && e.edit !== undefined ? e.end : e.t], [e.end, e.end]);
      } else if (e.type === "caption") busy.push([e.t, e.t + (e.hold ?? 0)]);
      else busy.push([e.t, e.t + ("duration" in e ? e.duration : 0)]);
    }
  }
  events(input.masterEvents ?? []);
  for (const track of input.activity ?? []) {
    events(track.events);
    // A loading spinner can paint at 60 fps for the entire wait. Ignore its frames
    // only on the track that logged it. Input and signal times still interrupt the wait.
    const loading = track.events.filter((e) => e.type === "loading").sort((a, b) => a.t - b.t);
    let i = 0;
    for (const f of track.frames) {
      while (i < loading.length && loading[i].end < f.t) i++;
      if (i === loading.length || loading[i].t > f.t) busy.push([f.t, f.t]);
    }
  }
  for (const s of signals) busy.push([s.t, s.t]);
  for (const e of input.take.stageEvents) busy.push([e.t, e.t + (e.duration ?? 480)]);
  const idle: Idle[] = [];
  const handle = Math.max(250, rules.transitionMs ?? 320, rules.pulseMs ?? 650);
  let last = 0;
  for (const [start, end] of busy.sort(([a], [b]) => a - b)) {
    if (start > input.durationMs) break;
    if (start - last > Math.max(2 * handle, rules.idleThresholdMs ?? 2400)) {
      idle.push({
        type: "idle",
        reason: "stage idle",
        t: last + handle,
        end: start - handle,
        edit: rules.idleSpeed ?? 8,
      });
    }
    last = Math.max(last, end);
  }
  return idle;
}

/** Compile in source milliseconds. The master render timeline applies these idle edits once,
 * so a seek, freeze or speed change samples all windows and their links at exactly the same t. */
export function planDirectedStage(input: DirectorInput) {
  const { take, durationMs } = input;
  const rules = { ...take.director, ...input.rules };
  const ids = new Set(take.surfaces.map((s) => s.id));
  const signals = (input.signals ?? take.signals ?? [])
    .filter(
      (s) =>
        s.t >= 0 &&
        s.t <= durationMs &&
        (!s.from || ids.has(s.from)) &&
        (!s.to || ids.has(s.to)) &&
        s.from !== s.to,
    )
    .sort((a, b) => a.t - b.t);
  const idle = sharedIdle(input, signals, rules);
  const transition = rules.transitionMs ?? 320;
  const pulse = rules.pulseMs ?? 650;
  const pairs = bridges(signals, rules.causalWindowMs ?? 2400, pulse);
  const regions = withRegions(signals);
  const stageEvents = [...take.stageEvents].sort((a, b) => a.t - b.t);
  // Like a manual layout in an undirected take, a cue holds until the author changes it.
  const manual = stageEvents[0]?.t ?? Infinity;
  const links: CausalLinkDraw[] = [];
  for (const [i, { cause, reaction }] of pairs.entries()) {
    const from = cause.from!,
      to = receiver(reaction)!;
    const next = pairs[i + 1]?.cause.t ?? Infinity;
    const start = cause.t;
    const end = Math.min(
      durationMs - Math.min(transition, (durationMs - reaction.t) * 0.4),
      manual,
      next,
      Math.max(reaction.t + pulse * 0.35, start + pulse),
    );
    if (end <= start) continue;
    const last = links.at(-1);
    if (!last || last.to !== from) {
      const t = last ? Math.max(last.end, start - transition * 2) : 0;
      stageEvents.push({
        t,
        layout: "single",
        surfaces: [from],
        duration: last ? Math.min(transition, start - t) : 0,
      });
    }
    stageEvents.push({
      t: start,
      layout: "split",
      surfaces: [from, to],
      duration: Math.min(transition, (end - start) / 2),
    });
    const label =
      cause.correlationId ??
      reaction.correlationId ??
      (typeof reaction.detail === "string"
        ? reaction.detail
        : typeof cause.detail === "string"
          ? cause.detail
          : undefined);
    links.push({
      start,
      end,
      from,
      to,
      fromRect: regions.get(cause),
      toRect: regions.get(reaction),
      badge: rules.badges === false ? undefined : label?.slice(0, 40),
    });
    if (end < manual && end < next && end < durationMs)
      stageEvents.push({
        t: end,
        layout: "single",
        surfaces: [to],
        focus: to,
        duration: Math.min(transition, durationMs - end),
      });
  }
  return { stageEvents: stageEvents.sort((a, b) => a.t - b.t), links, idle };
}
