import { afterAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXPECTED_NATIVE_PACKAGES, checkRelease } from "../scripts/release-check.mjs";

const dir = mkdtempSync(join(tmpdir(), "screenplay-release-check-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function makeFixture(
  name: string,
  opts: {
    version?: string;
    optionalDependencies?: Record<string, string> | null;
    nativePkgVersion?: string;
    gpuPkgVersion?: string;
    nativeBanner?: string;
    gpuBanner?: string;
    changelog?: string;
  } = {},
) {
  const version = opts.version ?? "1.2.3";
  const root = join(dir, name);
  mkdirSync(join(root, "blood-render", "blood_native", "src"), { recursive: true });
  mkdirSync(join(root, "blood-render", "screenplay_gpu", "src"), { recursive: true });

  const pkg: Record<string, unknown> = { name: "screenplay-video", version };
  if (opts.optionalDependencies === undefined) {
    pkg.optionalDependencies = Object.fromEntries(
      EXPECTED_NATIVE_PACKAGES.map((n) => [n, version]),
    );
  } else if (opts.optionalDependencies !== null) {
    pkg.optionalDependencies = opts.optionalDependencies;
  }
  writeFileSync(join(root, "package.json"), JSON.stringify(pkg, null, 2));
  writeFileSync(
    join(root, "blood-render", "blood_native", "package.blood"),
    `Package {\n    name: "blood_native"\n    version: "${opts.nativePkgVersion ?? version}"\n}\n`,
  );
  writeFileSync(
    join(root, "blood-render", "screenplay_gpu", "package.blood"),
    `Package {\n    name: "screenplay_gpu"\n    version: "${opts.gpuPkgVersion ?? version}"\n}\n`,
  );
  writeFileSync(
    join(root, "blood-render", "blood_native", "src", "main.blood"),
    `namespace blood_native\n\npriv const ENGINE_VERSION: str = "${opts.nativeBanner ?? version}"\n`,
  );
  writeFileSync(
    join(root, "blood-render", "screenplay_gpu", "src", "main.blood"),
    `namespace screenplay_gpu\n\npriv const ENGINE_VERSION: str = "${opts.gpuBanner ?? version}"\n`,
  );
  writeFileSync(
    join(root, "CHANGELOG.md"),
    opts.changelog ?? `# Changelog\n\n## Unreleased\n\n## ${version}\n\n- Changes.\n`,
  );
  return root;
}

describe("scripts/release-check.mjs", () => {
  test("passes when tag, package.json, optionalDependencies, Blood files, and CHANGELOG match", () => {
    const root = makeFixture("ok");
    const result = checkRelease({ root, tag: "v1.2.3" });
    assert.equal(result.ok, true);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.warnings, []);
  });

  test("fails when optionalDependencies are missing in strict mode, warns when allowed", () => {
    const root = makeFixture("missing-opt", { optionalDependencies: null });
    const strict = checkRelease({ root, tag: "v1.2.3" });
    assert.equal(strict.ok, false);
    assert.match(strict.errors[0]!, /optionalDependencies/);

    const legacy = checkRelease({ root, tag: "v1.2.3", allowMissingOptionalDeps: true });
    assert.equal(legacy.ok, true);
    assert.equal(legacy.warnings.length, 1);
  });

  test("fails on mismatched tag, optionalDependencies, Blood package/banner, and empty CHANGELOG", () => {
    const root = makeFixture("bad", {
      optionalDependencies: {
        "@screenplay-video/native-darwin-arm64": "1.2.2",
        "@screenplay-video/native-darwin-x64": "1.2.3",
        "@screenplay-video/native-win32-x64": "1.2.3",
      },
      nativePkgVersion: "1.2.0",
      gpuBanner: "1.1.9",
      changelog: "# Changelog\n\n## Unreleased\n\n## 1.2.3\n\n## 1.2.2\n\n- Old.\n",
    });
    const result = checkRelease({ root, tag: "v9.9.9" });
    assert.equal(result.ok, false);
    assert.equal(result.errors.length, 5);
  });
});
