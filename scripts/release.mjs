#!/usr/bin/env node
// Cuts a release: `bun run release 0.8.3 [--push]`.
//
// On a clean main matching origin/main, it sets package.json's version and committed
// optionalDependencies (all three @screenplay-video/native-* packages pinned to the exact release
// version), updates the Blood engine package versions and ENGINE_VERSION banners, renames
// CHANGELOG.md's `## Unreleased` to `## <version>` under a fresh empty `## Unreleased`, runs
// `scripts/release-check.mjs`, commits that as "Release <version>", and tags it `v<version>`.
// With `--push`, it pushes `main` and `v<version>` atomically.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { EXPECTED_NATIVE_PACKAGES, checkRelease } from "./release-check.mjs";

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    push: { type: "boolean", default: false },
  },
});

const version = positionals[0]?.replace(/^v/, "");
const semver = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;
if (!version || !semver.test(version))
  fail("Usage: bun run release <version> [--push], such as `bun run release 0.8.3 --push`.");

const root = git("rev-parse", "--show-toplevel");
process.chdir(root);
const pkgFile = join(root, "package.json");
const changelogFile = join(root, "CHANGELOG.md");
const pkgText = readFileSync(pkgFile, "utf8");
const pkg = JSON.parse(pkgText);
const current = pkg.version;
const tag = `v${version}`;

if (git("status", "--porcelain"))
  fail(
    "The working tree has changes. Commit or remove them first, so the release commit holds only the release.",
  );
const branch = git("rev-parse", "--abbrev-ref", "HEAD");
if (branch !== "main") fail(`On ${branch}. Releases are cut from main: \`git switch main\`.`);

// Ensure local main matches origin/main before cutting a release commit/tag.
try {
  git("fetch", "origin", "main", "--tags", "--quiet");
} catch (err) {
  fail(`Failed to fetch origin/main and tags: ${err.message}`);
}
const headSha = git("rev-parse", "HEAD");
const originMainSha = git("rev-parse", "origin/main");
if (headSha !== originMainSha) {
  fail(
    `Local main (${headSha.slice(0, 7)}) does not match origin/main (${originMainSha.slice(0, 7)}). Pull or push first so the release commit starts from origin/main.`,
  );
}

if (git("tag", "--list", tag)) fail(`The tag ${tag} already exists.`);
if (compare(version, current) <= 0) fail(`${version} is not above package.json's ${current}.`);

const changelog = readFileSync(changelogFile, "utf8");
const unreleased = /^## Unreleased[ \t]*$/m.exec(changelog);
if (!unreleased) fail("CHANGELOG.md has no `## Unreleased` heading to release.");
if (new RegExp(`^## ${version.replaceAll(".", "\\.")}\\s*$`, "m").test(changelog))
  fail(`CHANGELOG.md already has a \`## ${version}\` section.`);
const after = changelog.slice(unreleased.index + unreleased[0].length);
const section = after
  .slice(0, after.search(/^## /m) === -1 ? undefined : after.search(/^## /m))
  .trim();
if (!section)
  fail("The `## Unreleased` section of CHANGELOG.md is empty: there is nothing to release.");

// Commit pinned optionalDependencies alongside the version bump so tag and npm tarball manifests match.
pkg.version = version;
pkg.optionalDependencies = Object.fromEntries(
  EXPECTED_NATIVE_PACKAGES.map((name) => [name, version]),
);
writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);

// Keep the Blood engine packages and --version banners in sync with the npm release.
const nativePkgFile = join(root, "blood-render", "blood_native", "package.blood");
const nativeMainFile = join(root, "blood-render", "blood_native", "src", "main.blood");
const gpuPkgFile = join(root, "blood-render", "screenplay_gpu", "package.blood");
const gpuMainFile = join(root, "blood-render", "screenplay_gpu", "src", "main.blood");
const pkgPattern = /^(\s*version:\s*")[^"]+(")/m;
const bannerPattern = /^(priv const ENGINE_VERSION: str = ")[^"]+(")/m;

for (const file of [nativePkgFile, gpuPkgFile]) {
  const text = readFileSync(file, "utf8");
  if (!pkgPattern.test(text)) fail(`${file} has no version line.`);
  writeFileSync(file, text.replace(pkgPattern, `$1${version}$2`));
}
for (const file of [nativeMainFile, gpuMainFile]) {
  const text = readFileSync(file, "utf8");
  if (!bannerPattern.test(text)) fail(`${file} has no ENGINE_VERSION constant.`);
  writeFileSync(file, text.replace(bannerPattern, `$1${version}$2`));
}

writeFileSync(
  changelogFile,
  changelog.slice(0, unreleased.index) +
    `## Unreleased\n\n## ${version}` +
    changelog.slice(unreleased.index + unreleased[0].length),
);

const check = checkRelease({ root, tag });
if (!check.ok) {
  fail(`Release manifest check failed:\n${check.errors.map((e) => `  - ${e}`).join("\n")}`);
}

git(
  "add",
  "package.json",
  "CHANGELOG.md",
  "blood-render/blood_native/package.blood",
  "blood-render/blood_native/src/main.blood",
  "blood-render/screenplay_gpu/package.blood",
  "blood-render/screenplay_gpu/src/main.blood",
);
git("commit", "--quiet", "-m", `Release ${version}`);
git("tag", "-a", tag, "-m", `screenplay-video ${version}`);

if (values.push) {
  console.log(`Committed "Release ${version}" and tagged ${tag}. Pushing atomically...`);
  execFileSync("git", ["push", "--atomic", "origin", "main", tag], { stdio: "inherit" });
  console.log(
    `Pushed main and ${tag}. .github/workflows/release.yml will validate, build Windows + macOS binaries, publish to npm, and publish the GitHub release.`,
  );
} else {
  console.log(`Committed "Release ${version}" and tagged ${tag}. Nothing is pushed yet.

Push both to trigger .github/workflows/release.yml (builds Windows + macOS on CI, publishes all packages to npm, and publishes the GitHub release):

  git push --atomic origin main ${tag}

Emergency local macOS fallback (only needed with workflow_dispatch use_draft_macos=true):

  bun run build:macos-release ${version}

To undo before pushing: git tag -d ${tag} && git reset --hard HEAD~1`);
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Compare two versions: negative, zero or positive. A prerelease sorts before its release. */
function compare(a, b) {
  const [pa, pb] = [semver.exec(a), semver.exec(b)];
  if (!pb) fail(`package.json's version, ${b}, is not a version this script can compare.`);
  for (let i = 1; i <= 3; i++)
    if (Number(pa[i]) !== Number(pb[i])) return Number(pa[i]) - Number(pb[i]);
  if (pa[4] === pb[4]) return 0;
  if (!pa[4]) return 1;
  if (!pb[4]) return -1;
  return pa[4] < pb[4] ? -1 : 1;
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
