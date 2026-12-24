/**
 * Locates the `screenplay-gpu` binary and runs its preview for `screenplay preview`.
 *
 * Resolution order:
 * 1. `SCREENPLAY_GPU_BINARY` environment variable (explicit override for tests or custom builds).
 * 2. The optional npm package `@screenplay-video/native-darwin-arm64`, which carries it beside
 *    `screenplay-native`. A release whose GPU build failed ships the package without it.
 * 3. A local Blood build inside this repository (`blood-render/target/screenplay-gpu`).
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { join, resolve } from "node:path";
import { Effect, Schema } from "effect";
import { packageRoot } from "./paths.js";

export const GPU_PACKAGE = "@screenplay-video/native-darwin-arm64";

export interface ResolvedGpuBinary {
  path: string;
  source: "env" | "package" | "local";
}

/** `screenplay-gpu` was not found, or did not start. */
export class GpuBinaryError extends Schema.TaggedError<
  GpuBinaryError,
  { readonly brand: unique symbol }
>()("GpuBinaryError", {
  message: Schema.String,
}) {}

/** Find the `screenplay-gpu` executable on disk, or explain why it is missing. */
export function resolveGpuBinary(
  opts: {
    platform?: NodeJS.Platform;
    arch?: string;
    env?: NodeJS.ProcessEnv;
    resolveModule?: (id: string) => string;
    root?: string;
  } = {},
): ResolvedGpuBinary | { error: string } {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const env = opts.env ?? process.env;

  const override = env.SCREENPLAY_GPU_BINARY?.trim();
  if (override) {
    const path = resolve(override);
    return existsSync(path)
      ? { path, source: "env" }
      : { error: `SCREENPLAY_GPU_BINARY points to ${path}, which does not exist.` };
  }

  const packaged = platform === "darwin" && arch === "arm64";
  if (packaged) {
    const resolveModule = opts.resolveModule ?? createRequire(import.meta.url).resolve;
    try {
      const path = resolveModule(`${GPU_PACKAGE}/bin/screenplay-gpu`);
      if (existsSync(path)) return { path, source: "package" };
    } catch {
      // Package not installed, or released without the GPU binary; fall through to local build.
    }
  }

  const target = join(opts.root ?? packageRoot, "blood-render", "target");
  for (const dir of [".", "release", "debug"]) {
    const local = join(target, dir, "screenplay-gpu");
    if (existsSync(local)) return { path: local, source: "local" };
  }

  const build =
    "in a repo checkout with blood-render/, run `cd blood-render && blood build screenplay_gpu.main -o target/screenplay-gpu`, or set SCREENPLAY_GPU_BINARY to a build of it";
  return {
    error: packaged
      ? `\`screenplay preview\` needs screenplay-gpu, which is not installed. Update screenplay-video without --no-optional (${GPU_PACKAGE} carries it when the release includes it), or ${build}. \`screenplay render\` works without it.`
      : `\`screenplay preview\` needs screenplay-gpu, which is prebuilt only for macOS on Apple Silicon, not ${platform}-${arch}. Use \`screenplay render <take> --draft\` for a quick look here, or ${build}.`,
  };
}

/**
 * Run `screenplay-gpu preview` on this terminal and give its exit code. Interrupting it stops the
 * preview.
 */
export const runPreview = Effect.fnUntraced(function* (
  o: { take?: string; smoke?: boolean; bench?: boolean },
  found: ReturnType<typeof resolveGpuBinary> = resolveGpuBinary(),
) {
  if ("error" in found) return yield* new GpuBinaryError({ message: found.error });
  const args = ["preview"];
  if (o.take !== undefined) args.push(o.take);
  if (o.smoke) args.push("--smoke");
  if (o.bench) args.push("--bench");
  return yield* Effect.callback<number, GpuBinaryError>((resume) => {
    const child = spawn(found.path, args, { stdio: "inherit" });
    child.once("error", (e) =>
      resume(
        Effect.fail(
          new GpuBinaryError({ message: `Could not start ${found.path}: ${e.message}.` }),
        ),
      ),
    );
    child.once("exit", (code, signal) =>
      resume(Effect.succeed(code ?? 128 + (signal ? constants.signals[signal] : 0))),
    );
    return Effect.sync(() => void child.kill());
  });
});
