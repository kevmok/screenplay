#!/usr/bin/env node
// Cuts a release: `bun run release 0.3.1`.
//
// On a clean main, it sets package.json's version, renames CHANGELOG.md's `## Unreleased` to
// `## <version>` under a fresh empty `## Unreleased`, commits that as "Release <version>", and tags
// it `v<version>`. It never pushes: it prints the push command, and pushing the tag runs
// .github/workflows/release.yml, which publishes to npm and makes the GitHub release.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const version = process.argv[2]?.replace(/^v/, "");
const semver = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;
if (!version || !semver.test(version))
  fail("Usage: bun run release <version>, such as `bun run release 0.3.1`.");

const root = git("rev-parse", "--show-toplevel");
process.chdir(root);
const pkgFile = join(root, "package.json");
const changelogFile = join(root, "CHANGELOG.md");
const pkgText = readFileSync(pkgFile, "utf8");
const current = JSON.parse(pkgText).version;
const tag = `v${version}`;

if (git("status", "--porcelain"))
  fail(
    "The working tree has changes. Commit or remove them first, so the release commit holds only the release.",
  );
const branch = git("rev-parse", "--abbrev-ref", "HEAD");
if (branch !== "main") fail(`On ${branch}. Releases are cut from main: \`git switch main\`.`);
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

// A text edit, so package.json keeps its formatting.
const versionLine = /^(\s*"version":\s*")[^"]+(")/m;
if (!versionLine.test(pkgText)) fail('package.json has no "version" line.');
writeFileSync(pkgFile, pkgText.replace(versionLine, `$1${version}$2`));

// Keep the Rust native helper and Blood GPU renderer versions in sync with the npm release.
const cargoTomlFile = join(root, "native", "screenplay-native", "Cargo.toml");
const cargoLockFile = join(root, "native", "Cargo.lock");
const gpuPkgFile = join(root, "blood-render", "screenplay_gpu", "package.blood");
const gpuMainFile = join(root, "blood-render", "screenplay_gpu", "src", "main.blood");
const cargoToml = readFileSync(cargoTomlFile, "utf8");
const cargoLock = readFileSync(cargoLockFile, "utf8");
const gpuPkg = readFileSync(gpuPkgFile, "utf8");
const gpuMain = readFileSync(gpuMainFile, "utf8");
writeFileSync(cargoTomlFile, cargoToml.replace(/^(version\s*=\s*")[^"]+(")/m, `$1${version}$2`));
writeFileSync(
  cargoLockFile,
  cargoLock.replace(/(name = "screenplay-native"\r?\nversion = ")[^"]+(")/, `$1${version}$2`),
);
const gpuPkgPattern = /^(\s*version:\s*")[^"]+(")/m;
if (!gpuPkgPattern.test(gpuPkg)) fail("blood-render/screenplay_gpu/package.blood has no version.");
writeFileSync(gpuPkgFile, gpuPkg.replace(gpuPkgPattern, `$1${version}$2`));
const gpuMainPattern = /(screenplay-gpu )[^\\"]+(\\n)/;
if (!gpuMainPattern.test(gpuMain))
  fail("blood-render/screenplay_gpu/src/main.blood has no --version banner.");
writeFileSync(gpuMainFile, gpuMain.replace(gpuMainPattern, `$1${version}$2`));

writeFileSync(
  changelogFile,
  changelog.slice(0, unreleased.index) +
    `## Unreleased\n\n## ${version}` +
    changelog.slice(unreleased.index + unreleased[0].length),
);

git(
  "add",
  "package.json",
  "CHANGELOG.md",
  "native/screenplay-native/Cargo.toml",
  "native/Cargo.lock",
  "blood-render/screenplay_gpu/package.blood",
  "blood-render/screenplay_gpu/src/main.blood",
);
git("commit", "--quiet", "-m", `Release ${version}`);
git("tag", "-a", tag, "-m", `screenplay-video ${version}`);

console.log(`Committed "Release ${version}" and tagged ${tag}. Nothing is pushed yet.

Build and upload the macOS native + Blood GPU binaries on Apple Silicon, then push both:

  bun run build:macos-release ${version}
  git push --atomic origin main ${tag}

The tag runs .github/workflows/release.yml, which checks Linux, builds Windows, pulls the staged
macOS tarballs, publishes all packages to npm, and publishes the GitHub release. To undo before
pushing: git tag -d ${tag} && git reset --hard HEAD~1`);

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
