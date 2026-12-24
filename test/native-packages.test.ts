import { afterAll, beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve("scripts/native-packages.mjs");
const dir = mkdtempSync(join(tmpdir(), "screenplay-native-packages-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Written without execute bits, as actions/upload-artifact leaves them: staging has to set them.
const input = (name: string) => {
  const file = join(dir, name);
  writeFileSync(file, `${name}\n`, { mode: 0o644 });
  return file;
};
const native = input("native-in");
const gpu = input("gpu-in");
const notices = input("notices-in.md");

const run = (...args: string[]) =>
  spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
const stage = (name: string, target: string, ...flags: string[]) => {
  const out = join(dir, name);
  const r = run("stage", target, native, out, "1.2.3", ...flags);
  assert.equal(r.status, 0, r.stderr);
  return { out, pkg: JSON.parse(readFileSync(join(out, "package.json"), "utf8")) };
};
/** The mode of each file in the tarball npm would publish from `cwd`. */
const packedModes = (cwd: string): Record<string, number> => {
  const json = execFileSync("npm", ["pack", "--dry-run", "--json"], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, npm_config_cache: join(dir, "npm-cache") },
  });
  // npm 11 prints an array of packages, and npm 12 an object keyed by name.
  const [packed] = Object.values(
    JSON.parse(json) as Record<string, { files: { path: string; mode: number }[] }>,
  );
  return Object.fromEntries(packed!.files.map((f) => [f.path, f.mode & 0o777]));
};
const mode = (file: string) => statSync(file).mode & 0o777;

describe("scripts/native-packages.mjs", () => {
  let list: string;
  let plain: ReturnType<typeof stage>;
  let withGpu: ReturnType<typeof stage>;
  let gpuOnly: ReturnType<typeof stage>;
  let packed: Record<string, number>;
  let gpuElsewhere: ReturnType<typeof run>;
  let noticesAlone: ReturnType<typeof run>;
  beforeAll(() => {
    list = run("list").stdout;
    plain = stage("plain", "darwin-arm64");
    withGpu = stage("gpu", "darwin-arm64", "--gpu", gpu, "--blood-notices", notices);
    gpuOnly = stage("gpu-only", "darwin-arm64", "--gpu", gpu);
    packed = packedModes(withGpu.out);
    gpuElsewhere = run("stage", "darwin-x64", native, join(dir, "x64"), "--gpu", gpu);
    const alone = join(dir, "alone");
    noticesAlone = run("stage", "darwin-arm64", native, alone, "--blood-notices", notices);
  }, 60_000);

  test("lists three platform packages, which with screenplay-video make four", () => {
    assert.deepEqual(list.trim().split("\n"), [
      "@screenplay-video/native-darwin-arm64",
      "@screenplay-video/native-darwin-x64",
      "@screenplay-video/native-win32-x64",
    ]);
  });

  test("stages screenplay-native alone without --gpu", () => {
    const { out, pkg } = plain;
    assert.equal(mode(join(out, "bin/screenplay-native")), 0o755);
    assert.equal(existsSync(join(out, "bin/screenplay-gpu")), false);
    assert.equal(existsSync(join(out, "THIRD-PARTY-NOTICES-BLOOD.md")), false);
    assert.equal(pkg.name, "@screenplay-video/native-darwin-arm64");
    assert.equal(pkg.version, "1.2.3");
    assert.deepEqual(pkg.files, ["bin", "LICENSE", "LICENSES.md"]);
    assert.doesNotMatch(pkg.description, /gpu/);
  });

  test("stages screenplay-gpu and its notices beside it with --gpu", () => {
    const { out, pkg } = withGpu;
    assert.equal(mode(join(out, "bin/screenplay-native")), 0o755);
    assert.equal(mode(join(out, "bin/screenplay-gpu")), 0o755);
    assert.equal(readFileSync(join(out, "bin/screenplay-gpu"), "utf8"), "gpu-in\n");
    assert.equal(
      readFileSync(join(out, "THIRD-PARTY-NOTICES-BLOOD.md"), "utf8"),
      "notices-in.md\n",
    );
    assert.equal(pkg.name, "@screenplay-video/native-darwin-arm64");
    assert.match(pkg.description, /screenplay-native .*screenplay-gpu/);
  });

  test("npm packs both binaries executable, and the notices", () => {
    assert.equal(packed["bin/screenplay-native"], 0o755);
    assert.equal(packed["bin/screenplay-gpu"], 0o755);
    assert.ok("THIRD-PARTY-NOTICES-BLOOD.md" in packed);
  });

  test("takes --gpu without notices", () => {
    assert.equal(mode(join(gpuOnly.out, "bin/screenplay-gpu")), 0o755);
    assert.deepEqual(gpuOnly.pkg.files, ["bin", "LICENSE", "LICENSES.md"]);
  });

  test("refuses --gpu for another platform, and notices without --gpu", () => {
    assert.equal(gpuElsewhere.status, 1);
    assert.match(gpuElsewhere.stderr, /only for darwin-arm64/);
    assert.equal(noticesAlone.status, 1);
    assert.match(noticesAlone.stderr, /goes with --gpu/);
  });
});
