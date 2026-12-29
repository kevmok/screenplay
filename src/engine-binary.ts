/**
 * Single source of truth for locating the unified Blood `screenplay-engine` binary
 * (subcommands: `native | render | preview | bench | --version`) inside the
 * `@screenplay-video/native-*` optional packages or a local `blood-render/target/` build.
 *
 * Preserves backwards-compatible env overrides and legacy binary fallbacks so older
 * installed packages (`bin/screenplay-native[.exe]`, `bin/screenplay-gpu`) and test mocks
 * keep working.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { packageRoot } from "./paths.js";

export const ENGINE_PACKAGE_SCOPE = "@screenplay-video";

export interface EnginePlatformPackage {
  readonly platform: "darwin" | "win32";
  readonly arch: "arm64" | "x64";
  readonly packageName: string;
  readonly binRelPath: string;
  readonly legacyNativeBinRelPath: string;
  readonly legacyGpuBinRelPath?: string;
}

export const ENGINE_PLATFORM_PACKAGES: readonly EnginePlatformPackage[] = [
  {
    platform: "darwin",
    arch: "arm64",
    packageName: `${ENGINE_PACKAGE_SCOPE}/native-darwin-arm64`,
    binRelPath: "bin/screenplay-engine",
    legacyNativeBinRelPath: "bin/screenplay-native",
    legacyGpuBinRelPath: "bin/screenplay-gpu",
  },
  {
    platform: "darwin",
    arch: "x64",
    packageName: `${ENGINE_PACKAGE_SCOPE}/native-darwin-x64`,
    binRelPath: "bin/screenplay-engine",
    legacyNativeBinRelPath: "bin/screenplay-native",
  },
  {
    platform: "win32",
    arch: "x64",
    packageName: `${ENGINE_PACKAGE_SCOPE}/native-win32-x64`,
    binRelPath: "bin/screenplay-engine.exe",
    legacyNativeBinRelPath: "bin/screenplay-native.exe",
  },
] as const;

export const GPU_PACKAGE = `${ENGINE_PACKAGE_SCOPE}/native-darwin-arm64`;

export const GPU_PACKAGES: readonly string[] = ENGINE_PLATFORM_PACKAGES.filter(
  (p) => p.platform === "darwin",
).map((p) => p.packageName);

export type EngineBinarySource = "env" | "package" | "local";

export interface ResolvedEngineBinary {
  path: string;
  source: EngineBinarySource;
  packageName?: string;
}

export interface EngineLookup {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  resolveModule?: (id: string) => string;
  root?: string;
}

/** Candidate platform packages for this host, in preference order (win32-arm64 can emulate x64). */
export function enginePackagesFor(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): EnginePlatformPackage[] {
  const exact = ENGINE_PLATFORM_PACKAGES.filter((p) => p.platform === platform && p.arch === arch);
  if (exact.length) return exact;
  if (platform === "win32" && arch === "arm64") {
    return ENGINE_PLATFORM_PACKAGES.filter((p) => p.platform === "win32" && p.arch === "x64");
  }
  return [];
}

/**
 * Whether `binaryPath` is the unified `screenplay-engine` binary that expects the `native`
 * subcommand. Returns `false` for legacy `screenplay-native` binaries and custom test mocks.
 */
export function usesNativeSubcommand(binaryPath: string): boolean {
  const name = (binaryPath.split(/[\\/]/).pop() ?? "").toLowerCase();
  return /^screenplay-engine(?:-(?:arm64|x64))?(?:\.exe)?$/.test(name);
}

function checkEnvOverride(
  env: NodeJS.ProcessEnv,
  key: "SCREENPLAY_NATIVE_BINARY" | "SCREENPLAY_GPU_BINARY" | "SCREENPLAY_ENGINE_BINARY",
): ResolvedEngineBinary | { error: string } | undefined {
  const raw = env[key]?.trim();
  if (!raw) return undefined;
  const path = resolve(raw);
  return existsSync(path)
    ? { path, source: "env" }
    : { error: `${key} points to ${path}, which does not exist.` };
}

function tryResolveModule(
  resolveModule: (id: string) => string,
  specifier: string,
): string | undefined {
  try {
    const path = resolveModule(specifier);
    return existsSync(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

function findLocalBinary(root: string, filenames: readonly string[]): string | undefined {
  const target = join(root, "blood-render", "target");
  for (const exe of filenames) {
    for (const dir of [".", "release", "debug"] as const) {
      const candidate = join(target, dir, exe);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function buildCommandHint(platform: NodeJS.Platform): string {
  return platform === "win32"
    ? "cd blood-render && blood pkg fetch && blood build blood_native.main --opt 3 -o target\\screenplay-engine.exe"
    : "cd blood-render && blood pkg fetch && blood build screenplay_gpu.main --opt 3 -o target/screenplay-engine";
}

/**
 * Locate the native automation binary (`screenplay-engine` or legacy `screenplay-native`).
 * Env override order: `SCREENPLAY_NATIVE_BINARY` > `SCREENPLAY_ENGINE_BINARY`.
 */
export function resolveNativeEngineBinary(
  opts: EngineLookup = {},
): ResolvedEngineBinary | { error: string } {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const env = opts.env ?? process.env;

  const override =
    checkEnvOverride(env, "SCREENPLAY_NATIVE_BINARY") ??
    checkEnvOverride(env, "SCREENPLAY_ENGINE_BINARY");
  if (override) return override;

  if (platform !== "darwin" && platform !== "win32") {
    return {
      error: `Native desktop app recording is supported on macOS and Windows; this machine runs ${platform}.`,
    };
  }

  const candidates = enginePackagesFor(platform, arch);
  if (!candidates.length) {
    return {
      error: `No prebuilt screenplay-engine binary for ${platform}/${arch}. Build it from source in blood-render/ and set SCREENPLAY_ENGINE_BINARY.`,
    };
  }

  const resolveModule = opts.resolveModule ?? createRequire(import.meta.url).resolve;
  for (const pkg of candidates) {
    const preferred = tryResolveModule(resolveModule, `${pkg.packageName}/${pkg.binRelPath}`);
    if (preferred) return { path: preferred, source: "package", packageName: pkg.packageName };
    const legacy = tryResolveModule(
      resolveModule,
      `${pkg.packageName}/${pkg.legacyNativeBinRelPath}`,
    );
    if (legacy) return { path: legacy, source: "package", packageName: pkg.packageName };
  }

  const exe = platform === "win32" ? "screenplay-engine.exe" : "screenplay-engine";
  const local = findLocalBinary(opts.root ?? packageRoot, [exe]);
  if (local) return { path: local, source: "local" };

  const expectedPkg = candidates[0].packageName;
  const buildHint = buildCommandHint(platform);
  return {
    error: `The native engine (${expectedPkg}) is not installed. Reinstall screenplay-video without --no-optional, install ${expectedPkg}, or in a repo checkout run \`${buildHint}\`.`,
  };
}

/**
 * Locate the GPU render/preview binary (`screenplay-engine` or legacy `screenplay-gpu`).
 * Env override order: `SCREENPLAY_GPU_BINARY` > `SCREENPLAY_ENGINE_BINARY`.
 *
 * On Windows, returns an error unless `SCREENPLAY_GPU_BINARY` is explicitly set so
 * `SCREENPLAY_RENDERER=auto` stays on Skia until D3D12 support lands.
 */
export function resolveGpuEngineBinary(
  opts: EngineLookup = {},
): { path: string; source: EngineBinarySource } | { error: string } {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const env = opts.env ?? process.env;

  const gpuOverride = checkEnvOverride(env, "SCREENPLAY_GPU_BINARY");
  if (gpuOverride) return gpuOverride;

  if (platform === "win32") {
    return {
      error: `\`screenplay preview\` needs the Metal GPU renderer in screenplay-engine, which is prebuilt only for macOS (arm64 and x64), not ${platform}-${arch}. Use \`screenplay preview --web\` or \`screenplay render <take> --draft\` on Windows, or set SCREENPLAY_GPU_BINARY to an experimental build.`,
    };
  }

  const build = `in a repo checkout with blood-render/, run \`${buildCommandHint(platform)}\`, or set SCREENPLAY_GPU_BINARY to a build of it`;

  const engineOverride = checkEnvOverride(env, "SCREENPLAY_ENGINE_BINARY");
  if (engineOverride) return engineOverride;

  const candidates = ENGINE_PLATFORM_PACKAGES.filter(
    (p) => p.platform === "darwin" && p.platform === platform && p.arch === arch,
  );
  if (candidates.length) {
    const resolveModule = opts.resolveModule ?? createRequire(import.meta.url).resolve;
    for (const pkg of candidates) {
      const preferred = tryResolveModule(resolveModule, `${pkg.packageName}/${pkg.binRelPath}`);
      if (preferred) return { path: preferred, source: "package" };
      if (pkg.legacyGpuBinRelPath) {
        const legacy = tryResolveModule(
          resolveModule,
          `${pkg.packageName}/${pkg.legacyGpuBinRelPath}`,
        );
        if (legacy) return { path: legacy, source: "package" };
      }
    }
  }

  const local = findLocalBinary(opts.root ?? packageRoot, ["screenplay-engine", "screenplay-gpu"]);
  if (local) return { path: local, source: "local" };

  return {
    error: candidates.length
      ? `\`screenplay preview\` needs screenplay-engine, which is not installed. Update screenplay-video without --no-optional (${candidates[0].packageName} carries it when the release includes it), or ${build}. \`screenplay render\` works without it.`
      : `\`screenplay preview\` needs screenplay-engine, which is prebuilt only for macOS (arm64 and x64), not ${platform}-${arch}. Use \`screenplay render <take> --draft\` for a quick look here, or ${build}.`,
  };
}
