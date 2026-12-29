import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { afterAll, describe, expect, it } from "vitest";
import {
  ENGINE_PLATFORM_PACKAGES,
  enginePackagesFor,
  usesNativeSubcommand,
} from "../src/engine-binary.js";
import { GPU_PACKAGE, GPU_PACKAGES, resolveGpuBinary } from "../src/gpu-binary.js";
import {
  findNativeBinary,
  NATIVE_PLATFORM_PACKAGES,
  platformPackagesFor,
} from "../src/native/binary.js";
import { acquireNativeClient } from "../src/native/client.js";

const tmp = mkdtempSync(join(tmpdir(), "screenplay-engine-binary-"));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function touch(rel: string, content = "", mode?: number): string {
  const path = join(tmp, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (mode !== undefined) chmodSync(path, mode);
  return path;
}

const notInstalled = () => {
  throw new Error("Cannot find module");
};

describe("engine-binary unified metadata", () => {
  it("shares platform package definitions across native and GPU resolvers", () => {
    expect(NATIVE_PLATFORM_PACKAGES).toBe(ENGINE_PLATFORM_PACKAGES);
    expect(platformPackagesFor).toBe(enginePackagesFor);
    expect(NATIVE_PLATFORM_PACKAGES.map((p) => p.binRelPath)).toEqual([
      "bin/screenplay-engine",
      "bin/screenplay-engine",
      "bin/screenplay-engine.exe",
    ]);
    expect(GPU_PACKAGE).toBe("@screenplay-video/native-darwin-arm64");
    expect(GPU_PACKAGES).toEqual([
      "@screenplay-video/native-darwin-arm64",
      "@screenplay-video/native-darwin-x64",
    ]);
  });

  it("detects unified screenplay-engine binaries for the native subcommand", () => {
    expect(usesNativeSubcommand("/pkg/bin/screenplay-engine")).toBe(true);
    expect(usesNativeSubcommand("/pkg/bin/SCREENPLAY-ENGINE")).toBe(true);
    expect(usesNativeSubcommand("/repo/blood-render/target/screenplay-engine-x64")).toBe(true);
    expect(usesNativeSubcommand("/repo/blood-render/target/screenplay-engine-arm64")).toBe(true);
    expect(usesNativeSubcommand("C:\\pkg\\bin\\screenplay-engine.exe")).toBe(true);
    expect(usesNativeSubcommand("C:\\pkg\\bin\\SCREENPLAY-ENGINE.EXE")).toBe(true);
    expect(usesNativeSubcommand("C:\\pkg\\bin\\screenplay-engine-x64.exe")).toBe(true);
    expect(usesNativeSubcommand("screenplay-engine")).toBe(true);
    expect(usesNativeSubcommand("/pkg/bin/screenplay-native")).toBe(false);
    expect(usesNativeSubcommand("C:\\pkg\\bin\\screenplay-native.exe")).toBe(false);
    expect(usesNativeSubcommand("/tmp/mock-screenplay-native.mjs")).toBe(false);
    expect(usesNativeSubcommand("/tmp/screenplay-engine-mock.mjs")).toBe(false);
  });
});

describe("native engine resolution", () => {
  const pkgEngine = touch("pkg-native/screenplay-engine");
  const pkgLegacy = touch("pkg-native/screenplay-native");
  const winPkgEngine = touch("pkg-native/screenplay-engine.exe");
  const winPkgLegacy = touch("pkg-native/screenplay-native.exe");
  const envEngine = touch("env-native/screenplay-engine");
  const envNative = touch("env-native/screenplay-native");

  it("prefers SCREENPLAY_NATIVE_BINARY over SCREENPLAY_ENGINE_BINARY and fails closed when missing", () => {
    expect(
      findNativeBinary({
        env: { SCREENPLAY_NATIVE_BINARY: envNative, SCREENPLAY_ENGINE_BINARY: envEngine },
      }),
    ).toEqual({ path: envNative, source: "env" });

    expect(findNativeBinary({ env: { SCREENPLAY_ENGINE_BINARY: envEngine } })).toEqual({
      path: envEngine,
      source: "env",
    });

    const missingNative = findNativeBinary({
      env: {
        SCREENPLAY_NATIVE_BINARY: join(tmp, "missing-native"),
        SCREENPLAY_ENGINE_BINARY: envEngine,
      },
    });
    expect("error" in missingNative && missingNative.error).toContain("SCREENPLAY_NATIVE_BINARY");

    const missingEngine = findNativeBinary({
      env: { SCREENPLAY_ENGINE_BINARY: join(tmp, "missing-engine") },
    });
    expect("error" in missingEngine && missingEngine.error).toContain("SCREENPLAY_ENGINE_BINARY");
  });

  it("resolves screenplay-engine.exe on win32-x64 and win32-arm64 with legacy fallback", () => {
    for (const arch of ["x64", "arm64"] as const) {
      const asked: string[] = [];
      expect(
        findNativeBinary({
          platform: "win32",
          arch,
          env: {},
          resolveModule: (id) => {
            asked.push(id);
            return winPkgEngine;
          },
        }),
      ).toEqual({
        path: winPkgEngine,
        source: "package",
        packageName: "@screenplay-video/native-win32-x64",
      });
      expect(asked).toEqual(["@screenplay-video/native-win32-x64/bin/screenplay-engine.exe"]);

      const legacyAsked: string[] = [];
      expect(
        findNativeBinary({
          platform: "win32",
          arch,
          env: {},
          resolveModule: (id) => {
            legacyAsked.push(id);
            if (id.endsWith("screenplay-engine.exe")) throw new Error("missing");
            return winPkgLegacy;
          },
        }),
      ).toEqual({
        path: winPkgLegacy,
        source: "package",
        packageName: "@screenplay-video/native-win32-x64",
      });
      expect(legacyAsked).toEqual([
        "@screenplay-video/native-win32-x64/bin/screenplay-engine.exe",
        "@screenplay-video/native-win32-x64/bin/screenplay-native.exe",
      ]);
    }
  });

  it("checks blood-render/target/{.,release,debug} and emits Blood build hints", () => {
    const repo = join(tmp, "repo-native");
    const debugBin = touch("repo-native/blood-render/target/debug/screenplay-engine");
    expect(
      findNativeBinary({
        platform: "darwin",
        arch: "x64",
        env: {},
        root: repo,
        resolveModule: notInstalled,
      }),
    ).toEqual({ path: debugBin, source: "local" });

    const releaseBin = touch("repo-native/blood-render/target/release/screenplay-engine");
    expect(
      findNativeBinary({
        platform: "darwin",
        arch: "x64",
        env: {},
        root: repo,
        resolveModule: notInstalled,
      }),
    ).toEqual({ path: releaseBin, source: "local" });

    const rootBin = touch("repo-native/blood-render/target/screenplay-engine");
    expect(
      findNativeBinary({
        platform: "darwin",
        arch: "x64",
        env: {},
        root: repo,
        resolveModule: notInstalled,
      }),
    ).toEqual({ path: rootBin, source: "local" });

    const empty = join(tmp, "empty-native");
    const err = findNativeBinary({
      platform: "darwin",
      arch: "arm64",
      env: {},
      root: empty,
      resolveModule: notInstalled,
    });
    expect("error" in err && err.error).toContain(
      "cd blood-render && blood pkg fetch && blood build",
    );
    expect("error" in err && err.error).not.toMatch(/cargo|rust/i);

    const winErr = findNativeBinary({
      platform: "win32",
      arch: "x64",
      env: {},
      root: empty,
      resolveModule: notInstalled,
    });
    expect("error" in winErr && winErr.error).toContain("screenplay-engine.exe");
    expect("error" in winErr && winErr.error).toContain("blood_native.main");
    expect("error" in winErr && winErr.error).not.toMatch(/cargo|rust|screenplay_gpu\.main/i);
  });

  it("prefers bin/screenplay-engine over legacy bin/screenplay-native on darwin-x64", () => {
    const asked: string[] = [];
    expect(
      findNativeBinary({
        platform: "darwin",
        arch: "x64",
        env: {},
        resolveModule: (id) => {
          asked.push(id);
          return pkgEngine;
        },
      }),
    ).toEqual({
      path: pkgEngine,
      source: "package",
      packageName: "@screenplay-video/native-darwin-x64",
    });
    expect(asked).toEqual(["@screenplay-video/native-darwin-x64/bin/screenplay-engine"]);

    expect(
      findNativeBinary({
        platform: "darwin",
        arch: "x64",
        env: {},
        resolveModule: (id) => {
          if (id.endsWith("screenplay-engine")) throw new Error("missing");
          return pkgLegacy;
        },
      }),
    ).toEqual({
      path: pkgLegacy,
      source: "package",
      packageName: "@screenplay-video/native-darwin-x64",
    });
  });
});

describe("GPU engine resolution", () => {
  const envGpu = touch("env-gpu/screenplay-gpu");
  const envEngine = touch("env-gpu/screenplay-engine");
  const pkgEngine = touch("pkg-gpu/screenplay-engine");
  const pkgLegacy = touch("pkg-gpu/screenplay-gpu");

  it("prefers SCREENPLAY_GPU_BINARY over SCREENPLAY_ENGINE_BINARY on non-Windows", () => {
    expect(
      resolveGpuBinary({
        platform: "darwin",
        arch: "arm64",
        env: { SCREENPLAY_GPU_BINARY: envGpu, SCREENPLAY_ENGINE_BINARY: envEngine },
      }),
    ).toEqual({ path: envGpu, source: "env" });

    expect(
      resolveGpuBinary({
        platform: "darwin",
        arch: "x64",
        env: { SCREENPLAY_ENGINE_BINARY: envEngine },
      }),
    ).toEqual({ path: envEngine, source: "env" });

    const missingGpu = resolveGpuBinary({
      platform: "darwin",
      arch: "arm64",
      env: {
        SCREENPLAY_GPU_BINARY: join(tmp, "missing-gpu"),
        SCREENPLAY_ENGINE_BINARY: envEngine,
      },
    });
    expect("error" in missingGpu && missingGpu.error).toContain("SCREENPLAY_GPU_BINARY");
  });

  it("resolves screenplay-engine on darwin-x64 without falling back to screenplay-gpu", () => {
    const asked: string[] = [];
    expect(
      resolveGpuBinary({
        platform: "darwin",
        arch: "x64",
        env: {},
        resolveModule: (id) => {
          asked.push(id);
          return pkgEngine;
        },
      }),
    ).toEqual({ path: pkgEngine, source: "package" });
    expect(asked).toEqual(["@screenplay-video/native-darwin-x64/bin/screenplay-engine"]);

    const legacyAsked: string[] = [];
    const empty = join(tmp, "empty-gpu-x64");
    const err = resolveGpuBinary({
      platform: "darwin",
      arch: "x64",
      env: {},
      root: empty,
      resolveModule: (id) => {
        legacyAsked.push(id);
        if (id.endsWith("screenplay-engine")) throw new Error("missing");
        return pkgLegacy;
      },
    });
    expect(legacyAsked).toEqual(["@screenplay-video/native-darwin-x64/bin/screenplay-engine"]);
    expect("error" in err && err.error).toContain("@screenplay-video/native-darwin-x64");
  });

  it("prefers local blood-render/target screenplay-engine over legacy screenplay-gpu", () => {
    const repo = join(tmp, "repo-gpu");
    const legacyLocal = touch("repo-gpu/blood-render/target/screenplay-gpu");
    expect(
      resolveGpuBinary({
        platform: "darwin",
        arch: "arm64",
        env: {},
        root: repo,
        resolveModule: notInstalled,
      }),
    ).toEqual({ path: legacyLocal, source: "local" });

    const debugEngine = touch("repo-gpu/blood-render/target/debug/screenplay-engine");
    expect(
      resolveGpuBinary({
        platform: "darwin",
        arch: "arm64",
        env: {},
        root: repo,
        resolveModule: notInstalled,
      }),
    ).toEqual({ path: debugEngine, source: "local" });
  });

  it("returns an error on Windows unless SCREENPLAY_GPU_BINARY is explicitly set", () => {
    const winRepo = join(tmp, "repo-win");
    touch("repo-win/blood-render/target/screenplay-engine.exe");

    for (const arch of ["x64", "arm64"] as const) {
      const res = resolveGpuBinary({
        platform: "win32",
        arch,
        env: { SCREENPLAY_ENGINE_BINARY: envEngine },
        root: winRepo,
        resolveModule: () => pkgEngine,
      });
      expect("error" in res && res.error).toContain(`win32-${arch}`);
      expect("error" in res && res.error).not.toContain("blood_native.main");

      expect(
        resolveGpuBinary({
          platform: "win32",
          arch,
          env: { SCREENPLAY_GPU_BINARY: envGpu },
          root: winRepo,
        }),
      ).toEqual({ path: envGpu, source: "env" });
    }
  });
});

describe("acquireNativeClient subcommand dispatch", () => {
  const argvResponder = `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.cmd === "quit") {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: {} }) + "\\n");
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { argv: process.argv.slice(2) } }) + "\\n");
});
`;

  it("spawns screenplay-engine with ['native'] and legacy/mock binaries with []", async () => {
    const unified = touch("spawn/screenplay-engine", argvResponder, 0o755);
    const unifiedX64 = touch("spawn/screenplay-engine-x64", argvResponder, 0o755);
    const customNamed = touch("spawn/custom-engine-bin", argvResponder, 0o755);
    const legacy = touch("spawn/screenplay-native", argvResponder, 0o755);
    const mock = touch("spawn/mock-screenplay-native.mjs", argvResponder, 0o755);

    const check = (binary?: string) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* acquireNativeClient(binary ? { binary } : {});
            const res = yield* client.request<{ argv: string[] }>("args");
            return res.argv;
          }),
        ),
      );

    expect(await check(unified)).toEqual(["native"]);
    expect(await check(unifiedX64)).toEqual(["native"]);
    expect(await check(legacy)).toEqual([]);
    expect(await check(mock)).toEqual([]);

    const prevEngine = process.env.SCREENPLAY_ENGINE_BINARY;
    const prevNative = process.env.SCREENPLAY_NATIVE_BINARY;
    try {
      delete process.env.SCREENPLAY_NATIVE_BINARY;
      process.env.SCREENPLAY_ENGINE_BINARY = customNamed;
      expect(await check()).toEqual(["native"]);
      // Explicit binary path (e.g. from describeNativeHelper) matching SCREENPLAY_ENGINE_BINARY
      // must also dispatch with ["native"].
      expect(await check(customNamed)).toEqual(["native"]);
    } finally {
      if (prevEngine === undefined) delete process.env.SCREENPLAY_ENGINE_BINARY;
      else process.env.SCREENPLAY_ENGINE_BINARY = prevEngine;
      if (prevNative === undefined) delete process.env.SCREENPLAY_NATIVE_BINARY;
      else process.env.SCREENPLAY_NATIVE_BINARY = prevNative;
    }
  });
});
