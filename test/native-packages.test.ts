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
const engine = input("engine-in");
const notices = input("notices-in.md");

const run = (...args: string[]) =>
  spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
const stage = (name: string, target: string, ...flags: string[]) => {
  const out = join(dir, name);
  const r = run("stage", target, engine, out, "1.2.3", ...flags);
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
  let arm64Plain: ReturnType<typeof stage>;
  let arm64WithNotices: ReturnType<typeof stage>;
  let x64WithNotices: ReturnType<typeof stage>;
  let winWithNotices: ReturnType<typeof stage>;
  let packedArm64: Record<string, number>;
  let legacyGpuFlag: ReturnType<typeof run>;
  beforeAll(() => {
    list = run("list").stdout;
    arm64Plain = stage("arm64-plain", "darwin-arm64");
    arm64WithNotices = stage("arm64-notices", "darwin-arm64", "--blood-notices", notices);
    x64WithNotices = stage("x64-notices", "darwin-x64", "--blood-notices", notices);
    winWithNotices = stage("win-notices", "win32-x64", "--blood-notices", notices);
    packedArm64 = packedModes(arm64WithNotices.out);
    legacyGpuFlag = run("stage", "darwin-arm64", engine, join(dir, "legacy-gpu"), "--gpu", engine);
  }, 60_000);

  test("lists three platform packages, which with screenplay-video make four", () => {
    assert.deepEqual(list.trim().split("\n"), [
      "@screenplay-video/native-darwin-arm64",
      "@screenplay-video/native-darwin-x64",
      "@screenplay-video/native-win32-x64",
    ]);
  });

  test("stages unified screenplay-engine on darwin-arm64 without notices", () => {
    const { out, pkg } = arm64Plain;
    assert.equal(mode(join(out, "bin/screenplay-engine")), 0o755);
    assert.equal(readFileSync(join(out, "bin/screenplay-engine"), "utf8"), "engine-in\n");
    assert.equal(existsSync(join(out, "bin/screenplay-native")), false);
    assert.equal(existsSync(join(out, "bin/screenplay-gpu")), false);
    assert.equal(existsSync(join(out, "THIRD-PARTY-NOTICES-BLOOD.md")), false);
    assert.equal(pkg.name, "@screenplay-video/native-darwin-arm64");
    assert.equal(pkg.version, "1.2.3");
    assert.deepEqual(pkg.files, ["bin", "LICENSE"]);
    assert.match(pkg.description, /screenplay-engine/);
  });

  test("stages screenplay-engine and Blood notices on arm64, x64, and win32-x64", () => {
    assert.equal(mode(join(arm64WithNotices.out, "bin/screenplay-engine")), 0o755);
    assert.equal(
      readFileSync(join(arm64WithNotices.out, "THIRD-PARTY-NOTICES-BLOOD.md"), "utf8"),
      "notices-in.md\n",
    );
    assert.deepEqual(arm64WithNotices.pkg.files, [
      "bin",
      "LICENSE",
      "THIRD-PARTY-NOTICES-BLOOD.md",
    ]);

    assert.equal(mode(join(x64WithNotices.out, "bin/screenplay-engine")), 0o755);
    assert.equal(x64WithNotices.pkg.name, "@screenplay-video/native-darwin-x64");
    assert.deepEqual(x64WithNotices.pkg.files, ["bin", "LICENSE", "THIRD-PARTY-NOTICES-BLOOD.md"]);

    assert.equal(
      readFileSync(join(winWithNotices.out, "bin/screenplay-engine.exe"), "utf8"),
      "engine-in\n",
    );
    assert.equal(winWithNotices.pkg.name, "@screenplay-video/native-win32-x64");
    assert.deepEqual(winWithNotices.pkg.files, ["bin", "LICENSE", "THIRD-PARTY-NOTICES-BLOOD.md"]);
  });

  test("npm packs screenplay-engine executable with Blood notices", () => {
    assert.equal(packedArm64["bin/screenplay-engine"], 0o755);
    assert.ok("THIRD-PARTY-NOTICES-BLOOD.md" in packedArm64);
    assert.equal("bin/screenplay-native" in packedArm64, false);
    assert.equal("bin/screenplay-gpu" in packedArm64, false);
  });

  test("rejects the removed --gpu option", () => {
    assert.notEqual(legacyGpuFlag.status, 0);
  });
});
