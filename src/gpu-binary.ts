/**
 * Locates the `screenplay-gpu` binary, reports on it for `screenplay doctor`, and runs its preview
 * for `screenplay preview`.
 *
 * Resolution order:
 * 1. `SCREENPLAY_GPU_BINARY` environment variable (explicit override for tests or custom builds).
 * 2. The optional npm package `@screenplay-video/native-darwin-arm64`, which carries it beside
 *    `screenplay-native`. A release whose GPU build failed ships the package without it.
 * 3. A local Blood build inside this repository (`blood-render/target/screenplay-gpu`).
 */
import { spawn, spawnSync } from "node:child_process";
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

/** Where to look for the binary. Every default is this machine's own. */
export interface GpuLookup {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  resolveModule?: (id: string) => string;
  root?: string;
}

/** Find the `screenplay-gpu` executable on disk, or explain why it is missing. */
export function resolveGpuBinary(opts: GpuLookup = {}): ResolvedGpuBinary | { error: string } {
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

/** The renderer SCREENPLAY_RENDERER asks for, `auto` when it is unset, or why its value is none. */
export function askedRenderer(
  env: NodeJS.ProcessEnv = process.env,
): "auto" | "skia" | "blood" | "blood-only" | { error: string } {
  const asked = env.SCREENPLAY_RENDERER?.trim() || "auto";
  return asked === "auto" || asked === "skia" || asked === "blood" || asked === "blood-only"
    ? asked
    : {
        error: `SCREENPLAY_RENDERER is "${asked}". Use "auto" (the default), "skia", "blood", or "blood-only" to fail rather than fall back to Skia.`,
      };
}

/** What `screenplay doctor` says about the GPU renderer. */
export interface GpuReport {
  /** Whether `screenplay-gpu` is on this machine and starts. */
  available: boolean;
  path?: string;
  source?: ResolvedGpuBinary["source"];
  version?: string;
  /** What a render picks for an MP4 or GIF that both renderers can draw. */
  defaultRenderer: "blood" | "skia";
  /** Why it is not available, or why renders fail as this machine is set up. */
  reason?: string;
}

/** How long `screenplay-gpu --version` may take: it only prints a line. */
const VERSION_TIMEOUT = 5000;

/**
 * Look for `screenplay-gpu` and start it once. It is never a failure for it to be missing: Skia
 * renders everywhere.
 */
export function describeGpu(opts: GpuLookup = {}): GpuReport {
  const asked = askedRenderer(opts.env);
  const found = resolveGpuBinary(opts);
  const present = "path" in found;
  // As bloodRenderer chooses: it takes a binary that is there without starting it.
  const defaultRenderer =
    asked === "blood-only" || (asked !== "skia" && present) ? "blood" : "skia";
  const invalid = typeof asked === "object" ? asked.error : undefined;
  if (!present) return { available: false, defaultRenderer, reason: invalid ?? found.error };
  const run = spawnSync(found.path, ["--version"], {
    encoding: "utf8",
    timeout: VERSION_TIMEOUT,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const died = run.error?.message ?? (run.signal ? `it was stopped by ${run.signal}` : undefined);
  if (died !== undefined)
    return {
      available: false,
      ...found,
      defaultRenderer,
      reason:
        invalid ??
        `${found.path} does not run: ${died}. Reinstall or rebuild it, or set SCREENPLAY_RENDERER=skia to render without it.`,
    };
  // A build that does not know --version still renders.
  const version = run.status === 0 ? run.stdout.trim().split("\n")[0].trim() : "";
  return {
    available: true,
    ...found,
    ...(version ? { version } : {}),
    defaultRenderer,
    ...(invalid ? { reason: invalid } : {}),
  };
}

/**
 * Return true when `screenplay preview` should start the cross-platform HTML5 Web Studio
 * (`--web` was requested, or `screenplay-gpu` is unavailable and neither `--smoke` nor `--bench` was set).
 */
export function shouldUseWebPreview(
  o: { web?: boolean; smoke?: boolean; bench?: boolean },
  found: ReturnType<typeof resolveGpuBinary> = resolveGpuBinary(),
): boolean {
  if (o.smoke || o.bench) return false;
  return Boolean(o.web) || "error" in found;
}

/**
 * Run `screenplay-gpu preview` on this terminal and give its exit code. Interrupting it stops the
 * preview.
 */
export const runPreview = Effect.fnUntraced(function* (
  o: { take?: string; smoke?: boolean; bench?: boolean; web?: boolean; port?: number },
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
