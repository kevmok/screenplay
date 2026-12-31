#!/usr/bin/env node
/**
 * Stages the per-platform npm packages that ship the unified Blood `screenplay-engine` binary
 * (`@screenplay-video/native-darwin-arm64`, `darwin-x64`, `win32-x64`), and verifies (or updates
 * for emergency `skip_macos=true` releases) `optionalDependencies` in the root `package.json`.
 * Normal releases commit `optionalDependencies` in `scripts/release.mjs`.
 *
 * Usage:
 *   node scripts/native-packages.mjs list
 *   node scripts/native-packages.mjs stage <target> <binaryPath> <outDir> [version]
 *     [--blood-notices <path>]
 *   node scripts/native-packages.mjs verify-optional-deps [version] [--targets win32-x64,...]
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
    bin: "screenplay-engine",
    label: "macOS Apple Silicon",
    description:
      "Prebuilt Blood screenplay-engine binary (native automation + Metal GPU renderer) for macOS Apple Silicon.",
  },
  "darwin-x64": {
    name: "@screenplay-video/native-darwin-x64",
    os: "darwin",
    cpu: "x64",
    bin: "screenplay-engine",
    label: "macOS Intel",
    description:
      "Prebuilt Blood screenplay-engine binary (native automation + Metal GPU renderer) for macOS Intel.",
  },
  "win32-x64": {
    name: "@screenplay-video/native-win32-x64",
    os: "win32",
    cpu: "x64",
    bin: "screenplay-engine.exe",
    label: "Windows x64",
    description: "Prebuilt Blood screenplay-engine binary for Windows x64.",
  },
};

function selectTargets(rawTargets) {
  const selectedKeys = rawTargets
    ? rawTargets
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : Object.keys(TARGETS);
  return selectedKeys.map((key) => {
    const spec = TARGETS[key];
    if (!spec) {
      console.error(
        `Unknown target "${key}". Expected one of: ${Object.keys(TARGETS).join(", ")}.`,
      );
      process.exit(1);
    }
    return spec;
  });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [cmd, ...args] = process.argv.slice(2);

  if (cmd === "list") {
    for (const t of Object.values(TARGETS)) console.log(t.name);
  } else if (cmd === "stage") {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { "blood-notices": { type: "string" } },
    });
    const [targetKey, binaryPath, outDir, version = rootPkg.version] = positionals;
    const bloodNotices = values["blood-notices"];
    const spec = TARGETS[targetKey];
    if (!spec || !binaryPath || !outDir) {
      console.error(
        `Usage: node scripts/native-packages.mjs stage <${Object.keys(TARGETS).join("|")}> <binaryPath> <outDir> [version] [--blood-notices <path>]`,
      );
      process.exit(1);
    }
    const dir = resolve(outDir);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "bin"), { recursive: true });

    const destBin = join(dir, "bin", spec.bin);
    copyFileSync(resolve(binaryPath), destBin);
    if (spec.os !== "win32") chmodSync(destBin, 0o755);

    const files = ["bin", "LICENSE"];
    copyFileSync(join(root, "LICENSE"), join(dir, "LICENSE"));
    if (bloodNotices !== undefined) {
      copyFileSync(resolve(bloodNotices), join(dir, "THIRD-PARTY-NOTICES-BLOOD.md"));
      files.push("THIRD-PARTY-NOTICES-BLOOD.md");
    }

    const pkg = {
      name: spec.name,
      version,
      description: spec.description,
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
  } else if (cmd === "verify-optional-deps") {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { targets: { type: "string" } },
    });
    const version = positionals[0] ?? rootPkg.version;
    const selected = selectTargets(values.targets);
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const optDeps = pkg.optionalDependencies ?? {};
    const mismatches = [];
    for (const t of selected) {
      if (optDeps[t.name] !== version) {
        mismatches.push(
          `${t.name}: got "${optDeps[t.name] ?? "<missing>"}", expected "${version}"`,
        );
      }
    }
    const allowedNames = new Set(selected.map((t) => t.name));
    for (const name of Object.keys(optDeps)) {
      if (name.startsWith("@screenplay-video/native-") && !allowedNames.has(name)) {
        mismatches.push(`unexpected optionalDependency "${name}"`);
      }
    }
    if (mismatches.length > 0) {
      console.error(
        `optionalDependencies mismatch:\n${mismatches.map((m) => `  - ${m}`).join("\n")}`,
      );
      process.exit(1);
    }
    console.log(
      `Verified optionalDependencies for ${selected.map((t) => `${t.name}@${version}`).join(", ")}`,
    );
  } else if (cmd === "add-optional-deps") {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { targets: { type: "string" } },
    });
    const version = positionals[0] ?? rootPkg.version;
    const selected = selectTargets(values.targets);
    const desired = Object.fromEntries(selected.map((t) => [t.name, version]));
    const pkgFile = join(root, "package.json");
    const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
    const current = JSON.stringify(pkg.optionalDependencies ?? {});
    if (current === JSON.stringify(desired)) {
      console.log(
        `optionalDependencies already match ${selected.map((t) => `${t.name}@${version}`).join(", ")}`,
      );
    } else {
      pkg.optionalDependencies = desired;
      writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);
      console.log(
        `Updated optionalDependencies for ${selected.map((t) => `${t.name}@${version}`).join(", ")}`,
      );
    }
  } else {
    console.error("Unknown command. Use: list, stage, verify-optional-deps, or add-optional-deps.");
    process.exit(1);
  }
}
