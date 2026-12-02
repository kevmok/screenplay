/**
 * GIFs made by gifski (https://gif.ski): a palette per frame and temporal dithering, where
 * ffmpeg's GIF has one palette for the whole take and ordered dithering. gifski is not bundled;
 * a `gifski` on PATH, or the one GIFSKI_PATH names, is used.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { Effect, Fiber, Layer, Stream } from "effect";
import { isPlatformError } from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { FfmpegError, RenderError } from "../errors.js";
import { findFfmpeg } from "../ffmpeg.js";

const INSTALL =
  'Install it with `brew install gifski` (or `cargo install gifski`), or set GIFSKI_PATH, or render with output.gif.encoder "ffmpeg".';

/**
 * The gifski binary: GIFSKI_PATH, then the first on PATH. It has to read a YUV4MPEG2 stream with
 * its colour space given (`--y4m-color-override`): without that flag gifski reads frames smaller
 * than HD as BT.601 and shifts every colour. 1.34 has it.
 */
export const findGifski: Effect.Effect<string, RenderError> = Effect.suspend(() => {
  const fromEnv = process.env.GIFSKI_PATH;
  if (fromEnv && !existsSync(fromEnv))
    return Effect.fail(
      new RenderError({ message: `gifski not found at ${fromEnv} (GIFSKI_PATH). ${INSTALL}` }),
    );
  const bin = fromEnv || which("gifski");
  if (!bin)
    return Effect.fail(
      new RenderError({
        message: `output.gif.encoder is "gifski", but no gifski was found on PATH. ${INSTALL}`,
      }),
    );
  if (checked.has(bin)) return Effect.succeed(bin);
  const help = spawnSync(bin, ["--help"], { encoding: "utf8" });
  if (help.status !== 0)
    return Effect.fail(
      new RenderError({ message: `${bin} --help failed: ${help.stderr || help.error?.message}` }),
    );
  if (!help.stdout.includes("--y4m-color-override")) {
    return Effect.fail(
      new RenderError({
        message: `${bin} is too old to read the frames screenplay sends it: it has no --y4m-color-override (1.34 has). Upgrade it with \`brew upgrade gifski\` or \`cargo install gifski\`.`,
      }),
    );
  }
  checked.add(bin);
  return Effect.succeed(bin);
});

/** gifski binaries already found new enough, so a GIF made again under its size limit asks once. */
const checked = new Set<string>();

function which(name: string): string | undefined {
  // `which` exits non-zero when there is none, which is an answer, not a failure.
  const r = spawnSync(process.platform === "win32" ? "where" : "which", [name], {
    encoding: "utf8",
  });
  return r.status === 0 ? r.stdout.trim().split("\n")[0] : undefined;
}

/** How much of each program's stderr an error keeps: the end, where it says why it stopped. */
const STDERR_TAIL = 4000;

const tail = (s: Stream.Stream<Uint8Array, unknown>) =>
  s.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, t) => (acc + t).slice(-STDERR_TAIL),
    ),
    // The exit code is the verdict; stderr only explains it.
    Effect.orElseSucceed(() => ""),
    Effect.forkScoped,
  );

/**
 * Runs ffmpeg with its output piped into gifski, so the frames go from one to the other without
 * a file per frame. ffmpeg's arguments must write a YUV4MPEG2 stream to stdout. Interrupted, both
 * are stopped; failed, gifski's error comes first, since ffmpeg only fails after it when gifski
 * stops reading. It brings its own process spawner, so a render needs no service for gifski.
 */
export const runGifski = (
  ffmpegArgs: ReadonlyArray<string>,
  gifskiArgs: ReadonlyArray<string>,
): Effect.Effect<void, FfmpegError | RenderError> =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const ffmpegBin = yield* findFfmpeg;
    const gifskiBin = yield* findGifski;
    const start = (
      bin: string,
      args: ReadonlyArray<string>,
      io: { stdin: "pipe" | "ignore"; stdout: "pipe" | "ignore" },
    ) =>
      spawner.spawn(
        ChildProcess.make(bin, [...args], { ...io, stderr: "pipe", forceKillAfter: "3 seconds" }),
      );
    const gifski = yield* start(gifskiBin, ["--quiet", ...gifskiArgs], {
      stdin: "pipe",
      stdout: "ignore",
    }).pipe(
      Effect.mapError(
        (cause) => new RenderError({ message: `Could not start gifski: ${cause.message}`, cause }),
      ),
    );
    const ffmpeg = yield* start(ffmpegBin, ["-hide_banner", "-loglevel", "error", ...ffmpegArgs], {
      stdin: "ignore",
      stdout: "pipe",
    }).pipe(
      Effect.mapError(
        (cause) => new FfmpegError({ message: `Could not start ffmpeg: ${cause.message}`, cause }),
      ),
    );
    const gifskiLog = yield* tail(gifski.stderr);
    const ffmpegLog = yield* tail(ffmpeg.stderr);
    // A write fails when gifski has already quit. Its exit code and stderr say why.
    yield* Stream.run(ffmpeg.stdout, gifski.stdin).pipe(
      Effect.catchIf(isPlatformError, () => Effect.void),
    );
    const gifskiCode = yield* gifski.exitCode.pipe(
      Effect.mapError(
        (cause) => new RenderError({ message: `gifski stopped: ${cause.message}`, cause }),
      ),
    );
    const ffmpegCode = yield* ffmpeg.exitCode.pipe(
      Effect.mapError(
        (cause) =>
          new FfmpegError({ message: `ffmpeg stopped: ${cause.message}`, exitCode: null, cause }),
      ),
    );
    if (gifskiCode !== 0)
      return yield* new RenderError({
        message: `gifski exited with ${gifskiCode}\n${yield* Fiber.join(gifskiLog)}`,
      });
    if (ffmpegCode !== 0) {
      const log = yield* Fiber.join(ffmpegLog);
      return yield* new FfmpegError({
        message: `ffmpeg exited with ${ffmpegCode}\n${log}`,
        exitCode: ffmpegCode,
        stderr: log,
      });
    }
  }).pipe(Effect.scoped, Effect.provide(SpawnerLayer));

const SpawnerLayer = NodeChildProcessSpawner.layer.pipe(
  Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
);

/**
 * gifski's arguments for a GIF of `width` at `fps`. The frames come as full-range BT.709 4:4:4,
 * which `Y4M_FILTER` makes, so as little colour as a YUV stream allows is lost on the way. Against
 * the frames drawn for the hero take, that measured SSIM 0.9962, video range 0.9956 and 4:2:0
 * 0.9938; on ffmpeg's colour test pattern video range fell to 0.944 against 0.993.
 */
export const gifskiArgs = (
  file: string,
  width: number,
  fps: number,
  loop: boolean,
  quality: number,
) => [
  "--fps",
  String(fps),
  "--width",
  String(width),
  "--quality",
  String(quality),
  "--repeat",
  loop ? "0" : "-1",
  "--y4m-color-override",
  "bt709",
  "--output",
  file,
  "-",
];

/** The filter that turns RGB frames into what gifski reads, after any `fps` or `scale` before it. */
export const Y4M_FILTER = "scale=out_color_matrix=bt709:out_range=pc,format=yuv444p";
export const Y4M_OUTPUT = [
  "-color_range",
  "pc",
  "-colorspace",
  "bt709",
  "-strict",
  "-1",
  "-f",
  "yuv4mpegpipe",
  "-",
];
