#!/usr/bin/env node
/**
 * Local/emergency fallback: builds, ad-hoc signs, smoke-tests, stages, and uploads the unified
 * Blood `screenplay-engine` macOS packages (`@screenplay-video/native-darwin-arm64` and
 * `@screenplay-video/native-darwin-x64`) from an Apple Silicon Mac. Normal releases build these
 * directly in CI on `macos-26`; pass `use_draft_macos=true` on `workflow_dispatch` to consume
 * draft assets produced by this script.
 *
 * Usage:
 *   bun run build:macos-release [version] [--no-upload] [--out <dir>]
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const PINNED_BLOOD_VERSION = "0.0.25";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    "no-upload": { type: "boolean", default: false },
    out: { type: "string" },
  },
});

if (process.platform !== "darwin" || process.arch !== "arm64") {
  fail(
    `build-macos-release must run on Apple Silicon macOS (darwin/arm64), not ${process.platform}/${process.arch}.`,
  );
}

const pkgJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const pkgVersion = pkgJson.version;
const version = (positionals[0] ?? pkgVersion).replace(/^v/, "");
const tag = `v${version}`;
const repoSlug = resolveRepoSlug(pkgJson.repository?.url);

if (version !== pkgVersion) {
  fail(
    `Requested version ${version} does not match package.json (${pkgVersion}). Run \`bun run release ${version}\` first.`,
  );
}

for (const relPkg of [
  join("blood-render", "blood_native", "package.blood"),
  join("blood-render", "screenplay_gpu", "package.blood"),
]) {
  const text = readFileSync(join(root, relPkg), "utf8");
  const ver = /^\s*version:\s*"([^"]+)"/m.exec(text)?.[1];
  if (ver !== version) {
    fail(`${relPkg} version (${ver}) does not match ${version}.`);
  }
}

const env = {
  ...process.env,
  PATH: `${join(homedir(), ".blood", "bin")}:${process.env.PATH ?? ""}`,
  COPYFILE_DISABLE: "1",
  MACOSX_DEPLOYMENT_TARGET: "15.0",
};

const bloodVersionOut = run("blood", ["--version"], { cwd: root, env }).trim();
const bloodVer = /^blood\s+([0-9]+\.[0-9]+\.[0-9]+[^\s]*)/.exec(bloodVersionOut)?.[1];
if (!bloodVer) fail(`Could not parse Blood toolchain version from "${bloodVersionOut}".`);
if (bloodVer !== PINNED_BLOOD_VERSION) {
  fail(
    `Expected pinned Blood ${PINNED_BLOOD_VERSION}, found ${bloodVer} (${bloodVersionOut}). Update ~/.blood/bin or PINNED_BLOOD_VERSION.`,
  );
}
const sdkVersion = run("xcrun", ["--show-sdk-version"], { cwd: root, env }).trim();
console.log(
  `==> Testing, checking, linting, and building unified screenplay-engine (${version}) with Blood ${bloodVer}, macOS SDK ${sdkVersion}, MACOSX_DEPLOYMENT_TARGET=${env.MACOSX_DEPLOYMENT_TARGET}...`,
);

const bloodDir = join(root, "blood-render");
const targetDir = join(bloodDir, "target");
mkdirSync(targetDir, { recursive: true });
const arm64Engine = join(targetDir, "screenplay-engine");
const x64Engine = join(targetDir, "screenplay-engine-x64");

runInherit("blood", ["pkg", "fetch"], { cwd: bloodDir, env });
runInherit("blood", ["test"], { cwd: bloodDir, env });
runInherit("blood", ["check"], { cwd: bloodDir, env });
runInherit("blood", ["lint"], { cwd: bloodDir, env });
runInherit("blood", ["build", "screenplay_gpu.main", "--opt", "3", "-o", arm64Engine], {
  cwd: bloodDir,
  env,
});
runInherit(
  "blood",
  [
    "build",
    "screenplay_gpu.main",
    "--opt",
    "3",
    "--target",
    "x86_64-apple-darwin",
    "-o",
    x64Engine,
  ],
  { cwd: bloodDir, env },
);

const noticesCandidates = [
  join(bloodDir, "THIRD-PARTY-NOTICES-BLOOD.md"),
  join(homedir(), ".blood", "toolchains", `v${bloodVer}`, "THIRD-PARTY-NOTICES.md"),
];
const noticesPath = noticesCandidates.find((p) => existsSync(p));
if (!noticesPath) {
  fail(`Could not find Blood THIRD-PARTY-NOTICES.md in: ${noticesCandidates.join(", ")}`);
}

console.log("==> Ad-hoc signing and verifying macOS arm64 and x64 binaries...");
for (const [bin, expectedArch] of [
  [arm64Engine, "arm64"],
  [x64Engine, "x86_64"],
]) {
  runInherit("codesign", ["--force", "--sign", "-", bin], { cwd: root, env });
  runInherit("codesign", ["--verify", "--strict", bin], { cwd: root, env });
  const fileInfo = run("file", [bin], { cwd: root, env });
  if (!fileInfo.includes(expectedArch)) {
    fail(`Expected ${bin} to be ${expectedArch}, got: ${fileInfo.trim()}`);
  }
  const otoolOut = run("otool", ["-l", bin], { cwd: root, env });
  const minos = /cmd LC_BUILD_VERSION[\s\S]*?\bminos\s+([0-9.]+)/.exec(otoolOut)?.[1];
  console.log(`   ${bin} (${expectedArch}, minos=${minos ?? "unknown"})`);
}

console.log("==> Smoke testing arm64 screenplay-engine...");
smokeTest(arm64Engine, []);

if (hasRosetta(env)) {
  console.log("==> Smoke testing x86_64 screenplay-engine via Rosetta...");
  smokeTest("arch", ["-x86_64", x64Engine]);
} else {
  console.warn("Rosetta unavailable; skipping x86_64 runtime smoke test.");
}

const persistentOut = values.out ? resolve(values.out) : undefined;
const workDir = persistentOut ?? mkdtempSync(join(tmpdir(), `screenplay-macos-${version}-`));
mkdirSync(workDir, { recursive: true });

try {
  const arm64Stage = join(workDir, "native-darwin-arm64");
  const x64Stage = join(workDir, "native-darwin-x64");
  runInherit(
    process.execPath,
    [
      join(root, "scripts", "native-packages.mjs"),
      "stage",
      "darwin-arm64",
      arm64Engine,
      arm64Stage,
      version,
      "--blood-notices",
      noticesPath,
    ],
    { cwd: root, env },
  );
  runInherit(
    process.execPath,
    [
      join(root, "scripts", "native-packages.mjs"),
      "stage",
      "darwin-x64",
      x64Engine,
      x64Stage,
      version,
      "--blood-notices",
      noticesPath,
    ],
    { cwd: root, env },
  );

  const arm64Tgz = join(workDir, "native-darwin-arm64.tar.gz");
  const x64Tgz = join(workDir, "native-darwin-x64.tar.gz");
  runInherit("tar", ["-czf", arm64Tgz, "-C", workDir, "native-darwin-arm64"], { cwd: root, env });
  runInherit("tar", ["-czf", x64Tgz, "-C", workDir, "native-darwin-x64"], { cwd: root, env });

  const sumsFile = join(workDir, "native-darwin-SHA256SUMS.txt");
  const sums = [arm64Tgz, x64Tgz]
    .map((file) => `${sha256(file)}  ${file.split("/").pop()}`)
    .join("\n");
  writeFileSync(sumsFile, `${sums}\n`);
  console.log("==> Packed macOS release tarballs:\n" + sums);

  if (values["no-upload"]) {
    console.log(`Skipping GitHub upload (--no-upload). Files kept in: ${workDir}`);
  } else {
    console.log(`==> Uploading macOS tarballs to GitHub Release ${tag} (${repoSlug})...`);
    const existing = hasRelease(tag, repoSlug, env);
    if (existing) {
      runInherit(
        "gh",
        ["release", "upload", tag, "--repo", repoSlug, "--clobber", arm64Tgz, x64Tgz, sumsFile],
        { cwd: root, env },
      );
    } else {
      const args = [
        "release",
        "create",
        tag,
        "--repo",
        repoSlug,
        "--draft",
        "--target",
        "main",
        "--title",
        version,
        "--notes",
        `Draft release staging locally built Blood macOS binaries for ${version}.`,
      ];
      if (version.includes("-")) args.push("--prerelease");
      args.push(arm64Tgz, x64Tgz, sumsFile);
      runInherit("gh", args, { cwd: root, env });
    }
    console.log(
      `\nUploaded macOS release assets for ${tag}. Dispatch release.yml with use_draft_macos=true to consume them.`,
    );
  }
} finally {
  if (!persistentOut && !values["no-upload"]) {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function smokeTest(bin, prefixArgs) {
  const verOut = run(bin, [...prefixArgs, "--version"], { cwd: root, env }).trim();
  console.log(`   ${verOut}`);
  if (!verOut.includes(`screenplay-engine ${version}`)) {
    fail(
      `Expected screenplay-engine --version to contain "screenplay-engine ${version}", got "${verOut}".`,
    );
  }
  const helloOut = execFileSync(bin, [...prefixArgs, "native"], {
    input: '{"id":1,"cmd":"hello"}\n{"id":2,"cmd":"quit"}\n',
    encoding: "utf8",
    env,
  });
  if (!helloOut.includes('"ok":true') || !helloOut.includes('"os":"macos"')) {
    fail(`screenplay-engine native hello smoke test failed: ${helloOut}`);
  }
  runInherit(bin, [...prefixArgs, "preview", "--smoke"], { cwd: root, env });
}

function hasRosetta(childEnv) {
  try {
    execFileSync("arch", ["-x86_64", "/usr/bin/true"], {
      cwd: root,
      env: childEnv,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

function resolveRepoSlug(fallbackUrl) {
  const urls = [];
  try {
    urls.push(run("git", ["remote", "get-url", "origin"], { cwd: root }).trim());
  } catch {
    // Fallback to package.json repository URL when git origin is absent.
  }
  if (fallbackUrl) urls.push(fallbackUrl);
  for (const url of urls) {
    const m = /github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/.exec(url);
    if (m) return m[1];
  }
  fail("Could not determine GitHub owner/repo from git origin remote or package.json.");
}

function hasRelease(tagName, repo, childEnv) {
  try {
    execFileSync("gh", ["release", "view", tagName, "--repo", repo], {
      cwd: root,
      env: childEnv,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function run(bin, args, opts) {
  return execFileSync(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
}

function runInherit(bin, args, opts) {
  execFileSync(bin, args, { stdio: "inherit", ...opts });
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
