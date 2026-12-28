#!/usr/bin/env node
/**
 * Stages the per-platform npm packages that ship the `screenplay-native` binary
 * (`@screenplay-video/native-darwin-arm64`, `darwin-x64`, `win32-x64`), and injects them as exact
 * `optionalDependencies` into the root `package.json` at publish time.
 *
 * The darwin-arm64 package also carries the optional `screenplay-gpu` binary, and the notices of
 * the Blood toolchain that built it, when `stage` is given them. Without it, screenplay renders
 * with Skia.
 *
 * Usage:
 *   node scripts/native-packages.mjs list
 *   node scripts/native-packages.mjs stage <target> <binaryPath> <outDir> [version]
 *     [--gpu <gpuBinaryPath> [--blood-notices <path>]]
 *   node scripts/native-packages.mjs add-optional-deps [version] [--targets win32-x64,...]
 */
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

export const TARGETS = {
  "darwin-arm64": {
    name: "@screenplay-video/native-darwin-arm64",
    os: "darwin",
    cpu: "arm64",
    bin: "screenplay-native",
    gpuBin: "screenplay-gpu",
    label: "macOS Apple Silicon",
  },
  "darwin-x64": {
    name: "@screenplay-video/native-darwin-x64",
    os: "darwin",
    cpu: "x64",
    bin: "screenplay-native",
    label: "macOS Intel",
  },
  "win32-x64": {
    name: "@screenplay-video/native-win32-x64",
    os: "win32",
    cpu: "x64",
    bin: "screenplay-native.exe",
    label: "Windows x64",
  },
};

const [cmd, ...args] = process.argv.slice(2);

if (cmd === "list") {
  for (const t of Object.values(TARGETS)) console.log(t.name);
} else if (cmd === "stage") {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { gpu: { type: "string" }, "blood-notices": { type: "string" } },
  });
  const [targetKey, binaryPath, outDir, version = rootPkg.version] = positionals;
  const { gpu, "blood-notices": bloodNotices } = values;
  const spec = TARGETS[targetKey];
  if (!spec || !binaryPath || !outDir) {
    console.error(
      `Usage: node scripts/native-packages.mjs stage <${Object.keys(TARGETS).join("|")}> <binaryPath> <outDir> [version] [--gpu <gpuBinaryPath> [--blood-notices <path>]]`,
    );
    process.exit(1);
  }
  if (gpu !== undefined && !spec.gpuBin) {
    console.error(`--gpu is only for darwin-arm64: ${spec.name} ships no screenplay-gpu.`);
    process.exit(1);
  }
  if (bloodNotices !== undefined && gpu === undefined) {
    console.error("--blood-notices goes with --gpu, the binary the notices are for.");
    process.exit(1);
  }
  const dir = resolve(outDir);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "bin"), { recursive: true });

  const destBin = join(dir, "bin", spec.bin);
  copyFileSync(resolve(binaryPath), destBin);
  if (spec.os !== "win32") chmodSync(destBin, 0o755);

  const files = ["bin", "LICENSE", "LICENSES.md"];
  if (gpu !== undefined) {
    const destGpu = join(dir, "bin", spec.gpuBin);
    copyFileSync(resolve(gpu), destGpu);
    chmodSync(destGpu, 0o755);
  }
  if (bloodNotices !== undefined) {
    copyFileSync(resolve(bloodNotices), join(dir, "THIRD-PARTY-NOTICES-BLOOD.md"));
    files.push("THIRD-PARTY-NOTICES-BLOOD.md");
  }

  copyFileSync(join(root, "LICENSE"), join(dir, "LICENSE"));
  copyFileSync(join(root, "native", "LICENSES.md"), join(dir, "LICENSES.md"));

  const pkg = {
    name: spec.name,
    version,
    description:
      gpu === undefined
        ? `Prebuilt screenplay-native helper binary for ${spec.label}.`
        : `Prebuilt screenplay-native helper and screenplay-gpu renderer binaries for ${spec.label}.`,
    license: rootPkg.license,
    author: rootPkg.author,
    homepage: rootPkg.homepage,
    bugs: rootPkg.bugs,
    repository: rootPkg.repository,
    os: [spec.os],
    cpu: [spec.cpu],
    files,
    publishConfig: { access: "public" },
  };
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  console.log(`Staged ${spec.name}@${version} -> ${dir}`);
} else if (cmd === "add-optional-deps") {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { targets: { type: "string" } },
  });
  const version = positionals[0] ?? rootPkg.version;
  const selectedKeys = values.targets
    ? values.targets
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : Object.keys(TARGETS);
  const selected = selectedKeys.map((key) => {
    const spec = TARGETS[key];
    if (!spec) {
      console.error(
        `Unknown target "${key}". Expected one of: ${Object.keys(TARGETS).join(", ")}.`,
      );
      process.exit(1);
    }
    return spec;
  });
  const pkgFile = join(root, "package.json");
  const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
  pkg.optionalDependencies = Object.fromEntries(selected.map((t) => [t.name, version]));
  writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);
  console.log(
    `Added optionalDependencies for ${selected.map((t) => `${t.name}@${version}`).join(", ")}`,
  );
} else {
  console.error("Unknown command. Use: list, stage, or add-optional-deps.");
  process.exit(1);
}
