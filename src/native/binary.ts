/**
 * Locates the `screenplay-native` helper binary and detects whether an `app` path points to an
 * Electron app or a native desktop app.
 *
 * Resolution order for the native helper:
 * 1. `SCREENPLAY_NATIVE_BINARY` environment variable (explicit override for tests or custom builds).
 * 2. Optional npm package `@screenplay-video/native-<platform>-<arch>` (installed automatically by
 *    npm/bun/pnpm on matching platforms).
 * 3. Local Rust build inside this repository (`native/target/release` then `native/target/debug`).
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { packageRoot } from "../paths.js";

export const NATIVE_PACKAGE_SCOPE = "@screenplay-video";

export interface NativePlatformPackage {
  readonly platform: "darwin" | "win32";
  readonly arch: "arm64" | "x64";
  readonly packageName: string;
  readonly binRelPath: string;
}

export const NATIVE_PLATFORM_PACKAGES: readonly NativePlatformPackage[] = [
  {
    platform: "darwin",
    arch: "arm64",
    packageName: `${NATIVE_PACKAGE_SCOPE}/native-darwin-arm64`,
    binRelPath: "bin/screenplay-native",
  },
  {
    platform: "darwin",
    arch: "x64",
    packageName: `${NATIVE_PACKAGE_SCOPE}/native-darwin-x64`,
    binRelPath: "bin/screenplay-native",
  },
  {
    platform: "win32",
    arch: "x64",
    packageName: `${NATIVE_PACKAGE_SCOPE}/native-win32-x64`,
    binRelPath: "bin/screenplay-native.exe",
  },
] as const;

export interface ResolvedNativeBinary {
  path: string;
  source: "env" | "package" | "local";
  packageName?: string;
}

/** Candidate platform packages for this host, in preference order (win32-arm64 can emulate x64). */
export function platformPackagesFor(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): NativePlatformPackage[] {
  const exact = NATIVE_PLATFORM_PACKAGES.filter((p) => p.platform === platform && p.arch === arch);
  if (exact.length) return exact;
  if (platform === "win32" && arch === "arm64") {
    return NATIVE_PLATFORM_PACKAGES.filter((p) => p.platform === "win32" && p.arch === "x64");
  }
  return [];
}

/** Find the `screenplay-native` executable on disk, or explain why it is missing. */
export function findNativeBinary(
  opts: {
    platform?: NodeJS.Platform;
    arch?: string;
    env?: NodeJS.ProcessEnv;
    resolveModule?: (id: string) => string;
  } = {},
): ResolvedNativeBinary | { error: string } {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const env = opts.env ?? process.env;

  const override = env.SCREENPLAY_NATIVE_BINARY?.trim();
  if (override) {
    const p = resolve(override);
    if (!existsSync(p)) {
      return {
        error: `SCREENPLAY_NATIVE_BINARY points to ${p}, which does not exist.`,
      };
    }
    return { path: p, source: "env" };
  }

  if (platform !== "darwin" && platform !== "win32") {
    return {
      error: `Native desktop app recording is supported on macOS and Windows; this machine runs ${platform}.`,
    };
  }

  const candidates = platformPackagesFor(platform, arch);
  if (!candidates.length) {
    return {
      error: `No prebuilt screenplay-native binary for ${platform}/${arch}. Build it from source in native/ and set SCREENPLAY_NATIVE_BINARY.`,
    };
  }

  const resolveModule = opts.resolveModule ?? createRequire(import.meta.url).resolve;
  for (const pkg of candidates) {
    try {
      const bin = resolveModule(`${pkg.packageName}/${pkg.binRelPath}`);
      if (existsSync(bin)) {
        return { path: bin, source: "package", packageName: pkg.packageName };
      }
    } catch {
      // Optional dependency not installed; fall through to local build.
    }
  }

  const exe = platform === "win32" ? "screenplay-native.exe" : "screenplay-native";
  for (const profile of ["release", "debug"] as const) {
    const local = join(packageRoot, "native", "target", profile, exe);
    if (existsSync(local)) {
      return { path: local, source: "local" };
    }
  }

  const expectedPkg = candidates[0].packageName;
  const buildHint =
    platform === "win32" ? ".\\native\\build.ps1 build" : "cd native && cargo build --release";
  return {
    error: `The native helper (${expectedPkg}) is not installed. Reinstall screenplay-video without --no-optional, install ${expectedPkg}, or in a repo checkout run \`${buildHint}\`.`,
  };
}

/**
 * Whether `appPath` on disk is an Electron app (has `Electron Framework.framework` on macOS, or
 * `resources/app.asar|app|default_app.asar` beside the `.exe` on Windows). Never throws on missing
 * or non-Electron paths.
 */
export function isElectronBinaryPath(
  appPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const given = resolve(appPath);
  if (!existsSync(given)) return false;

  if (platform === "darwin") {
    try {
      const isDir = statSync(given).isDirectory();
      const bundle = isDir
        ? given
        : basename(dirname(given)) === "MacOS" && dirname(dirname(dirname(given))).endsWith(".app")
          ? dirname(dirname(dirname(given)))
          : undefined;
      if (!bundle) return false;
      return existsSync(join(bundle, "Contents", "Frameworks", "Electron Framework.framework"));
    } catch {
      return false;
    }
  }

  if (platform === "win32") {
    try {
      if (!statSync(given).isFile() || !given.toLowerCase().endsWith(".exe")) return false;
      const hasApp = (dir: string) =>
        ["app.asar", "app", "default_app.asar"].some((f) => existsSync(join(dir, "resources", f)));
      const folder = dirname(given);
      if (hasApp(folder)) return true;
      return readdirSync(folder, { withFileTypes: true }).some(
        (entry) => entry.isDirectory() && hasApp(join(folder, entry.name)),
      );
    } catch {
      return false;
    }
  }

  return false;
}
