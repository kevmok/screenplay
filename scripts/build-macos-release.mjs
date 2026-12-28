#!/usr/bin/env node
/**
 * Builds, signs, smoke-tests, stages, and uploads the macOS native packages
 * (`@screenplay-video/native-darwin-arm64` including Blood `screenplay-gpu`, and
 * `@screenplay-video/native-darwin-x64`) from an Apple Silicon Mac so GitHub Releases
 * never wait on GitHub's hosted macOS runner pool.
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

const cargoToml = readFileSync(join(root, "native", "screenplay-native", "Cargo.toml"), "utf8");
const cargoVersion = /^version\s*=\s*"([^"]+)"/m.exec(cargoToml)?.[1];
if (cargoVersion !== version) {
  fail(`native/screenplay-native/Cargo.toml version (${cargoVersion}) does not match ${version}.`);
}

const gpuPkg = readFileSync(join(root, "blood-render", "screenplay_gpu", "package.blood"), "utf8");
const gpuPkgVersion = /^\s*version:\s*"([^"]+)"/m.exec(gpuPkg)?.[1];
if (gpuPkgVersion !== version) {
  fail(
    `blood-render/screenplay_gpu/package.blood version (${gpuPkgVersion}) does not match ${version}.`,
  );
}

const env = {
  ...process.env,
  PATH: `${join(homedir(), ".cargo", "bin")}:${join(homedir(), ".blood", "bin")}:${process.env.PATH ?? ""}`,
  COPYFILE_DISABLE: "1",
};

const installedTargets = run("rustup", ["target", "list", "--installed"], { cwd: root, env });
if (!installedTargets.split(/\r?\n/).includes("x86_64-apple-darwin")) {
  console.log("Installing Rust target x86_64-apple-darwin...");
  runInherit("rustup", ["target", "add", "x86_64-apple-darwin"], { cwd: root, env });
}

console.log(
  `==> Testing and building screenplay-native (${version}) for darwin-arm64 and darwin-x64...`,
);
const nativeDir = join(root, "native");
runInherit("cargo", ["test", "--release", "--locked"], { cwd: nativeDir, env });
runInherit("cargo", ["build", "--release", "--locked"], { cwd: nativeDir, env });
runInherit("cargo", ["build", "--release", "--locked", "--target", "x86_64-apple-darwin"], {
  cwd: nativeDir,
  env,
});

const arm64Native = join(nativeDir, "target", "release", "screenplay-native");
const x64Native = join(nativeDir, "target", "x86_64-apple-darwin", "release", "screenplay-native");

const bloodVersionOut = run("blood", ["--version"], { cwd: root, env }).trim();
const bloodVer = /^blood\s+([0-9]+\.[0-9]+\.[0-9]+[^\s]*)/.exec(bloodVersionOut)?.[1];
if (!bloodVer) fail(`Could not parse Blood toolchain version from "${bloodVersionOut}".`);
console.log(`==> Testing and building screenplay-gpu (${version}) with Blood ${bloodVer}...`);

const bloodDir = join(root, "blood-render");
const gpuBinary = join(bloodDir, "target", "screenplay-gpu");
mkdirSync(dirname(gpuBinary), { recursive: true });
runInherit("blood", ["test"], { cwd: bloodDir, env });
runInherit("blood", ["pkg", "fetch"], { cwd: bloodDir, env });
runInherit("blood", ["build", "screenplay_gpu.main", "--opt", "3", "-o", gpuBinary], {
  cwd: bloodDir,
  env,
});

const noticesCandidates = [
  join(bloodDir, "THIRD-PARTY-NOTICES-BLOOD.md"),
  join(homedir(), ".blood", "toolchains", `v${bloodVer}`, "THIRD-PARTY-NOTICES.md"),
];
const noticesPath = noticesCandidates.find((p) => existsSync(p));
if (!noticesPath) {
  fail(`Could not find Blood THIRD-PARTY-NOTICES.md in: ${noticesCandidates.join(", ")}`);
}

console.log("==> Signing and verifying macOS binaries...");
for (const [bin, expectedArch] of [
  [arm64Native, "arm64"],
  [gpuBinary, "arm64"],
  [x64Native, "x86_64"],
]) {
  runInherit("codesign", ["--force", "--sign", "-", bin], { cwd: root, env });
  runInherit("codesign", ["--verify", bin], { cwd: root, env });
  const fileInfo = run("file", [bin], { cwd: root, env });
  if (!fileInfo.includes(expectedArch)) {
    fail(`Expected ${bin} to be ${expectedArch}, got: ${fileInfo.trim()}`);
  }
}

console.log("==> Smoke testing arm64 binaries...");
const helloOut = execFileSync(arm64Native, [], {
  input: '{"id":1,"cmd":"hello"}\n',
  encoding: "utf8",
  env,
});
if (!helloOut.includes('"ok":true')) {
  fail(`screenplay-native hello smoke test failed: ${helloOut}`);
}
const gpuVerOut = run(gpuBinary, ["--version"], { cwd: root, env }).trim();
console.log(`   ${gpuVerOut}`);
if (!gpuVerOut.includes(`screenplay-gpu ${version}`)) {
  fail(
    `Expected screenplay-gpu --version to contain "screenplay-gpu ${version}", got "${gpuVerOut}".`,
  );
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
      arm64Native,
      arm64Stage,
      version,
      "--gpu",
      gpuBinary,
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
      x64Native,
      x64Stage,
      version,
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
        `Draft release staging locally built macOS binaries for ${version}.`,
      ];
      if (version.includes("-")) args.push("--prerelease");
      args.push(arm64Tgz, x64Tgz, sumsFile);
      runInherit("gh", args, { cwd: root, env });
    }
    console.log(
      `\nUploaded macOS release assets for ${tag}. Next step:\n\n  git push --atomic origin main ${tag}\n`,
    );
  }
} finally {
  if (!persistentOut && !values["no-upload"]) {
    rmSync(workDir, { recursive: true, force: true });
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
