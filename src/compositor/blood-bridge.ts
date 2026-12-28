/**
 * The bridge to `screenplay-gpu`, the Blood GPU renderer in blood-render/. The plan stays in
 * TypeScript: a render works out every frame as it does for Skia, writes it all to one JSON file,
 * and `screenplay-gpu render <plan.json>` draws and encodes it, reporting on stdout as JSON lines.
 *
 * On macOS Apple Silicon `screenplay-gpu` is the default (`SCREENPLAY_RENDERER=auto`), falling back
 * silently to Skia when a look uses a format or feature only Skia handles or when the binary is not
 * present. blood-render/blood_plan reads the same contract; its README has the rules both sides keep.
 */
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { Effect, Fiber, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { messageOf, RenderError } from "../errors.js";
import { findFfmpeg } from "../ffmpeg.js";
import { askedRenderer, resolveGpuBinary } from "../gpu-binary.js";
import type { ScenarioConfig } from "../types.js";
import {
  captionLayout,
  titleLayout,
  layerFile,
  type CompositorSetup,
  type FrameInstruction,
} from "./draw.js";
import type { FontFace } from "./fonts.js";
import type { BackgroundSpec, DrawStats } from "./native-worker.js";
import { capBps, isExportFormat, isImage, sizeLimit, type MediaFormat } from "./outputs.js";
import { hasComposableCardFields } from "../brand/cards.js";
import { resolveBackgroundPreset } from "./presets.js";
import { collapseRepeats } from "./repeats.js";
import { canvasColor } from "./theme.js";

export { resolveGpuBinary };

/** A picture drawn once and shown for `repeat` output frames. */
export interface PlannedFrame {
  repeat: number;
  /** When it comes on, in ns of the video: `frameNs` of the output frame it starts at. */
  ptsNs: number;
  /** Until the next one comes on, so the durations add up to the video's length exactly. */
  durationNs: number;
  instruction: FrameInstruction;
}

/** One file to render. Every path is absolute, but for each instruction's `file`, which is in `framesDir`. */
export interface RenderPlanV1 {
  version: 1;
  framesDir: string;
  outputPath: string;
  /** `yuv420p` and `rgba` are raw frames one after another, for tests that compare pixels. */
  format: MediaFormat | "yuv420p" | "rgba";
  encoder: "videotoolbox" | "x264" | "blood_gif" | "gifski" | "ffmpeg" | "vp9" | "libwebp";
  codec: ScenarioConfig["output"]["codec"];
  webpQuality: number;
  webpLossless: boolean;
  webpLoop: boolean;
  gifLoop: boolean;
  gifColors: number;
  videoBitrate?: number;
  fps: number;
  crf: number;
  lossless: boolean;
  /** The most the file may weigh, in bytes. Sound muxed in later is already taken off. */
  maxBytes: number | null;
  /** Encode for speed: the plan's size, frame rate and motion blur are a draft's already. */
  draft: boolean;
  /** Override MP4 faststart atom placement (false for drafts and scratch files before remux). */
  fastStart?: boolean;
  /** Optional pre-mixed 48 kHz WAV/M4A file muxed directly into MP4 by AVAssetWriter. */
  audioFile?: string;
  /** Optional path to write a tiled JPEG contact sheet of ~12 keyframes in the same Metal pass. */
  keyframeSheet?: string;
  background: BackgroundSpec;
  fonts: FontFace[];
  setup: CompositorSetup;
  frames: PlannedFrame[];
}

/** `done` of `total` output frames are written. */
export const BloodProgress = Schema.Struct({
  event: Schema.Literal("progress"),
  frame: Schema.Finite,
  total: Schema.Finite,
});

/** The file is finished. */
export const BloodDone = Schema.Struct({
  event: Schema.Literal("done"),
  /** Output frames written, repeats counted. */
  frames: Schema.Finite,
  /** Pictures drawn. */
  drawn: Schema.Finite,
  /** Source frames decoded. */
  decoded: Schema.Finite,
  wallMs: Schema.Finite,
  decodeMs: Schema.Finite,
  drawMs: Schema.Finite,
  encodeMs: Schema.Finite,
  bytes: Schema.Finite,
  /** Actual dimensions and rate if the renderer fitted a capped animation in-process. */
  fit: Schema.optional(
    Schema.Struct({
      width: Schema.Finite,
      height: Schema.Finite,
      fps: Schema.Finite,
      originalBytes: Schema.Finite,
    }),
  ),
  /** True when the renderer muxed `audioFile` directly into the MP4 container. */
  audioMuxed: Schema.optional(Schema.Boolean),
});
export type BloodDone = typeof BloodDone.Type;

/** The render stopped, and why. */
export const BloodFailure = Schema.Struct({
  event: Schema.Literal("error"),
  code: Schema.String,
  message: Schema.String,
});

const decodeEvent = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Union([BloodProgress, BloodDone, BloodFailure])),
);

/** One line of the renderer's stdout. A line that is none of its events fails, quoting it. */
export const parseBloodEvent = (line: string) =>
  decodeEvent(line).pipe(
    Effect.mapError(
      (cause) =>
        new RenderError({
          message: `screenplay-gpu printed a line screenplay does not know: ${line.slice(0, 200)}`,
          cause,
        }),
    ),
  );

/** What the render's profile counts. Blood's encoder takes frames off the GPU, so its pixels are part of `encodeMs`. */
export const drawStatsOf = (done: BloodDone): DrawStats => ({
  decodeMs: done.decodeMs,
  drawMs: done.drawMs,
  pixelsMs: done.encodeMs,
  decoded: done.decoded,
  drawn: done.drawn,
});

const require = createRequire(import.meta.url);
let probe: import("@napi-rs/canvas").SKRSContext2D | undefined;

/** Convert whole CSS colour functions, keeping gradient directions, stops and layers intact.
 * A color-mix can itself contain colour functions, so find the matching closing parenthesis. */
function normalizeColors(css: string): string | undefined {
  const token = /\b(?:oklch|oklab|lab|lch|hwb|color|color-mix|light-dark)\s*\(/gi;
  let start = 0;
  let result = "";
  for (let match; (match = token.exec(css));) {
    let depth = 1;
    let end = token.lastIndex;
    while (depth && end < css.length) {
      const c = css[end++];
      if (c === "(") depth++;
      if (c === ")") depth--;
    }
    if (depth) return undefined;
    if (!probe) {
      const canvas: typeof import("@napi-rs/canvas") = require("@napi-rs/canvas");
      probe = canvas.createCanvas(1, 1).getContext("2d");
    }
    const color = canvasColor(probe, css.slice(match.index, end));
    if (!color) return undefined;
    result += css.slice(start, match.index) + `rgba(${color.join(", ")})`;
    start = token.lastIndex = end;
  }
  return result + css.slice(start);
}

function normalizeSetup(setup: CompositorSetup): CompositorSetup {
  const color = (css: string) => normalizeColors(css) ?? css;
  const shadow = (s: CompositorSetup["shadow"]) => s && { ...s, color: color(s.color) };
  // Omit Slice 2E default device fields (statusBarMode/platform/battery) from the Blood v1 plan
  // so blood-render's exported plan snapshot stays byte-for-byte compatible.
  const device = setup.device
    ? (() => {
        const { statusBarMode: _m, platform: _p, battery: _b, ...rest } = setup.device;
        return { ...rest, shadow: shadow(rest.shadow) } as CompositorSetup["device"];
      })()
    : setup.device;
  return {
    ...setup,
    shadow: shadow(setup.shadow),
    ...(setup.pip ? { pip: { ...setup.pip, borderColor: color(setup.pip.borderColor) } } : {}),
    device,
    cursor: { ...setup.cursor, color: color(setup.cursor.color) },
    ...(setup.captions.accent && {
      captions: { ...setup.captions, accent: color(setup.captions.accent) },
    }),
    callouts: setup.callouts && { ...setup.callouts, color: color(setup.callouts.color) },
    label: setup.label && {
      ...setup.label,
      surface: setup.label.surface && color(setup.label.surface),
      text: setup.label.text && color(setup.label.text),
    },
    ...(setup.progressBar
      ? {
          progressBar: {
            ...setup.progressBar,
            color: color(setup.progressBar.color),
            trackColor: color(setup.progressBar.trackColor),
          },
        }
      : {}),
  };
}

function cannotNormalizeColors(cfg: ScenarioConfig): boolean {
  const candidates: Array<string | undefined> = [
    typeof cfg.frame.background === "string"
      ? resolveBackgroundPreset(cfg.frame.background)
      : undefined,
    typeof cfg.frame.shadow === "object" ? cfg.frame.shadow.color : undefined,
    typeof cfg.frame.pip === "object" ? cfg.frame.pip.borderColor : undefined,
    cfg.cursor.color,
    cfg.theme.surface,
    cfg.theme.text,
    cfg.theme.accent,
    typeof cfg.callouts === "object" ? cfg.callouts.color : undefined,
    typeof cfg.chapters.progressBar === "object" ? cfg.chapters.progressBar.color : undefined,
    typeof cfg.chapters.progressBar === "object" ? cfg.chapters.progressBar.trackColor : undefined,
  ];
  return candidates.some((s) => s !== undefined && normalizeColors(s) === undefined);
}

/** Why Blood can't write this output as Skia would, or undefined when it can. */
export function unsupportedByBlood(
  cfg: ScenarioConfig,
  setup?: CompositorSetup,
): string | undefined {
  const { format, fps, width, height } = cfg.output;
  if (isExportFormat(format)) return `${format} is a non-video export format`;
  if (format === "mov" || cfg.output.codec === "prores") return "MOV/ProRes encodes via ffmpeg";
  if (
    setup?.device &&
    (setup.device.statusBarMode === "overlay" || setup.device.platform === "android")
  )
    return "Android/overlay device chrome draws with Skia";
  if (setup?.device && cfg.frame.tilt) return "tilted device frames draw with Skia";
  if (!(fps >= 1 && fps <= 1000)) return `it takes 1 to 1000 fps, not ${fps}`;
  if (width > 16384 || height > 16384) return "Metal textures are at most 16384 px wide or tall";
  if (setup && (setup.uiBase <= 0 || setup.content.w <= 0 || setup.content.h <= 0))
    return "the padding leaves no room for the page";
  if (cannotNormalizeColors(cfg)) return "it does not parse that CSS colour function yet";
  if (
    hasComposableCardFields(cfg.cards.intro || null) ||
    hasComposableCardFields(cfg.cards.outro || null)
  ) {
    return "composable brand CTA title cards render on Skia";
  }
  if (setup?.overlaySprites?.length) {
    return "plugin RGBA overlay sprite layers render on Skia until Blood adds sprite compositing";
  }
  if (setup?.cursorPack) {
    return "plugin custom cursor sprite packs render on Skia until Blood adds sprite cursors";
  }
  return undefined;
}

/**
 * The `screenplay-gpu` to render `outputs` with, or null for Skia. SCREENPLAY_RENDERER chooses:
 *
 * - unset or `auto` (default): Blood where available and supported, falling back silently to Skia.
 * - `skia`: Skia.
 * - `blood`: Blood where it can, and Skia where it can't, with a line in the log that says why.
 * - `blood-only`: Blood, or the render fails saying why, so a benchmark never times Skia by mistake.
 */
export const bloodRenderer = Effect.fnUntraced(function* (
  outputs: ReadonlyArray<ScenarioConfig>,
  log: (m: string) => void,
  setup?: CompositorSetup,
): Effect.fn.Return<string | null, RenderError> {
  const asked = askedRenderer();
  if (typeof asked === "object") return yield* new RenderError({ message: asked.error });
  if (asked === "skia") return null;
  const unsupported = outputs
    .map((cfg) => unsupportedByBlood(cfg, setup))
    .find((why) => why !== undefined);
  const binary =
    unsupported === undefined
      ? resolveGpuBinary()
      : { error: `The Blood renderer can't draw this: ${unsupported}.` };
  if ("path" in binary) return binary.path;
  if (asked === "blood-only")
    return yield* new RenderError({
      message: `SCREENPLAY_RENDERER is "blood-only". ${binary.error}`,
    });
  if (asked === "blood") log(`! ${binary.error} Drawing with Skia instead.`);
  return null;
});

const NS_PER_S = 1_000_000_000n;

/**
 * When output frame `frame` comes on, in whole ns, rounded down. `fps` counts as the exact fraction
 * its decimal text names (23.976 is 23976/1000), so nothing drifts however long the video, and
 * Blood works out the same integers.
 */
export function frameNs(frame: number, fps: number): number {
  const [whole, fraction = ""] = String(fps).split(".");
  const scale = 10n ** BigInt(fraction.length);
  return Number((BigInt(frame) * NS_PER_S * scale) / BigInt(whole + fraction));
}

/** Why macOS's hardware encoder can't write this MP4, or undefined when it can. */
export function noVideotoolbox(
  cfg: ScenarioConfig,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "darwin") return "only macOS has it";
  if (cfg.output.lossless) return "it has no lossless mode";
  if (sizeLimit(cfg) !== undefined) return "it can't hold a file to output.maxBytes";
  return undefined;
}

/** Sound muxed under a video, at the 192 kbit/s `mixAudio` encodes it with. */
const AUDIO_BYTES_PER_S = 24_000;

export interface RenderPlanInput {
  /** The output's settings, as its frames are drawn. */
  cfg: ScenarioConfig;
  setup: CompositorSetup;
  instructions: ReadonlyArray<FrameInstruction>;
  framesDir: string;
  outputPath: string;
  background: BackgroundSpec;
  fonts: FontFace[];
  draft: boolean;
  /** Override MP4 faststart atom placement (false for drafts and scratch files before remux). */
  fastStart?: boolean;
  /** Optional pre-mixed 48 kHz WAV/M4A file muxed directly into MP4 by AVAssetWriter. */
  audioFile?: string;
  /** Optional path to write a tiled JPEG contact sheet of ~12 keyframes in the same Metal pass. */
  keyframeSheet?: string;
  /** Whether sound is muxed in afterwards, which the size limit has to leave room for. */
  withAudio: boolean;
  seconds?: number;
  platform?: NodeJS.Platform;
}

function planEncoder(cfg: ScenarioConfig, platform?: NodeJS.Platform): RenderPlanV1["encoder"] {
  const { format, encoder, gif } = cfg.output;
  if (format === "webm") return "vp9";
  if (format === "webp") return "libwebp";
  if (format === "gif") return gif.encoder === "gifski" ? "gifski" : "blood_gif";
  return encoder === "x264" || noVideotoolbox(cfg, platform) ? "x264" : "videotoolbox";
}

/** The Metal renderer caches a CoreText sprite for the whole cue. Only the
 * active region and the two card transforms change as the shutter advances. */
function measureMotion(input: RenderPlanInput) {
  const { setup, fonts } = input;
  let ctx: import("@napi-rs/canvas").SKRSContext2D | undefined;
  const context = () => {
    if (!ctx) {
      const canvas: typeof import("@napi-rs/canvas") = require("@napi-rs/canvas");
      for (const f of fonts)
        canvas.GlobalFonts.registerFromPath(f.path, f.family, { weight: f.weight });
      ctx = canvas.createCanvas(1, 1).getContext("2d");
    }
    return ctx;
  };
  const captions = new Map<string, ReturnType<typeof captionLayout>>();
  const splits = new Map<string, number>();
  const measure = (f: FrameInstruction): FrameInstruction => {
    let result = f;
    if (f.lift)
      result = { ...result, lift: { ...f.lift, file: resolve(input.framesDir, layerFile(f)) } };
    const cap = f.caption;
    if (cap?.word) {
      let layout = captions.get(cap.text);
      if (!layout) {
        layout = captionLayout(context(), setup, cap.text);
        captions.set(cap.text, layout);
      }
      const bounds = layout.words[cap.word.index];
      if (bounds) {
        const { x, y, w, h } = bounds;
        const pad = setup.captions.fontSize * 0.1;
        const box = { x: x - pad, y, w: w + 2 * pad, h };
        const scale = Math.min(
          cap.word.scale,
          1 + (setup.captions.fontSize * 0.22) / Math.max(1, w),
        );
        result = { ...result, caption: { ...cap, word: { index: cap.word.index, scale, box } } };
      }
    }
    if (f.card?.entrance) {
      const key = JSON.stringify([f.card.title, f.card.subtitle]);
      const split = splits.get(key) ?? titleLayout(context(), setup, f.card).split;
      splits.set(key, split);
      result = { ...result, card: { ...f.card, split } };
    }
    if (f.fade) {
      const from = measure(f.fade.from);
      if (from !== f.fade.from) result = { ...result, fade: { ...f.fade, from } };
    }
    return result;
  };
  return measure;
}

/** The plan for one output. Reads the take's frames to find neighbours that are the same picture. */
export function buildRenderPlanV1(input: RenderPlanInput): RenderPlanV1 {
  const { cfg, instructions } = input;
  const { format, codec, fps, crf, lossless, gif, webp } = cfg.output;
  if (isExportFormat(format)) {
    throw new Error(`Cannot build a Blood GPU render plan for non-video format "${format}".`);
  }
  const { drawn: rawDrawn, repeats: rawRepeats } = collapseRepeats(instructions, input.framesDir);
  // When chapters.progressBar is GPU-drawn, collapse consecutive frames that differ only by a
  // sub-half-pixel progress bar movement so static holds stay collapsed.
  let drawn = rawDrawn;
  let repeats = rawRepeats;
  if (input.setup.progressBar && rawDrawn.length > 2) {
    const trackW = Math.max(0, input.setup.width - 16 * input.setup.uiBase);
    if (trackW > 0) {
      const mergedDrawn: FrameInstruction[] = [rawDrawn[0]];
      const mergedRepeats: number[] = [rawRepeats[0]];
      const keyWithoutProgress = (f: FrameInstruction) => {
        const { progress: _p, ...rest } = f;
        return JSON.stringify(rest);
      };
      let prevKey = keyWithoutProgress(rawDrawn[0]);
      for (let i = 1; i < rawDrawn.length; i++) {
        const curr = rawDrawn[i];
        const prev = mergedDrawn[mergedDrawn.length - 1];
        const currKey = keyWithoutProgress(curr);
        const exactEnds = curr.progress === 0 || curr.progress === 1;
        if (
          !exactEnds &&
          currKey === prevKey &&
          prev.progress !== undefined &&
          curr.progress !== undefined &&
          Math.abs(curr.progress - prev.progress) * trackW < 0.5
        ) {
          mergedRepeats[mergedRepeats.length - 1] += rawRepeats[i];
          continue;
        }
        mergedDrawn.push(curr);
        mergedRepeats.push(rawRepeats[i]);
        prevKey = currKey;
      }
      drawn = mergedDrawn;
      repeats = mergedRepeats;
    }
  }
  const measure = measureMotion(input);
  let shown = 0;
  const frames = drawn.map((instruction, i): PlannedFrame => {
    const repeat = repeats[i];
    const ptsNs = frameNs(shown, fps);
    shown += repeat;
    return {
      repeat,
      ptsNs,
      durationNs: frameNs(shown, fps) - ptsNs,
      instruction: measure(instruction),
    };
  });
  const limit = sizeLimit(cfg);
  const seconds = input.seconds ?? instructions.length / fps;
  const audio = input.withAudio ? Math.ceil(seconds * AUDIO_BYTES_PER_S) : 0;
  const background = input.background;
  return {
    version: 1,
    framesDir: resolve(input.framesDir),
    outputPath: resolve(input.outputPath),
    format,
    codec,
    webpQuality: webp.quality,
    webpLossless: webp.lossless,
    webpLoop: webp.loop,
    gifLoop: gif.loop,
    gifColors: gif.colors,
    encoder: planEncoder(cfg, input.platform),
    fps,
    crf,
    lossless: !isImage(format) && lossless,
    videoBitrate:
      limit !== undefined && !isImage(format) ? capBps(limit, seconds, input.withAudio) : undefined,
    maxBytes: limit === undefined ? null : Math.max(1, limit - audio),
    draft: input.draft,
    ...(input.fastStart !== undefined ? { fastStart: input.fastStart } : {}),
    ...(input.audioFile ? { audioFile: resolve(input.audioFile) } : {}),
    ...(input.keyframeSheet ? { keyframeSheet: resolve(input.keyframeSheet) } : {}),
    background:
      "css" in background
        ? (() => {
            const css = resolveBackgroundPreset(background.css);
            return { css: normalizeColors(css) ?? css };
          })()
        : background,
    fonts: input.fonts,
    setup: normalizeSetup(input.setup),
    frames,
  };
}

/** How much of the renderer's stderr an error keeps: the end, where it says why it stopped. */
const STDERR_TAIL = 4000;

/**
 * Render a plan with the `screenplay-gpu` at `binary`. The plan is written to `scratch` and removed
 * again however the render ends; interrupted, the renderer is stopped. It succeeds only when the
 * renderer says `done`, wrote every frame of the plan and exited with 0.
 */
export const runBloodRender = Effect.fn("blood.render")(function* (
  binary: string,
  plan: RenderPlanV1,
  scratch: string,
  onProgress?: (frame: number, total: number) => void,
): Effect.fn.Return<BloodDone, RenderError, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const planFile = join(scratch, "render-plan.json");
      yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            mkdirSync(scratch, { recursive: true });
            writeFileSync(planFile, JSON.stringify(plan));
          },
          catch: (cause) =>
            new RenderError({
              message: `Could not write the render plan ${planFile}: ${messageOf(cause)}`,
              cause,
            }),
        }),
        () => Effect.sync(() => rmSync(planFile, { force: true })),
      );
      const ffmpeg =
        plan.encoder === "x264" ||
        plan.encoder === "ffmpeg" ||
        plan.format === "webm" ||
        plan.format === "webp"
          ? yield* findFfmpeg.pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
      const handle = yield* spawner
        .spawn(
          ChildProcess.make(binary, ["render", planFile], {
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            forceKillAfter: "3 seconds",
            ...(ffmpeg ? { extendEnv: true, env: { FFMPEG_PATH: ffmpeg } } : {}),
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new RenderError({ message: `Could not start ${binary}: ${cause.message}`, cause }),
          ),
        );
      const stderr = yield* handle.stderr.pipe(
        Stream.decodeText(),
        Stream.runFold(
          () => "",
          (acc, s) => (acc + s).slice(-STDERR_TAIL),
        ),
        // The exit code is the verdict; stderr only explains it.
        Effect.orElseSucceed(() => ""),
        Effect.forkScoped,
      );
      let end: BloodDone | typeof BloodFailure.Type | undefined;
      yield* handle.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.mapError(
          (cause) =>
            new RenderError({ message: `screenplay-gpu stopped: ${cause.message}`, cause }),
        ),
        Stream.filter((line) => line.trim() !== ""),
        Stream.mapEffect(parseBloodEvent),
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.event === "progress") onProgress?.(event.frame, event.total);
            else end ??= event;
          }),
        ),
      );
      const code = yield* handle.exitCode.pipe(
        Effect.mapError(
          (cause) =>
            new RenderError({ message: `screenplay-gpu stopped: ${cause.message}`, cause }),
        ),
      );
      if (end?.event === "error")
        return yield* new RenderError({
          message: `screenplay-gpu failed (${end.code}): ${end.message}`,
        });
      const log = yield* Fiber.join(stderr);
      if (code !== 0)
        return yield* new RenderError({ message: `screenplay-gpu exited with ${code}\n${log}` });
      if (!end)
        return yield* new RenderError({
          message: `screenplay-gpu exited without saying it was done\n${log}`,
        });
      const total = plan.frames.reduce((n, f) => n + f.repeat, 0);
      if (end.frames !== total)
        return yield* new RenderError({
          message: `screenplay-gpu wrote ${end.frames} frames of the plan's ${total}`,
        });
      // The size tells the file it wrote from one an earlier render left there.
      const bytes = statSync(plan.outputPath, { throwIfNoEntry: false })?.size;
      if (bytes !== end.bytes)
        return yield* new RenderError({
          message: `screenplay-gpu said it wrote ${end.bytes} bytes to ${plan.outputPath}, which ${bytes === undefined ? "is not there" : `has ${bytes}`}`,
        });
      return end;
    }),
  );
});
