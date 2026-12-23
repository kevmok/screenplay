/**
 * The bridge to `screenplay-gpu`, the Blood renderer in blood-render/. The plan stays in
 * TypeScript: a render works out every frame as it does for Skia, writes it all to one JSON file,
 * and `screenplay-gpu render <plan.json>` draws and encodes it, reporting on stdout as JSON lines.
 *
 * It is opt-in, by SCREENPLAY_RENDERER, and Skia stays the default. blood-render/blood_plan reads
 * the same contract; its README has the rules both sides keep.
 */
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { Effect, Fiber, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { messageOf, RenderError } from "../errors.js";
import { platformPackagesFor, type ResolvedNativeBinary } from "../native/binary.js";
import { packageRoot } from "../paths.js";
import type { ScenarioConfig } from "../types.js";
import type { CompositorSetup, FrameInstruction } from "./draw.js";
import type { FontFace } from "./fonts.js";
import type { BackgroundSpec, DrawStats } from "./native-worker.js";
import { sizeLimit } from "./outputs.js";
import { collapseRepeats } from "./repeats.js";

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
  format: "mp4" | "gif" | "yuv420p" | "rgba";
  encoder: "videotoolbox" | "x264" | "blood_gif" | "gifski";
  fps: number;
  crf: number;
  lossless: boolean;
  /** The most the file may weigh, in bytes. Sound muxed in later is already taken off. */
  maxBytes: number | null;
  /** Encode for speed: the plan's size, frame rate and motion blur are a draft's already. */
  draft: boolean;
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

/**
 * Find `screenplay-gpu`: SCREENPLAY_GPU_BINARY, then the one shipped next to `screenplay-native` in
 * the macOS arm64 package, then a build in this repository.
 */
export function resolveGpuBinary(
  opts: {
    platform?: NodeJS.Platform;
    arch?: string;
    env?: NodeJS.ProcessEnv;
    resolveModule?: (id: string) => string;
    /** The folder a local build is looked for in. */
    root?: string;
  } = {},
): ResolvedNativeBinary | { error: string } {
  const { platform = process.platform, arch = process.arch, env = process.env } = opts;
  const override = env.SCREENPLAY_GPU_BINARY?.trim();
  if (override) {
    const path = resolve(override);
    return existsSync(path)
      ? { path, source: "env" }
      : { error: `SCREENPLAY_GPU_BINARY points to ${path}, which does not exist.` };
  }
  if (platform !== "darwin" || arch !== "arm64")
    return {
      error: `screenplay-gpu runs on macOS on Apple silicon; this machine runs ${platform}/${arch}. Set SCREENPLAY_GPU_BINARY to use a build of your own.`,
    };
  const resolveModule = opts.resolveModule ?? createRequire(import.meta.url).resolve;
  for (const { packageName } of platformPackagesFor(platform, arch)) {
    try {
      const path = resolveModule(`${packageName}/bin/screenplay-gpu`);
      if (existsSync(path)) return { path, source: "package", packageName };
    } catch {
      // The optional package is not installed, or is from before it shipped this binary.
    }
  }
  const target = join(opts.root ?? packageRoot, "blood-render", "target");
  for (const dir of ["release", "debug", "."]) {
    const path = join(target, dir, "screenplay-gpu");
    if (existsSync(path)) return { path, source: "local" };
  }
  return {
    error: `screenplay-gpu is not installed, and there is no build of it in ${target}. Set SCREENPLAY_GPU_BINARY to one.`,
  };
}

/** Why Blood can't write this output as Skia would, or undefined when it can. */
export function unsupportedByBlood(cfg: ScenarioConfig): string | undefined {
  const { format, fps, gif } = cfg.output;
  if (format !== "mp4" && format !== "gif") return `it writes no ${format}, only mp4 and gif`;
  if (!(fps >= 1 && fps <= 1000)) return `it takes 1 to 1000 fps, not ${fps}`;
  // The plan has no key for these, so the file would silently not have them.
  if (format === "gif" && !gif.loop) return "its GIFs always loop, and output.gif.loop is false";
  if (format === "gif" && gif.encoder === "ffmpeg" && gif.colors !== 256)
    return `its GIFs have 256 colours, and output.gif.colors is ${gif.colors}`;
  return undefined;
}

/**
 * The `screenplay-gpu` to render `outputs` with, or null for Skia. SCREENPLAY_RENDERER chooses:
 *
 * - unset or `skia`: Skia.
 * - `blood`: Blood where it can, and Skia where it can't, with a line in the log that says why.
 * - `blood-only`: Blood, or the render fails saying why, so a benchmark never times Skia by mistake.
 */
export const bloodRenderer = Effect.fnUntraced(function* (
  outputs: ReadonlyArray<ScenarioConfig>,
  log: (m: string) => void,
): Effect.fn.Return<string | null, RenderError> {
  const asked = process.env.SCREENPLAY_RENDERER?.trim() || "skia";
  if (asked === "skia") return null;
  if (asked !== "blood" && asked !== "blood-only")
    return yield* new RenderError({
      message: `SCREENPLAY_RENDERER is "${asked}". Use "skia" (the default), "blood", or "blood-only" to fail rather than fall back to Skia.`,
    });
  const unsupported = outputs.map(unsupportedByBlood).find((why) => why !== undefined);
  const binary =
    unsupported === undefined
      ? resolveGpuBinary()
      : { error: `The Blood renderer can't draw this: ${unsupported}.` };
  if ("path" in binary) return binary.path;
  if (asked === "blood-only")
    return yield* new RenderError({
      message: `SCREENPLAY_RENDERER is "blood-only". ${binary.error}`,
    });
  log(`! ${binary.error} Drawing with Skia instead.`);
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
  /** Whether sound is muxed in afterwards, which the size limit has to leave room for. */
  withAudio: boolean;
  platform?: NodeJS.Platform;
}

/** The plan for one output. Reads the take's frames to find neighbours that are the same picture. */
export function buildRenderPlanV1(input: RenderPlanInput): RenderPlanV1 {
  const { cfg, instructions } = input;
  const { fps, crf, lossless, gif } = cfg.output;
  const isGif = cfg.output.format === "gif";
  const { drawn, repeats } = collapseRepeats(instructions, input.framesDir);
  let shown = 0;
  const frames = drawn.map((instruction, i): PlannedFrame => {
    const repeat = repeats[i];
    const ptsNs = frameNs(shown, fps);
    shown += repeat;
    return { repeat, ptsNs, durationNs: frameNs(shown, fps) - ptsNs, instruction };
  });
  const limit = sizeLimit(cfg);
  const audio = input.withAudio ? Math.ceil((instructions.length / fps) * AUDIO_BYTES_PER_S) : 0;
  return {
    version: 1,
    framesDir: resolve(input.framesDir),
    outputPath: resolve(input.outputPath),
    format: isGif ? "gif" : "mp4",
    encoder: isGif
      ? gif.encoder === "gifski"
        ? "gifski"
        : "blood_gif"
      : // The hardware encoder has no lossless mode, and is only on a Mac.
        lossless || (input.platform ?? process.platform) !== "darwin"
        ? "x264"
        : "videotoolbox",
    fps,
    crf,
    lossless: !isGif && lossless,
    maxBytes: limit === undefined ? null : Math.max(1, limit - audio),
    draft: input.draft,
    background: input.background,
    fonts: input.fonts,
    setup: input.setup,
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
      const handle = yield* spawner
        .spawn(
          ChildProcess.make(binary, ["render", planFile], {
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            forceKillAfter: "3 seconds",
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
