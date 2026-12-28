/**
 * Shared multi-modal step compiler for non-video screenplay outputs:
 * interactive HTML tours, annotated Markdown/MDX guides, and `<screenplay-player>`.
 *
 * Every exported step still passes through `planRedactions` and `redactStill` before leaving
 * memory, and fails closed if a take contains redactions that cannot be safely applied.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Effect, Predicate, Schema } from "effect";
import type { Types } from "effect";
import { resolveConfig, resolveVoiceover } from "../config.js";
import { RenderError, messageOf } from "../errors.js";
import {
  drawnBox,
  readLayoutLog,
  snapshotAt,
  type LayoutElement,
  type LayoutLog,
} from "../layout-log.js";
import { openChapters, type ChapteredTake } from "../compositor/chapters.js";
import { nativeCanvas } from "../compositor/canvas.js";
import { calloutsAt, planCallouts } from "../compositor/callouts.js";
import { frameIndexAt, recordingSegments, stepTile } from "../compositor/plan.js";
import { planRedactions, type RedactRect } from "../compositor/redact.js";
import { redactStill } from "../compositor/redact-pixels.js";
import { cachedSpeech, spokenLines, type VoiceClips } from "../compositor/voiceover.js";
import { decodeManifest, Rect } from "../schema/manifest.js";
import type {
  PageBox,
  RecordedEvent,
  RecordingManifest,
  ScenarioConfig,
  UserScenarioConfig,
} from "../types.js";

// ---------------------------------------------------------------------------
// Public schemas & types
// ---------------------------------------------------------------------------

export const TourChapter = Schema.Struct({
  index: Schema.Finite,
  name: Schema.String,
  /** Start time in ms on the compiled take clock. */
  startMs: Schema.Finite,
  /** First 1-based step index belonging to this chapter. */
  firstStep: Schema.Finite,
});
export type TourChapter = Types.DeepMutable<typeof TourChapter.Type>;

export const TourStepTarget = Schema.Struct({
  role: Schema.String,
  name: Schema.String,
  nth: Schema.optional(Schema.Finite),
  box: Rect,
});
export type TourStepTarget = Types.DeepMutable<typeof TourStepTarget.Type>;

export const TourStepHotspot = Schema.Struct({
  /** Click point in viewport CSS pixels. */
  x: Schema.Finite,
  y: Schema.Finite,
  /** Bounding box in viewport CSS pixels (matched layout element `drawnBox`, callout rect, or click box). */
  box: Rect,
  /** Normalized percentages (0..100) relative to the viewport, for responsive HTML overlays. */
  leftPct: Schema.Finite,
  topPct: Schema.Finite,
  widthPct: Schema.Finite,
  heightPct: Schema.Finite,
  /** Where the hotspot geometry came from. */
  source: Schema.Literals(["layout", "callout", "click"]),
});
export type TourStepHotspot = Types.DeepMutable<typeof TourStepHotspot.Type>;

export const TourStepVoiceover = Schema.Struct({
  /** File path or relative asset path (format-specific exporters rewrite when copying sidecars). */
  file: Schema.String,
  durationMs: Schema.Finite,
  text: Schema.optional(Schema.String),
});
export type TourStepVoiceover = Types.DeepMutable<typeof TourStepVoiceover.Type>;

export const TourStep = Schema.Struct({
  /** 1-based step number. */
  index: Schema.Finite,
  /** Step title suitable for headings, tooltips and progress UI. */
  title: Schema.String,
  /** Optional raw recorded action verb (e.g. "click", "type", "goto"). */
  action: Schema.optional(Schema.String),
  /** Optional recorded step detail. */
  detail: Schema.optional(Schema.String),
  /** Timestamp in ms on the joined take clock. */
  t: Schema.Finite,
  /** Timestamp in ms on the step's source chapter manifest clock. */
  sourceT: Schema.Finite,
  /** Estimated step duration in ms until the next step or end of take. */
  durationMs: Schema.Finite,
  /** Chapter info when compiled from a chaptered take. */
  chapter: Schema.optional(
    Schema.Struct({
      index: Schema.Finite,
      name: Schema.String,
    }),
  ),
  /** Active page URL at this step, if recorded. */
  url: Schema.optional(Schema.String),
  /** Exact target element matched from `layout.jsonl` when available. */
  target: Schema.optional(TourStepTarget),
  /** Hotspot box + click point in CSS px and viewport percentages. */
  hotspot: Schema.optional(TourStepHotspot),
  /** Active caption text at this step, if any. */
  caption: Schema.optional(Schema.String),
  /** Active callout label text at this step, if any. */
  callout: Schema.optional(Schema.String),
  /** Synthesized accessible alt text from target role/name or step context. */
  alt: Schema.String,
  /** Optional cached voiceover clip matching this step's caption or `say` line. */
  voiceover: Schema.optional(TourStepVoiceover),
  /** Number of redaction boxes applied to this step's still image. */
  redactedCount: Schema.Finite,
});
export type TourStep = Types.DeepMutable<typeof TourStep.Type>;

export const TourDocument = Schema.Struct({
  version: Schema.Literal(1),
  title: Schema.String,
  durationMs: Schema.Finite,
  viewport: Schema.Struct({
    width: Schema.Finite,
    height: Schema.Finite,
  }),
  chapters: Schema.mutable(Schema.Array(TourChapter)),
  steps: Schema.mutable(Schema.Array(TourStep)),
});
export type TourDocument = Types.DeepMutable<typeof TourDocument.Type>;

export interface CompiledStep {
  step: TourStep;
  /** Absolute path to the source frame on disk. */
  framePath: string;
  /** Frame size in source pixels (if known from manifest). */
  frameSize: { width: number; height: number };
  /** Redaction boxes (page CSS px) that MUST be applied before exposing pixels. */
  redactRects: RedactRect[];
  /** Absolute path to cached voiceover clip, if present. */
  voiceoverPath?: string;
}

export interface CompiledTour {
  title: string;
  recordingDir: string;
  durationMs: number;
  viewport: { width: number; height: number };
  frameSize: { width: number; height: number };
  config: ScenarioConfig;
  chapters: TourChapter[];
  steps: CompiledStep[];
  /** Combined caption/transcript cues on the joined take clock. */
  captions: { start: number; end: number; text: string }[];
  /** Combined callout spans on the joined take clock. */
  callouts: { start: number; end: number; text: string; rect?: PageBox }[];
  /** Whether the take was recorded in chapters. */
  chaptered: boolean;
}

export interface CompileStepsOptions {
  recordingDir: string;
  config?: UserScenarioConfig;
  resetLook?: boolean;
  title?: string;
}

export type ImageEncoding = "webp" | "jpeg" | "png";

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Events that describe overlays/bookkeeping rather than standalone user actions. */
const SKIP_STEP_NAMES = new Set([
  "zoom",
  "zoomOut",
  "autoZoomOff",
  "autoZoomOn",
  "caption",
  "say",
  "sound",
  "spotlight",
  "spotlightOff",
  "callout",
  "calloutOff",
  "redact",
  "unredact",
  "chapter",
  "ready",
  "mark",
]);

/** Step verbs whose visual frame is best captured just before the click fires. */
const CLICK_VERBS = new Set(["click", "right-click", "dblclick"]);

const CLICK_FALLBACK_SIZE = 44;

const round2 = (n: number) => Math.round(n * 100) / 100;

const clampPct = (v: number) => round2(Math.max(0, Math.min(100, v)));

function normalizeHotspot(
  x: number,
  y: number,
  box: PageBox,
  vw: number,
  vh: number,
  source: TourStepHotspot["source"],
): TourStepHotspot {
  const bx = Math.max(0, Math.min(vw, box.x));
  const by = Math.max(0, Math.min(vh, box.y));
  const bw = Math.max(1, Math.min(vw - bx, box.width));
  const bh = Math.max(1, Math.min(vh - by, box.height));
  return {
    x: round2(x),
    y: round2(y),
    box: { x: round2(bx), y: round2(by), width: round2(bw), height: round2(bh) },
    leftPct: clampPct((bx / vw) * 100),
    topPct: clampPct((by / vh) * 100),
    widthPct: clampPct((bw / vw) * 100),
    heightPct: clampPct((bh / vh) * 100),
    source,
  };
}

function humanizeTitle(name: string, detail?: string, target?: TourStepTarget): string {
  const verb = name.trim();
  const label = target?.name?.trim() || detail?.trim() || "";
  if (verb === "click") return label ? `Click ${label}` : "Click element";
  if (verb === "right-click") return label ? `Right-click ${label}` : "Right-click element";
  if (verb === "dblclick") return label ? `Double-click ${label}` : "Double-click element";
  if (verb === "type") return detail ? `Type ${detail}` : "Type text";
  if (verb === "press") return detail ? `Press ${detail}` : "Press key";
  if (verb === "goto") return detail ? `Open ${detail}` : "Navigate";
  if (verb === "select") return detail ? `Select ${detail}` : "Select option";
  if (verb === "upload") return detail ? `Upload ${detail}` : "Upload file";
  if (verb === "drag") return detail ? `Drag ${detail}` : "Drag element";
  if (verb === "scroll" || verb === "scrollTo") return detail ? `Scroll to ${detail}` : "Scroll";
  if (verb === "waitFor" || verb === "wait-for") return detail ? `Wait for ${detail}` : "Wait";
  if (verb === "menu") return detail ? `Choose ${detail}` : "Choose menu item";
  if (verb === "move") return label ? `Hover ${label}` : "Hover element";
  if (verb === "setValue") return detail ? `Set value ${detail}` : "Set value";
  if (verb === "setRange") return detail ? `Set range ${detail}` : "Adjust slider";
  if (verb === "selectAll") return label ? `Select all in ${label}` : "Select all";
  const cap = verb ? verb[0].toUpperCase() + verb.slice(1) : "Step";
  return detail ? `${cap} ${detail}` : cap;
}

export function synthesizeAltText(step: {
  action?: string;
  title: string;
  target?: TourStepTarget;
  caption?: string;
  callout?: string;
}): string {
  if (step.target) {
    const verb =
      step.action === "right-click"
        ? "Right-click"
        : step.action === "dblclick"
          ? "Double-click"
          : step.action === "move"
            ? "Hover"
            : "Click";
    const name = step.target.name.trim();
    const base = name ? `${verb} ${step.target.role} "${name}"` : `${verb} ${step.target.role}`;
    return step.caption ? `${base}: ${step.caption}` : base;
  }
  if (step.caption) return `${step.title} — ${step.caption}`;
  if (step.callout) return `${step.title} — ${step.callout}`;
  return step.title;
}

function pointInBox(x: number, y: number, b: PageBox, slack = 4): boolean {
  return (
    x >= b.x - slack &&
    x <= b.x + b.width + slack &&
    y >= b.y - slack &&
    y <= b.y + b.height + slack
  );
}

/** Prefer the smallest interactive element whose drawn box contains the click point. */
const SKIP_WRAPPER_ROLES = new Set(["document", "generic", "main", "region", "application"]);

function matchElementAtPoint(
  layout: LayoutLog | null,
  t: number,
  x: number,
  y: number,
): LayoutElement | null {
  if (!layout) return null;
  const snap = snapshotAt(layout, t);
  if (!snap) return null;
  const hits = snap.elements.filter((el) => pointInBox(x, y, drawnBox(el)));
  if (!hits.length) return null;
  const nonWrapper = hits.filter((el) => !SKIP_WRAPPER_ROLES.has(el.role));
  const pool = nonWrapper.length ? nonWrapper : hits;
  pool.sort((a, b) => {
    const ba = drawnBox(a);
    const bb = drawnBox(b);
    return ba.width * ba.height - bb.width * bb.height;
  });
  return pool[0];
}

function lastUrlAt(events: RecordedEvent[], t: number): string | undefined {
  let found: string | undefined;
  for (const e of events) {
    if (e.t > t) break;
    if (e.type === "url") found = e.url;
  }
  return found;
}

function activeCaptionAt(events: RecordedEvent[], t: number, prevT: number): string | undefined {
  // Prefer a caption started during this step window; otherwise keep the last non-cleared caption.
  let inWindow: string | undefined;
  let active: string | undefined;
  for (const e of events) {
    if (e.type !== "caption") continue;
    if (e.t > t + 150) break;
    if (e.t > prevT && e.t <= t + 150 && e.text) inWindow = e.text;
    active = e.text ?? undefined;
  }
  return inWindow ?? active;
}

function activeSayAt(
  events: RecordedEvent[],
  t: number,
  prevT: number,
): { text: string; t: number } | undefined {
  let found: { text: string; t: number } | undefined;
  for (const e of events) {
    if (e.type !== "say") continue;
    if (e.t > t + 150) break;
    if (e.t > prevT && e.t <= t + 150 && e.text.trim()) found = { text: e.text.trim(), t: e.t };
  }
  return found;
}

function findClickInWindow(
  events: RecordedEvent[],
  prevT: number,
  stepT: number,
): Extract<RecordedEvent, { type: "mousedown" }> | undefined {
  let found: Extract<RecordedEvent, { type: "mousedown" }> | undefined;
  for (const e of events) {
    if (e.type !== "mousedown") continue;
    if (e.t > stepT + 50) break;
    if (e.t >= prevT - 50) found = e;
  }
  return found;
}

function collectCaptions(
  events: RecordedEvent[],
  duration: number,
  offsetMs: number,
): { start: number; end: number; text: string }[] {
  const out: { start: number; end: number; text: string }[] = [];
  const caps = events.filter(
    (e): e is Extract<RecordedEvent, { type: "caption" }> => e.type === "caption",
  );
  for (let i = 0; i < caps.length; i++) {
    const c = caps[i];
    if (!c.text?.trim()) continue;
    const next = caps[i + 1];
    const words = c.text.trim().split(/\s+/).length;
    const hold = c.hold ?? Math.max(1800, Math.min(8000, 900 + words * 320));
    const end = Math.min(duration, c.t + hold, next ? next.t : duration);
    if (end > c.t) {
      out.push({
        start: Math.round(offsetMs + c.t),
        end: Math.round(offsetMs + Math.max(c.t + 1, end)),
        text: c.text.trim(),
      });
    }
  }
  return out;
}

function collectCalloutSpans(
  events: RecordedEvent[],
  cfg: ScenarioConfig,
  duration: number,
  offsetMs: number,
): { start: number; end: number; text: string; rect?: PageBox }[] {
  return planCallouts(events, cfg).map((s) => ({
    start: Math.round(offsetMs + s.start),
    end: Math.round(offsetMs + Math.min(duration, Number.isFinite(s.end) ? s.end : duration)),
    text: s.text,
    ...(s.samples[0]?.rect ? { rect: s.samples[0].rect } : {}),
  }));
}

/**
 * Verify that non-video export never bypasses or drops active redactions (fail closed).
 */
function assertSafeRedactions(
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  recordingDir: string,
  shownTimes: number[],
): Effect.Effect<void, RenderError> {
  const redactEvents = manifest.events.filter((e) => e.type === "redact");
  if (!redactEvents.length) return Effect.void;
  if (cfg.redact === false) {
    return Effect.fail(
      new RenderError({
        message: `Cannot export non-video output from ${recordingDir} with redact: false because the take contains redaction events. Remove redact: false so sensitive regions stay hidden.`,
        recording: recordingDir,
      }),
    );
  }
  const trackCounts = new Map<string, number>();
  const endTimes = new Map<string, number>();
  for (const e of manifest.events) {
    if (e.type === "track") trackCounts.set(e.id, (trackCounts.get(e.id) ?? 0) + 1);
    else if (e.type === "unredact") {
      endTimes.set(e.id, Math.min(endTimes.get(e.id) ?? Infinity, e.t));
    }
  }
  for (const e of redactEvents) {
    const end = endTimes.get(e.id) ?? Infinity;
    const isActiveAtAnyStep = shownTimes.some((t) => t >= e.t && t <= end);
    if (isActiveAtAnyStep && (trackCounts.get(e.id) ?? 0) === 0) {
      return Effect.fail(
        new RenderError({
          message: `Cannot export ${recordingDir}: redaction "${e.id}" (${e.target}) is active during an exported step but has no recorded track bounds. Re-record the take so redaction coordinates are captured.`,
          recording: recordingDir,
        }),
      );
    }
  }
  return Effect.void;
}

function readManifestFile(file: string, resetLook = false) {
  return Effect.gen(function* () {
    const raw = yield* Effect.try({
      try: (): unknown => JSON.parse(readFileSync(file, "utf8")),
      catch: (cause) =>
        new RenderError({
          message: `${file} is not valid JSON: ${messageOf(cause)}`,
          recording: file,
          cause,
        }),
    });
    if (resetLook && Predicate.isObject(raw)) {
      delete (raw as { renderConfig?: unknown }).renderConfig;
    }
    return yield* decodeManifest(raw, file);
  });
}

function voiceClipFor(
  text: string | undefined,
  clips: VoiceClips | null,
): TourStepVoiceover | undefined {
  if (!text || !clips) return undefined;
  const clip = clips.get(text.trim());
  if (!clip) return undefined;
  return { file: clip.file, durationMs: Math.round(clip.ms), text: text.trim() };
}

function compileUnit(params: {
  manifest: RecordingManifest;
  cfg: ScenarioConfig;
  layout: LayoutLog | null;
  framesDir: string;
  recordingDir: string;
  offsetMs: number;
  startIndex: number;
  chapter?: { index: number; name: string };
  clips: VoiceClips | null;
}): Effect.Effect<CompiledStep[], RenderError> {
  return Effect.gen(function* () {
    const { manifest, cfg, layout, framesDir, recordingDir, offsetMs, startIndex, chapter, clips } =
      params;
    if (!manifest.frames.length) return [];
    const sorted = [...manifest.events].sort((a, b) => a.t - b.t);
    const segments = recordingSegments(sorted, manifest.duration);
    const inSegment = (t: number) => segments.some(([a, b]) => t >= a && t <= b);

    const hidden = planRedactions(manifest, cfg, layout);
    const calloutSpans = planCallouts(sorted, cfg);
    const vw = manifest.viewport.width;
    const vh = manifest.viewport.height;

    // Primary candidates: recorded `step` events inside recording segments.
    let rawSteps = sorted.filter(
      (e): e is Extract<RecordedEvent, { type: "step" }> =>
        e.type === "step" && !SKIP_STEP_NAMES.has(e.name) && inSegment(e.t),
    );

    // Fallback: if a take has no `step` events, build steps from `mousedown` / `caption` / `url`.
    type Candidate = {
      t: number;
      name: string;
      detail?: string;
      forcedClick?: Extract<RecordedEvent, { type: "mousedown" }>;
    };
    let candidates: Candidate[];
    if (rawSteps.length) {
      candidates = rawSteps.map((e) => ({ t: e.t, name: e.name, detail: e.detail }));
    } else {
      const clicks = sorted.filter(
        (e): e is Extract<RecordedEvent, { type: "mousedown" }> =>
          e.type === "mousedown" && inSegment(e.t),
      );
      if (clicks.length) {
        candidates = clicks.map((c) => ({ t: c.t, name: "click", forcedClick: c }));
      } else {
        const captions = sorted.filter(
          (e): e is Extract<RecordedEvent, { type: "caption" }> =>
            e.type === "caption" && !!e.text?.trim() && inSegment(e.t),
        );
        candidates = captions.length
          ? captions.map((c) => ({ t: c.t, name: "caption", detail: c.text ?? undefined }))
          : [{ t: segments[0]?.[0] ?? manifest.frames[0].t, name: "overview" }];
      }
    }

    const shownTimes: number[] = [];
    const compiled: CompiledStep[] = [];
    let prevT = -Infinity;

    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      const nextCand = candidates[i + 1];
      const click =
        cand.forcedClick ??
        (CLICK_VERBS.has(cand.name) ? findClickInWindow(sorted, prevT, cand.t) : undefined);

      // Show the pre-click frame when a click hotspot is present so the target stays visible.
      const tileAt = click ? Math.max(0, click.t - 50) : cand.t;
      const { frame, rects } = stepTile(manifest, hidden, tileAt);
      shownTimes.push(tileAt);

      const framePath = join(framesDir, frame.file);
      let target: TourStepTarget | undefined;
      let hotspot: TourStepHotspot | undefined;

      if (click) {
        const el = matchElementAtPoint(layout, click.t, click.x, click.y);
        if (el) {
          const box = drawnBox(el);
          target = {
            role: el.role,
            name: el.name,
            ...(el.nth !== undefined ? { nth: el.nth } : {}),
            box,
          };
          hotspot = normalizeHotspot(click.x, click.y, box, vw, vh, "layout");
        } else {
          const half = CLICK_FALLBACK_SIZE / 2;
          hotspot = normalizeHotspot(
            click.x,
            click.y,
            {
              x: click.x - half,
              y: click.y - half,
              width: CLICK_FALLBACK_SIZE,
              height: CLICK_FALLBACK_SIZE,
            },
            vw,
            vh,
            "click",
          );
        }
      }

      const activeCallouts = calloutsAt(calloutSpans, frame.t, tileAt);
      const callout = activeCallouts.at(-1);
      if (!hotspot && callout) {
        hotspot = normalizeHotspot(
          callout.rect.x + callout.rect.width / 2,
          callout.rect.y + callout.rect.height / 2,
          callout.rect,
          vw,
          vh,
          "callout",
        );
      }

      const caption = activeCaptionAt(sorted, cand.t, prevT);
      const say = activeSayAt(sorted, cand.t, prevT);
      const voClip = voiceClipFor(say?.text, clips) ?? voiceClipFor(caption, clips);
      const title =
        cand.name === "overview"
          ? "Overview"
          : cand.name === "caption" && cand.detail
            ? cand.detail
            : humanizeTitle(cand.name, cand.detail, target);
      const action = cand.name === "overview" || cand.name === "caption" ? undefined : cand.name;
      const url = lastUrlAt(sorted, cand.t);
      const durationMs = Math.max(
        500,
        Math.round((nextCand ? nextCand.t : manifest.duration) - cand.t),
      );
      const alt = synthesizeAltText({
        action,
        title,
        target,
        caption,
        callout: callout?.span.text,
      });

      compiled.push({
        step: {
          index: startIndex + i,
          title,
          ...(action ? { action } : {}),
          ...(cand.detail ? { detail: cand.detail } : {}),
          t: Math.round(offsetMs + cand.t),
          sourceT: Math.round(cand.t),
          durationMs,
          ...(chapter ? { chapter } : {}),
          ...(url ? { url } : {}),
          ...(target ? { target } : {}),
          ...(hotspot ? { hotspot } : {}),
          ...(caption ? { caption } : {}),
          ...(callout ? { callout: callout.span.text } : {}),
          alt,
          ...(voClip ? { voiceover: voClip } : {}),
          redactedCount: rects.length,
        },
        framePath,
        frameSize: manifest.frameSize,
        redactRects: rects,
        ...(voClip ? { voiceoverPath: voClip.file } : {}),
      });

      prevT = cand.t;
    }

    yield* assertSafeRedactions(manifest, cfg, recordingDir, shownTimes);

    // Sanity check: ensure fallback frame index exists for every compiled step.
    if (!compiled.length) {
      const f = manifest.frames[frameIndexAt(manifest.frames, 0)];
      if (f) {
        const { rects } = stepTile(manifest, hidden, f.t);
        compiled.push({
          step: {
            index: startIndex,
            title: "Overview",
            t: Math.round(offsetMs + f.t),
            sourceT: Math.round(f.t),
            durationMs: Math.max(500, Math.round(manifest.duration)),
            ...(chapter ? { chapter } : {}),
            alt: "Overview",
            redactedCount: rects.length,
          },
          framePath: join(framesDir, f.file),
          frameSize: manifest.frameSize,
          redactRects: rects,
        });
      }
    }

    return compiled;
  });
}

function findCachedVoiceClips(
  manifests: { events: RecordedEvent[] }[],
  cfg: ScenarioConfig,
  recordingDir: string,
): VoiceClips | null {
  const existing = cachedSpeech(manifests, cfg, recordingDir);
  if (existing) return existing;
  // Also tolerate partial caches when only some clips are on disk.
  const vo = resolveVoiceover(cfg.voiceover);
  if (!vo) return null;
  const lines = new Set(manifests.flatMap((m) => spokenLines(m.events, vo).map((l) => l.text)));
  if (!lines.size) return null;
  return null;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Compile a recorded take (single or chaptered) into a typed, redacted step sequence
 * shared by the HTML tour, Markdown/MDX guide, and `<screenplay-player>` exporters.
 */
export const compileSteps = Effect.fn("exporters.compileSteps")(function* (
  opts: CompileStepsOptions,
): Effect.fn.Return<CompiledTour, RenderError> {
  const recordingDir = resolve(opts.recordingDir);
  const chaptered: ChapteredTake | undefined = yield* openChapters(recordingDir, opts.resetLook);

  if (chaptered) {
    const cfg = resolveConfig(
      chaptered.take.config,
      opts.resetLook ? undefined : chaptered.take.renderConfig,
      opts.config,
    );
    const clips = findCachedVoiceClips(
      chaptered.chapters.map((c) => c.manifest),
      cfg,
      recordingDir,
    );
    const steps: CompiledStep[] = [];
    const chapters: TourChapter[] = [];
    const captions: CompiledTour["captions"] = [];
    const callouts: CompiledTour["callouts"] = [];
    let offsetMs = 0;

    for (const ch of chaptered.chapters) {
      if (!ch.manifest.frames.length) continue;
      const firstStep = steps.length + 1;
      const chSteps = yield* compileUnit({
        manifest: ch.manifest,
        cfg,
        layout: ch.layout,
        framesDir: join(recordingDir, ch.rel, "frames"),
        recordingDir,
        offsetMs,
        startIndex: firstStep,
        chapter: { index: ch.index, name: ch.name },
        clips,
      });
      chapters.push({
        index: ch.index,
        name: ch.name,
        startMs: Math.round(offsetMs),
        firstStep,
      });
      steps.push(...chSteps);
      captions.push(...collectCaptions(ch.manifest.events, ch.manifest.duration, offsetMs));
      callouts.push(
        ...collectCalloutSpans(ch.manifest.events, cfg, ch.manifest.duration, offsetMs),
      );
      offsetMs += ch.manifest.duration;
    }

    const first = chaptered.chapters[0].manifest;
    return {
      title: opts.title ?? cfg.name ?? chaptered.take.name ?? basename(recordingDir),
      recordingDir,
      durationMs: Math.round(offsetMs),
      viewport: { width: first.viewport.width, height: first.viewport.height },
      frameSize: first.frameSize,
      config: cfg,
      chapters,
      steps,
      captions,
      callouts,
      chaptered: true,
    };
  }

  const manifestPath = join(recordingDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    return yield* new RenderError({
      message: `No manifest.json in ${recordingDir}`,
      recording: recordingDir,
    });
  }
  const manifest = yield* readManifestFile(manifestPath, opts.resetLook);
  if (!manifest.frames.length) {
    return yield* new RenderError({
      message: `Recording ${recordingDir} has no frames to export.`,
      recording: recordingDir,
    });
  }
  const cfg = resolveConfig(
    manifest.config,
    opts.resetLook ? undefined : manifest.renderConfig,
    opts.config,
  );
  const layout = yield* readLayoutLog(recordingDir);
  const clips = findCachedVoiceClips([manifest], cfg, recordingDir);
  const steps = yield* compileUnit({
    manifest,
    cfg,
    layout,
    framesDir: join(recordingDir, "frames"),
    recordingDir,
    offsetMs: 0,
    startIndex: 1,
    clips,
  });

  return {
    title: opts.title ?? cfg.name ?? basename(recordingDir),
    recordingDir,
    durationMs: Math.round(manifest.duration),
    viewport: { width: manifest.viewport.width, height: manifest.viewport.height },
    frameSize: manifest.frameSize,
    config: cfg,
    chapters: [],
    steps,
    captions: collectCaptions(manifest.events, manifest.duration, 0),
    callouts: collectCalloutSpans(manifest.events, cfg, manifest.duration, 0),
    chaptered: false,
  };
});

/** Build the JSON-serializable `TourDocument` from a `CompiledTour`. */
export function toTourDocument(tour: CompiledTour): TourDocument {
  return {
    version: 1,
    title: tour.title,
    durationMs: tour.durationMs,
    viewport: { ...tour.viewport },
    chapters: tour.chapters.map((c) => ({ ...c })),
    steps: tour.steps.map((s) => ({ ...s.step })),
  };
}

/**
 * Render one step's frame image with `redactStill` applied (fail closed on missing frame or
 * canvas failure whenever redaction boxes exist). Optionally draws an annotation overlay
 * (numbered click ring + callout badge) AFTER redaction so secrets can never leak underneath.
 */
export const renderStepImage = Effect.fnUntraced(function* (
  compiled: CompiledStep,
  viewport: { width: number; height: number },
  opts: {
    encoding?: ImageEncoding;
    quality?: number;
    annotate?: boolean;
    accentColor?: string;
    labelSurface?: string;
    labelText?: string;
  } = {},
): Effect.fn.Return<{ buffer: Buffer; mime: string; ext: string }, RenderError> {
  const encoding = opts.encoding ?? "webp";
  const quality = opts.quality ?? 85;
  const mime = encoding === "png" ? "image/png" : encoding === "jpeg" ? "image/jpeg" : "image/webp";
  const ext = encoding === "jpeg" ? "jpg" : encoding;

  if (!existsSync(compiled.framePath)) {
    return yield* new RenderError({
      message: `Frame image missing for step ${compiled.step.index}: ${compiled.framePath}`,
    });
  }

  const raw = yield* Effect.try({
    try: () => readFileSync(compiled.framePath),
    catch: (cause) =>
      new RenderError({
        message: `Could not read frame image ${compiled.framePath}: ${messageOf(cause)}`,
        cause,
      }),
  });

  const needsCanvas = compiled.redactRects.length > 0 || !!opts.annotate || encoding === "webp";
  if (!needsCanvas) {
    const isJpeg = raw[0] === 0xff && raw[1] === 0xd8;
    const isPng = raw[0] === 0x89 && raw[1] === 0x50;
    if ((encoding === "jpeg" && isJpeg) || (encoding === "png" && isPng)) {
      return { buffer: raw, mime, ext };
    }
  }

  const canvasMod = yield* nativeCanvas;
  const img = new canvasMod.Image();
  yield* Effect.try({
    try: () => {
      img.src = raw;
      if (!(img.width > 0 && img.height > 0)) {
        throw new Error("decoded image has zero dimensions");
      }
    },
    catch: (cause) =>
      new RenderError({
        message: `Could not decode frame image ${compiled.framePath}: ${messageOf(cause)}`,
        cause,
      }),
  });

  const canvas = canvasMod.createCanvas(img.width, img.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);

  // ALWAYS redact BEFORE drawing any annotations so sensitive pixels are hidden first.
  if (compiled.redactRects.length > 0) {
    yield* Effect.try({
      try: () => {
        redactStill(ctx, img, compiled.redactRects, viewport.width, (w, h) =>
          canvasMod.createCanvas(w, h),
        );
      },
      catch: (cause) =>
        new RenderError({
          message: `Failed to redact step ${compiled.step.index} frame: ${messageOf(cause)}`,
          cause,
        }),
    });
  }

  if (opts.annotate) {
    drawStepAnnotation(ctx, img.width, img.height, viewport.width, compiled.step, {
      accent: opts.accentColor ?? "#ffb020",
      surface: opts.labelSurface ?? "rgba(14,14,18,0.88)",
      text: opts.labelText ?? "#ffffff",
    });
  }

  const buffer = yield* Effect.try({
    try: () => {
      if (encoding === "png") return canvas.toBuffer("image/png");
      if (encoding === "jpeg") return canvas.toBuffer("image/jpeg", quality);
      return canvas.toBuffer("image/webp", quality);
    },
    catch: (cause) =>
      new RenderError({
        message: `Could not encode step ${compiled.step.index} image as ${encoding}: ${messageOf(cause)}`,
        cause,
      }),
  });

  return { buffer, mime, ext };
});

function drawStepAnnotation(
  ctx: import("@napi-rs/canvas").SKRSContext2D,
  width: number,
  height: number,
  cssWidth: number,
  step: TourStep,
  colors: { accent: string; surface: string; text: string },
) {
  const k = width / Math.max(1, cssWidth);
  const hs = step.hotspot;
  if (!hs) return;

  const bx = hs.box.x * k;
  const by = hs.box.y * k;
  const bw = hs.box.width * k;
  const bh = hs.box.height * k;
  const cx = hs.x * k;
  const cy = hs.y * k;
  const ringR = Math.max(12 * k, Math.min(24 * k, Math.min(bw, bh) * 0.45));
  const strokeW = Math.max(2, 3 * k);

  ctx.save();
  // Highlight bounding box.
  ctx.strokeStyle = colors.accent;
  ctx.lineWidth = strokeW;
  ctx.fillStyle = "rgba(255,176,32,0.14)";
  ctx.beginPath();
  ctx.roundRect(bx - strokeW, by - strokeW, bw + strokeW * 2, bh + strokeW * 2, 6 * k);
  ctx.fill();
  ctx.stroke();

  // Click ring at hotspot center.
  ctx.beginPath();
  ctx.arc(cx, cy, ringR, 0, Math.PI * 2);
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = strokeW * 1.4;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, ringR, 0, Math.PI * 2);
  ctx.strokeStyle = colors.accent;
  ctx.lineWidth = strokeW;
  ctx.stroke();

  // Numbered badge pinned to top-left corner of the highlight box.
  const badgeR = Math.max(13, 14 * k);
  const badgeX = Math.max(badgeR + 4, Math.min(width - badgeR - 4, bx - badgeR * 0.35));
  const badgeY = Math.max(badgeR + 4, Math.min(height - badgeR - 4, by - badgeR * 0.35));
  ctx.beginPath();
  ctx.arc(badgeX, badgeY, badgeR, 0, Math.PI * 2);
  ctx.fillStyle = colors.accent;
  ctx.fill();
  ctx.lineWidth = Math.max(1.5, 2 * k);
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();

  ctx.fillStyle = "#111114";
  ctx.font = `700 ${Math.round(badgeR * 1.08)}px sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(String(step.index), badgeX, badgeY + 1);

  // Optional callout pill placed below or above the hotspot without overflowing the frame.
  const label = step.callout?.trim();
  if (label) {
    const fontSize = Math.max(13, Math.round(15 * k));
    ctx.font = `600 ${fontSize}px sans-serif`;
    const maxW = Math.min(width - 24 * k, 360 * k);
    const padX = fontSize * 0.7;
    const padY = fontSize * 0.45;
    const text = truncateText(ctx, label, maxW - padX * 2);
    const pillW = Math.min(maxW, ctx.measureText(text).width + padX * 2);
    const pillH = fontSize + padY * 2;
    const gap = 10 * k;
    const roomBelow = height - (by + bh + gap + pillH);
    const py = roomBelow >= 8 * k ? by + bh + gap : Math.max(8 * k, by - gap - pillH);
    const px = Math.max(8 * k, Math.min(width - pillW - 8 * k, cx - pillW / 2));

    ctx.fillStyle = colors.surface;
    ctx.beginPath();
    ctx.roundRect(px, py, pillW, pillH, 8 * k);
    ctx.fill();
    ctx.strokeStyle = colors.accent;
    ctx.lineWidth = Math.max(1, 1.5 * k);
    ctx.stroke();

    ctx.fillStyle = colors.text;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, px + pillW / 2, py + pillH / 2 + 0.5);
  }
  ctx.restore();
}

function truncateText(
  ctx: import("@napi-rs/canvas").SKRSContext2D,
  text: string,
  maxWidth: number,
): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let out = text;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}
