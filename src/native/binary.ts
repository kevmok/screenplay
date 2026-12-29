/**
 * Locates the Blood native engine binary (`screenplay-engine`, or legacy `screenplay-native`) and
 * detects whether an `app` path points to an Electron app or a native desktop app.
 *
 * Resolution order is owned by `src/engine-binary.ts`:
 * 1. `SCREENPLAY_NATIVE_BINARY`, then `SCREENPLAY_ENGINE_BINARY`.
 * 2. Optional npm package `@screenplay-video/native-<platform>-<arch>` (`bin/screenplay-engine[.exe]`,
 *    falling back to legacy `bin/screenplay-native[.exe]`).
 * 3. Local Blood build inside this repository (`blood-render/target/[release|debug]/screenplay-engine[.exe]`).
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  ENGINE_PACKAGE_SCOPE,
  ENGINE_PLATFORM_PACKAGES,
  enginePackagesFor,
  resolveNativeEngineBinary,
  usesNativeSubcommand,
  type EngineLookup,
  type EnginePlatformPackage,
  type ResolvedEngineBinary,
} from "../engine-binary.js";

export const NATIVE_PACKAGE_SCOPE = ENGINE_PACKAGE_SCOPE;

export type NativePlatformPackage = EnginePlatformPackage;

export const NATIVE_PLATFORM_PACKAGES: readonly NativePlatformPackage[] = ENGINE_PLATFORM_PACKAGES;

export type ResolvedNativeBinary = ResolvedEngineBinary;

export { usesNativeSubcommand };

/** Candidate platform packages for this host, in preference order (win32-arm64 can emulate x64). */
export const platformPackagesFor = enginePackagesFor;

/** Find the native engine executable on disk, or explain why it is missing. */
export function findNativeBinary(
  opts: EngineLookup = {},
): ResolvedNativeBinary | { error: string } {
  return resolveNativeEngineBinary(opts);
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
