import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { Context, Effect, Fiber, Layer, Predicate, Stream } from "effect";
import { isPlatformError } from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { FfmpegError } from "./errors.js";

const require = createRequire(import.meta.url);

/** The ffmpeg binary: FFMPEG_PATH, then the one ffmpeg-static downloaded, then the first on PATH. */
export const findFfmpeg: Effect.Effect<string, FfmpegError> = Effect.suspend(() => {
  const fromEnv = process.env.FFMPEG_PATH ?? process.env.SCREENPLAY_FFMPEG_PATH;
  if (fromEnv) {
    return existsSync(fromEnv)
      ? Effect.succeed(fromEnv)
      : Effect.fail(new FfmpegError({ message: `ffmpeg not found at ${fromEnv}` }));
  }
  const bundled = ffmpegStatic();
  if (bundled && existsSync(bundled)) return Effect.succeed(bundled);
  const onPath = whichFfmpeg();
  if (onPath && existsSync(onPath)) return Effect.succeed(onPath);
  return Effect.fail(
    new FfmpegError({ message: "ffmpeg not found. Install ffmpeg or set FFMPEG_PATH." }),
  );
});

function ffmpegStatic(): string | undefined {
  try {
    return require("ffmpeg-static") ?? undefined;
  } catch (e) {
    // Without ffmpeg-static (an install that skipped it), ffmpeg is looked for on PATH instead.
    if (Predicate.isObject(e) && "code" in e && e.code === "MODULE_NOT_FOUND") return undefined;
    throw e;
  }
}

function whichFfmpeg(): string | undefined {
  // `which` exits non-zero when there is none, which is an answer, not a failure.
  const r = spawnSync(process.platform === "win32" ? "where" : "which", ["ffmpeg"], {
    encoding: "utf8",
  });
  return r.status === 0 ? r.stdout.trim().split("\n")[0] : undefined;
}

export function resolveFfmpeg(): string {
  return Effect.runSync(findFfmpeg);
}

/** The first line of `ffmpeg -version`. */
export const ffmpegVersionLine: Effect.Effect<string, FfmpegError> = Effect.flatMap(
  findFfmpeg,
  (bin) =>
    Effect.try({
      try: () => execFileSync(bin, ["-version"], { encoding: "utf8" }).split("\n")[0],
      catch: (cause) => new FfmpegError({ message: `${bin} -version failed`, cause }),
    }),
);

/** How much of ffmpeg's stderr an error keeps: the end, where it says why it stopped. */
const STDERR_TAIL = 4000;

/**
 * Runs ffmpeg. With `input`, each chunk is written to its stdin as fast as ffmpeg takes it, so a
 * slow encoder slows the stream down instead of piling frames up in memory. Interrupted, ffmpeg is
 * stopped with SIGTERM, which it treats like Ctrl-C: it closes the file it was writing.
 */
export class Ffmpeg extends Context.Service<
  Ffmpeg,
  {
    run<E = never, R = never>(
      args: ReadonlyArray<string>,
      input?: Stream.Stream<Uint8Array, E, R>,
      /** The latest chunk plus a short tail so a stream description can span chunks. */
      onStderr?: (text: string) => void,
    ): Effect.Effect<void, FfmpegError | E, R>;
  }
>()("screenplay/ffmpeg/Ffmpeg") {
  static readonly layer = Layer.effect(
    Ffmpeg,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const run = <E = never, R = never>(
        args: ReadonlyArray<string>,
        input?: Stream.Stream<Uint8Array, E, R>,
        onStderr?: (text: string) => void,
      ) =>
        Effect.gen(function* () {
          const bin = yield* findFfmpeg;
          const handle = yield* spawner
            .spawn(
              ChildProcess.make(bin, ["-hide_banner", "-loglevel", "error", "-y", ...args], {
                stdin: input ? "pipe" : "ignore",
                stdout: "inherit",
                stderr: "pipe",
                forceKillAfter: "3 seconds",
              }),
            )
            .pipe(
              Effect.mapError(
                (cause) =>
                  new FfmpegError({ message: `Could not start ffmpeg: ${cause.message}`, cause }),
              ),
            );
          const stderr = yield* handle.stderr.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => "",
              (acc, s) => {
                const text = acc + s;
                onStderr?.(text);
                return text.slice(-STDERR_TAIL);
              },
            ),
            Effect.forkScoped,
          );
          const fed = input
            ? yield* Stream.run(input, handle.stdin).pipe(
                // A write fails when ffmpeg has already quit. Its exit code and stderr say why, so wait for those.
                Effect.catchIf(isPlatformError, Effect.succeed),
              )
            : undefined;
          const code = yield* handle.exitCode.pipe(
            Effect.mapError(
              (cause) =>
                new FfmpegError({
                  message: `ffmpeg stopped: ${cause.message}`,
                  exitCode: null,
                  cause,
                }),
            ),
          );
          const log = yield* Fiber.join(stderr).pipe(
            // The exit code is the verdict; stderr only explains it, so a broken pipe there leaves it empty.
            Effect.catchIf(isPlatformError, () => Effect.succeed("")),
          );
          if (code !== 0)
            return yield* new FfmpegError({
              message: `ffmpeg exited with ${code}\n${log}`,
              exitCode: code,
              stderr: log,
            });
          if (fed)
            return yield* new FfmpegError({
              message: `Could not write to ffmpeg: ${fed.message}`,
              stderr: log,
              cause: fed,
            });
        }).pipe(Effect.scoped);
      return Ffmpeg.of({ run });
    }),
  ).pipe(
    Layer.provide(NodeChildProcessSpawner.layer),
    Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
  );
}
