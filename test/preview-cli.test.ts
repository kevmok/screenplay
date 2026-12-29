import { afterAll, afterEach, describe, test, vi } from "vitest";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { describeGpu, GPU_PACKAGE, resolveGpuBinary, runPreview } from "../src/gpu-binary.js";

/*
 * `runPreview` is all that `screenplay preview` does with its parsed arguments. The CLI itself is
 * not started here: a test file that starts it is named *.e2e.test.ts (docs/ci.md).
 */
const dir = mkdtempSync(join(tmpdir(), "screenplay-preview-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => void vi.unstubAllEnvs());

const file = (rel: string, text = "") => {
  const path = join(dir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o755);
  return path;
};
const errorOf = (found: ReturnType<typeof resolveGpuBinary>) =>
  "error" in found ? found.error : assert.fail(`found ${found.path}`);

describe("resolveGpuBinary", () => {
  const fromEnv = file("env/screenplay-gpu");
  const fromPackage = file("package/screenplay-gpu");
  const root = join(dir, "repo");
  const local = file("repo/blood-render/target/screenplay-gpu");
  const mac = { platform: "darwin", arch: "arm64", env: {}, root } as const;
  const installed = (id: string) => {
    assert.equal(id, `${GPU_PACKAGE}/bin/screenplay-engine`);
    return fromPackage;
  };
  const notInstalled = () => {
    throw new Error("Cannot find module");
  };

  test("takes SCREENPLAY_GPU_BINARY, then the package, then the local build", () => {
    const env = { SCREENPLAY_GPU_BINARY: fromEnv };
    assert.deepEqual(resolveGpuBinary({ ...mac, env, resolveModule: installed }), {
      path: fromEnv,
      source: "env",
    });
    assert.deepEqual(resolveGpuBinary({ ...mac, resolveModule: installed }), {
      path: fromPackage,
      source: "package",
    });
    assert.deepEqual(resolveGpuBinary({ ...mac, resolveModule: notInstalled }), {
      path: local,
      source: "local",
    });
  });

  test("does not fall back from an override that does not exist", () => {
    const env = { SCREENPLAY_GPU_BINARY: join(dir, "nowhere") };
    assert.match(
      errorOf(resolveGpuBinary({ ...mac, env, resolveModule: installed })),
      /SCREENPLAY_GPU_BINARY points to .*nowhere, which does not exist/,
    );
  });

  test("looks for the package on macOS arm64 and x64, and says what to do without it", () => {
    const empty = join(dir, "empty");
    assert.match(
      errorOf(resolveGpuBinary({ ...mac, root: empty, resolveModule: notInstalled })),
      /not installed.*blood build screenplay_gpu\.main/,
    );
    assert.match(
      errorOf(
        resolveGpuBinary({
          platform: "darwin",
          arch: "x64",
          env: {},
          root: empty,
          resolveModule: notInstalled,
        }),
      ),
      /not installed.*@screenplay-video\/native-darwin-x64/,
    );
    for (const [platform, arch] of [
      ["linux", "x64"],
      ["win32", "x64"],
    ] as const) {
      const opts = { platform, arch, env: {}, root: empty, resolveModule: installed };
      assert.match(
        errorOf(resolveGpuBinary(opts)),
        new RegExp(`only for macOS \\(arm64 and x64\\), not ${platform}-${arch}`),
      );
    }
  });
});

describe("describeGpu", () => {
  const root = join(dir, "no-build");
  const linux = { platform: "linux", arch: "x64", root } as const;
  const at = (path: string, renderer?: string) =>
    describeGpu({
      env: { SCREENPLAY_GPU_BINARY: path, SCREENPLAY_RENDERER: renderer },
    });

  test("a machine without the binary renders with Skia, and the report says why", () => {
    const report = describeGpu({ ...linux, env: {} });
    assert.deepEqual(report, {
      available: false,
      defaultRenderer: "skia",
      reason: errorOf(resolveGpuBinary({ ...linux, env: {} })),
    });
    assert.match(report.reason!, /not linux-x64/);
    // blood-only never falls back, so renders there fail for the same reason.
    const only = describeGpu({ ...linux, env: { SCREENPLAY_RENDERER: "blood-only" } });
    assert.deepEqual(only, { ...report, defaultRenderer: "blood" });
  });

  test.skipIf(process.platform === "win32")(
    "gives the version and what renders pick, by SCREENPLAY_RENDERER",
    () => {
      const path = file(
        "gpu/versioned",
        '#!/bin/sh\n[ "$1" = --version ] && printf "screenplay-gpu 1.2.3  \\nMetal\\n"\n',
      );
      const report = { available: true, path, source: "env", version: "screenplay-gpu 1.2.3" };
      for (const renderer of [undefined, "auto", "blood", "blood-only"])
        assert.deepEqual(at(path, renderer), { ...report, defaultRenderer: "blood" });
      assert.deepEqual(at(path, "skia"), { ...report, defaultRenderer: "skia" });
      assert.match(at(path, "bloood").reason!, /^SCREENPLAY_RENDERER is "bloood"/);
      // An older build that does not know --version.
      const old = file("gpu/old", "#!/bin/sh\necho usage >&2\nexit 2\n");
      assert.deepEqual(at(old), {
        available: true,
        path: old,
        source: "env",
        defaultRenderer: "blood",
      });
    },
  );

  test("a binary that does not run is reported, not thrown", () => {
    const report = at(dir);
    assert.deepEqual([report.available, report.path], [false, dir]);
    assert.match(report.reason!, /does not run: .*SCREENPLAY_RENDERER=skia/);
  });
});

describe("runPreview", () => {
  const log = join(dir, "args.txt");
  const fake = (name: string, end: string) =>
    file(name, `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\n${end}\n`);
  const args = () => readFileSync(log, "utf8").trim().split("\n");

  test.skipIf(process.platform === "win32")(
    "starts the binary with the take and flags, and gives its exit code",
    async () => {
      vi.stubEnv("SCREENPLAY_GPU_BINARY", fake("ok", "exit 0"));
      assert.equal(await Effect.runPromise(runPreview({})), 0);
      assert.deepEqual(args(), ["preview"]);

      vi.stubEnv("SCREENPLAY_GPU_BINARY", fake("seven", "exit 7"));
      const all = { take: "my take", smoke: true, bench: true };
      assert.equal(await Effect.runPromise(runPreview(all)), 7);
      assert.deepEqual(args(), ["preview", "my take", "--smoke", "--bench"]);

      vi.stubEnv("SCREENPLAY_GPU_BINARY", fake("killed", "kill -TERM $$"));
      assert.equal(await Effect.runPromise(runPreview({})), 143);
    },
  );

  test("fails with what to do when the binary is missing or does not start", async () => {
    vi.stubEnv("SCREENPLAY_GPU_BINARY", join(dir, "nowhere"));
    const missing = await Effect.runPromise(Effect.flip(runPreview({})));
    assert.equal(missing._tag, "GpuBinaryError");
    assert.match(missing.message, /which does not exist/);

    vi.stubEnv("SCREENPLAY_GPU_BINARY", dir);
    const unstartable = await Effect.runPromise(Effect.flip(runPreview({})));
    assert.match(unstartable.message, /^Could not start /);
  });
});
