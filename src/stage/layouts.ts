import { RenderError } from "../errors.js";
import { clamp, lerp, resolveEasing } from "../motion.js";
import { frameIndexAt } from "../compositor/plan.js";
import { EditContext, seconds } from "../compositor/edit-context.js";
import type { LayoutLog } from "../layout-log.js";
import type { RecordingManifest, ScenarioConfig } from "../types.js";
import type { StageLayoutEvent, StageLayerRect, SurfaceTrack } from "./types.js";

const palette = ["#6254d9", "#087e78", "#c24a22", "#aa3880"];
const capacity = { single: 1, split: 2, "main-pip": 2, grid: 4 };

export function selectSurfaces(tracks: readonly SurfaceTrack[], event: StageLayoutEvent) {
  const ids = tracks.map((s) => s.id);
  const { layout, focus } = event;
  const max = capacity[layout];
  const ordered =
    event.surfaces ??
    (focus && ids.indexOf(focus) >= max ? [focus, ...ids.filter((id) => id !== focus)] : ids).slice(
      0,
      max,
    );
  const unknown = ordered.find((id) => !ids.includes(id));
  if (unknown !== undefined) return { error: `Unknown stage surface "${unknown}".` };
  if (!ordered.length || ordered.length > max || new Set(ordered).size !== ordered.length)
    return { error: `Layout "${layout}" needs 1 to ${max} distinct surfaces.` };
  if (focus !== undefined && !ordered.includes(focus))
    return { error: `Focused surface "${focus}" is outside the layout.` };
  if (layout === "main-pip" && focus) return [focus, ...ordered.filter((id) => id !== focus)];
  return [...ordered];
}

export interface StageSize {
  width: number;
  height: number;
  padding?: number;
  gap?: number;
  radius?: number;
}

/** Slots in output pixels. The compositor contains each window in its slot without stretching. */
export function stageLayout(
  size: StageSize,
  tracks: readonly SurfaceTrack[],
  event: StageLayoutEvent,
): StageLayerRect[] {
  const ids = selectSurfaces(tracks, event);
  if ("error" in ids) throw new RenderError({ message: ids.error });
  const unit = Math.min(size.width, size.height);
  const pad = clamp(size.padding ?? unit * 0.06, 0, unit * 0.2);
  const gap = clamp(size.gap ?? unit * 0.026, 0, unit * 0.15);
  const width = size.width - 2 * pad,
    height = size.height - 2 * pad;
  return ids.map((id, i) => {
    const idx = tracks.findIndex((t) => t.id === id);
    const track = tracks[idx];
    const pip = event.layout === "main-pip" && i === 1;
    const cols = event.layout === "split" || event.layout === "grid" ? 2 : 1;
    const rows = event.layout === "grid" ? 2 : 1;
    const w = pip ? width * 0.32 : (width - (cols - 1) * gap) / cols;
    const h = pip ? height * 0.32 : (height - (rows - 1) * gap) / rows;
    const x = pip ? width - w - gap : (i % cols) * (w + gap);
    const y = pip ? height - h - gap : Math.floor(i / cols) * (h + gap);
    return {
      id,
      dstRect: { x: pad + x, y: pad + y, width: w, height: h },
      opacity: 1,
      dim: event.focus && event.focus !== id ? 0.34 : 0,
      z: pip ? 10 : event.focus === id ? 5 : i,
      radius: (size.radius ?? unit * 0.02) * (pip ? 0.7 : 1),
      shadow: pip ? 1.25 : 1,
      label: track.label ?? id,
      accentColor: track.color ?? palette[idx % palette.length],
    };
  });
}

function hidden(layer: StageLayerRect): StageLayerRect {
  const { x, y, width, height } = layer.dstRect;
  return {
    ...layer,
    opacity: 0,
    shadow: 0,
    dstRect: {
      x: x + width * 0.03,
      y: y + height * 0.03,
      width: width * 0.94,
      height: height * 0.94,
    },
  };
}

function transition(from: StageLayerRect[], to: StageLayerRect[], p: number) {
  if (p === 0) return from;
  if (p === 1) return to;
  const blend = (a: number, b: number) => lerp(a, b, p);
  const ids = new Set([...from, ...to].map((l) => l.id));
  return [...ids].map((id) => {
    const start = from.find((l) => l.id === id);
    const end = to.find((l) => l.id === id);
    const a = start ?? hidden(end!),
      b = end ?? hidden(start!);
    const r = a.dstRect,
      s = b.dstRect;
    return {
      ...b,
      dstRect: {
        x: blend(r.x, s.x),
        y: blend(r.y, s.y),
        width: Math.max(1, blend(r.width, s.width)),
        height: Math.max(1, blend(r.height, s.height)),
      },
      opacity: clamp(blend(a.opacity, b.opacity), 0, 1),
      dim: clamp(blend(a.dim, b.dim), 0, 1),
      z: blend(a.z, b.z),
      radius: Math.max(0, blend(a.radius, b.radius)),
      shadow: Math.max(0, blend(a.shadow, b.shadow)),
    };
  });
}

/** Compile once. A command interrupting a spring starts at the exact pose already on screen. */
export function stageEvaluator(
  size: StageSize,
  tracks: readonly SurfaceTrack[],
  events: readonly StageLayoutEvent[],
  start = 0,
) {
  const initial = stageLayout(size, tracks, {
    t: 0,
    layout: tracks.length === 1 ? "single" : tracks.length === 2 ? "split" : "grid",
  });
  const keys: { t: number; at: (t: number) => StageLayerRect[] }[] = [];
  for (const event of [...events].sort((a, b) => a.t - b.t)) {
    const from = keys.at(-1)?.at(event.t) ?? initial;
    const to = stageLayout(size, tracks, event);
    const ease = resolveEasing(event.easing);
    const duration = event.duration ?? (event.t <= start ? 0 : 480);
    keys.push({
      t: event.t,
      at: (t) =>
        duration && t < event.t + duration
          ? transition(from, to, ease((t - event.t) / duration))
          : to,
    });
  }
  return (t: number) => {
    const key = keys.length && keys[0].t <= t ? keys[frameIndexAt(keys, t)] : undefined;
    return [...(key?.at(t) ?? initial)].sort((a, b) => a.z - b.z);
  };
}

/** Resolve stage edits on the same unedited video clock as captions, before cuts and freezes. */
export function stageEdits(
  events: readonly StageLayoutEvent[],
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  layout: LayoutLog | null,
) {
  const result = [...events];
  let ctx: EditContext | undefined;
  for (const [i, e] of (cfg.edits ?? []).entries()) {
    if (e.layout === undefined) continue;
    if (
      e.at === undefined ||
      Object.keys(e).some((key) => !["layout", "at", "surfaces", "focus"].includes(key))
    )
      throw new RenderError({
        message: `edits[${i}] needs a layout and an at time, with optional surfaces and focus.`,
      });
    ctx ??= new EditContext(manifest, cfg, layout);
    const t = ctx.toSource(seconds(e.at), `edits[${i}]`);
    result.push({ t, layout: e.layout, surfaces: e.surfaces, focus: e.focus });
  }
  return result.sort((a, b) => a.t - b.t);
}
