#!/usr/bin/env node
/**
 * Stages the per-platform npm packages that ship the `screenplay-native` binary
 * (`@screenplay-video/native-darwin-arm64`, `darwin-x64`, `win32-x64`), and injects them as exact
 * `optionalDependencies` into the root `package.json` at publish time.
 *
 * Usage:
 *   node scripts/native-packages.mjs list
 *   node scripts/native-packages.mjs stage <target> <binaryPath> <outDir> [version]
 *   node scripts/native-packages.mjs add-optional-deps [version]
 */
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

export const TARGETS = {
  "darwin-arm64": {
    name: "@screenplay-video/native-darwin-arm64",
    os: "darwin",
    cpu: "arm64",
    bin: "screenplay-native",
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
  const [targetKey, binaryPath, outDir, version = rootPkg.version] = args;
  const spec = TARGETS[targetKey];
  if (!spec || !binaryPath || !outDir) {
    console.error(
      `Usage: node scripts/native-packages.mjs stage <${Object.keys(TARGETS).join("|")}> <binaryPath> <outDir> [version]`,
    );
    process.exit(1);
  }
  const dir = resolve(outDir);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "bin"), { recursive: true });

  const destBin = join(dir, "bin", spec.bin);
  copyFileSync(resolve(binaryPath), destBin);
  if (spec.os !== "win32") chmodSync(destBin, 0o755);

  copyFileSync(join(root, "LICENSE"), join(dir, "LICENSE"));
  copyFileSync(join(root, "native", "LICENSES.md"), join(dir, "LICENSES.md"));

  const pkg = {
    name: spec.name,
    version,
    description: `Prebuilt screenplay-native helper binary for ${spec.label}.`,
    license: rootPkg.license,
    author: rootPkg.author,
    homepage: rootPkg.homepage,
    bugs: rootPkg.bugs,
    repository: rootPkg.repository,
    os: [spec.os],
    cpu: [spec.cpu],
    files: ["bin", "LICENSE", "LICENSES.md"],
    publishConfig: { access: "public" },
  };
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  console.log(`Staged ${spec.name}@${version} -> ${dir}`);
} else if (cmd === "add-optional-deps") {
  const version = args[0] ?? rootPkg.version;
  const pkgFile = join(root, "package.json");
  const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
  pkg.optionalDependencies = Object.fromEntries(
    Object.values(TARGETS).map((t) => [t.name, version]),
  );
  writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);
  console.log(`Added optionalDependencies for @screenplay-video/native-*@${version}`);
} else {
  console.error("Unknown command. Use: list, stage, or add-optional-deps.");
  process.exit(1);
}
