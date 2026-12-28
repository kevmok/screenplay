import { join } from "node:path";
import { Effect } from "effect";
import { messageOf, RenderError } from "../errors.js";
import { clamp, resolveEasing } from "../motion.js";
import type { LayoutLog } from "../layout-log.js";
import type { RecordedEvent, RecordingManifest, ScenarioConfig } from "../types.js";
import { findChapter } from "../schema/take.js";
import { LIFT_IN, LIFT_OUT, writePlate } from "../runner/lift.js";
import { layerFile, type Box, type FrameInstruction } from "./draw.js";
import { fingerprintPath } from "./cache.js";
import type { ChapteredTake } from "./chapters.js";
import type { Unedited } from "./edits.js";
import { EditContext } from "./edit-context.js";
import type { RedactPlan } from "./redact.js";
import type { Tilt } from "./tilt.js";

export { LIFT_IN, LIFT_OUT };
const ease = resolveEasing("smooth");
type Plate = Extract<RecordedEvent, { type: "lift" }>;
interface Span {
  plate: Plate;
  start: number;
  end: number;
}

/** Both rectangles live on the camera plane, in composition pixels. Source stays
 * fixed so a mask follows the same texels through magnification and parallax. */
export interface LiftDraw {
  file: string;
  source: Box;
  rect: Box;
  progress: number;
  radius: number;
  backdropBlur: number;
  dim: number;
  shadowY: number;
  shadowBlur: number;
  specularPhase?: number;
}

export function liftGeometry(
  { plate, start, end }: Span,
  t: number,
  content: Box,
  unit: number,
  tilt?: Tilt,
): LiftDraw | undefined {
  const rising = ease((Math.min(t, end) - start) / LIFT_IN);
  const progress = rising * (1 - ease((t - end) / LIFT_OUT));
  if (progress <= 0) return;
  const r = plate.rect;
  const source = {
    x: content.x + r.x * unit,
    y: content.y + r.y * unit,
    w: r.width * unit,
    h: r.height * unit,
  };
  const scale = 1 + (plate.scale - 1) * progress;
  const z = plate.elevation * unit * progress;
  const { rx, ry } = tilt ?? { rx: 0, ry: 0 };
  // Ry * Rx applied to (0, 0, -z). The lens and zoom project the whole plane afterwards.
  const dx = -Math.sin(ry) * Math.cos(rx) * z;
  const dy = Math.sin(rx) * z;
  return {
    file: plate.file,
    source,
    rect: {
      x: source.x + (source.w * (1 - scale)) / 2 + dx,
      y: source.y + (source.h * (1 - scale)) / 2 + dy,
      w: source.w * scale,
      h: source.h * scale,
    },
    progress,
    radius: plate.radius * unit * scale,
    backdropBlur: plate.backdropBlur * unit * progress,
    dim: plate.dim * progress,
    shadowY: z * 0.32,
    shadowBlur: z * 0.65,
    ...(plate.specular && { specularPhase: clamp((t - start) / 1050, 0, 1) }),
  };
}

/** The ordinary edit parser would interpret a lift with no zoom target as an added zoom. */
export function withoutLifts(cfg: ScenarioConfig): ScenarioConfig {
  return cfg.edits?.some((e) => e.lift) ? { ...cfg, edits: cfg.edits.filter((e) => !e.lift) } : cfg;
}

export function chapterLifts(
  take: ChapteredTake,
  cfg: ScenarioConfig,
  chapter: number,
  clock: Unedited,
): Unedited {
  const edits = cfg.edits?.filter((e) => {
    if (!e.lift) return false;
    const i = e.chapter === undefined ? undefined : findChapter(take.take.chapters, e.chapter);
    if (i === undefined || !take.chapters.some((c) => c.index === i + 1))
      throw new RenderError({
        message: "A lift edit in a chaptered take needs a recorded chapter name or number.",
      });
    return i + 1 === chapter;
  });
  if (!edits?.length) return clock;
  return { ...clock, cfg: { ...clock.cfg, edits: [...(clock.cfg.edits ?? []), ...edits] } };
}

export function planLifts(events: RecordedEvent[], clock: Unedited, layout: LayoutLog | null) {
  const spans: Span[] = [];
  for (const e of events) {
    if (e.type !== "lift" && e.type !== "unlift") continue;
    const last = spans.at(-1);
    if (last && last.end === Infinity) last.end = e.t;
    if (e.type === "lift") spans.push({ plate: e, start: e.t, end: Infinity });
  }
  let ctx: EditContext | undefined;
  for (const [i, e] of (clock.cfg.edits ?? []).entries()) {
    if (!e.lift) continue;
    const label = `edits[${i}]`;
    if (
      Object.keys(e).some(
        (key) =>
          ![
            "lift",
            "at",
            "until",
            "chapter",
            "scale",
            "dim",
            "elevation",
            "backdropBlur",
            "specular",
          ].includes(key),
      )
    )
      throw new RenderError({
        message: `${label} mixes a lift with another edit. Give each its own edit.`,
      });
    ctx ??= new EditContext(clock.manifest, clock.cfg, layout);
    const start = ctx.start(e, label);
    const end = start === undefined ? undefined : ctx.stop(e, start, label);
    if (start === undefined || end === undefined)
      throw new RenderError({ message: `${label} needs at and until for the lift.` });
    const matches = spans.filter((s) => s.start < end && s.end > start);
    const span = matches.length === 1 ? matches[0] : spans.length === 1 ? spans[0] : undefined;
    if (!span)
      throw new RenderError({
        message: `${label} needs one recorded plate. Select a span covering one s.lift() call.`,
      });
    span.start = start;
    span.end = end;
    for (const key of ["scale", "dim", "elevation", "backdropBlur", "specular"] as const) {
      if (e[key] !== undefined) span.plate = { ...span.plate, [key]: e[key] };
    }
  }
  return spans;
}

/** Smooth 3D showcase orbit while a lifted plate is elevated, so centered dialogs
 * still show perspective tilt and Z-axis parallax when `frame.tilt` is enabled. */
export function liftTiltBias(
  spans: readonly Span[],
  t: number,
): { x: number; y: number } | undefined {
  let span: Span | undefined;
  for (const candidate of spans) if (candidate.start <= t) span = candidate;
  if (!span) return;
  const rising = ease((Math.min(t, span.end) - span.start) / LIFT_IN);
  const progress = rising * (1 - ease((t - span.end) / LIFT_OUT));
  if (progress <= 0) return;
  const hold = Number.isFinite(span.end) ? Math.max(1200, span.end - span.start) : 2400;
  const phase = clamp((t - span.start) / hold, 0, 1);
  return {
    x: -Math.cos(phase * Math.PI) * 0.95 * progress,
    y: -0.55 * progress,
  };
}

/** Resolve after addTilt, on the same source clock as the page and its redactions. */
export function applyLift(
  frame: FrameInstruction,
  spans: Span[],
  t: number,
  content: Box,
  unit: number,
  redactions: RedactPlan,
) {
  let span: Span | undefined;
  for (const candidate of spans) if (candidate.start <= t) span = candidate;
  if (!span) return;
  const lift = liftGeometry(span, t, content, unit, frame.cam.tilt);
  if (!lift) return;
  frame.lift = lift;
  if (!redactions.count) return;
  // A tracked element may have moved since the plate froze. Include its original
  // position too while its rule is active, even on a page that hasn't repainted.
  const src = lift.source;
  for (const r of redactions.at(span.plate.t, t)) {
    const x = content.x + r.x * unit,
      y = content.y + r.y * unit;
    const w = r.width * unit,
      h = r.height * unit;
    if (x >= src.x + src.w || y >= src.y + src.h || x + w <= src.x || y + h <= src.y) continue;
    if (frame.redact?.some((b) => b.x === x && b.y === y && b.w === w && b.h === h)) continue;
    (frame.redact ??= []).push({ x, y, w, h, style: r.style, amount: r.amount * unit });
  }
}

export const materializeLifts = (dir: string, manifest: RecordingManifest) =>
  Effect.try({
    try: () => {
      for (const e of manifest.events) {
        if (e.type !== "lift" || e.png === undefined) continue;
        const png = Buffer.from(e.png, "base64");
        if (png.length < 8 || png.readBigUInt64BE() !== 0x89504e470d0a1a0an)
          throw new RenderError({ message: `Invalid PNG for ${e.file}.` });
        writePlate(dir, e.file, png);
      }
    },
    catch: (cause) =>
      new RenderError({
        message: `Could not prepare the lifted plates. ${messageOf(cause)}`,
        cause,
      }),
  });

/** Include the texture contents in segment and full-take cache keys. */
export function liftFingerprint(
  framesDir: string,
  frames: readonly FrameInstruction[],
  memo: Map<string, string>,
) {
  const seen = new Set<string>();
  for (const f of frames) {
    if (f.lift) seen.add(layerFile(f));
    if (f.fade?.from.lift) seen.add(layerFile(f.fade.from));
  }
  return [...seen].map((file) => fingerprintPath(join(framesDir, file), memo)).join();
}
