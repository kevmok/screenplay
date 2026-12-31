#!/usr/bin/env node
/**
 * Verifies exact version parity across every release manifest:
 * - optional git tag (`--tag vX.Y.Z`)
 * - `package.json` `version`
 * - `package.json` `optionalDependencies` (`@screenplay-video/native-*`)
 * - `blood-render/blood_native/package.blood` & `blood-render/screenplay_gpu/package.blood`
 * - `ENGINE_VERSION` constants in both `main.blood` entry points
 * - non-empty `## <version>` section in `CHANGELOG.md`
 *
 * Usage:
 *   node scripts/release-check.mjs [--tag vX.Y.Z] [--root <dir>] [--allow-missing-optional-deps]
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const EXPECTED_NATIVE_PACKAGES = [
  "@screenplay-video/native-darwin-arm64",
  "@screenplay-video/native-darwin-x64",
  "@screenplay-video/native-win32-x64",
];

const semver = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;
const bloodPkgPattern = /^\s*version:\s*"([^"]+)"/m;
const bloodBannerPattern = /^priv const ENGINE_VERSION: str = "([^"]+)"/m;

export function checkRelease({ root, tag, allowMissingOptionalDeps = false }) {
  const errors = [];
  const warnings = [];

  const pkgPath = join(root, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const version = pkg.version;

  if (typeof version !== "string" || !semver.test(version)) {
    errors.push(`package.json version "${version}" is not valid semver.`);
    return { ok: false, version, errors, warnings };
  }

  if (tag !== undefined && tag !== "") {
    const expectedTag = `v${version}`;
    if (tag !== expectedTag) {
      errors.push(
        `Tag "${tag}" does not match package.json version "${version}" (expected "${expectedTag}").`,
      );
    }
  }

  const optDeps = pkg.optionalDependencies;
  if (!optDeps || typeof optDeps !== "object") {
    const msg =
      "package.json is missing committed optionalDependencies for @screenplay-video/native-* packages.";
    if (allowMissingOptionalDeps) {
      warnings.push(msg);
    } else {
      errors.push(msg);
    }
  } else {
    for (const name of EXPECTED_NATIVE_PACKAGES) {
      const depVer = optDeps[name];
      if (depVer !== version) {
        errors.push(
          `package.json optionalDependencies["${name}"] is "${depVer ?? "<missing>"}", expected "${version}".`,
        );
      }
    }
    for (const [name, depVer] of Object.entries(optDeps)) {
      if (
        name.startsWith("@screenplay-video/native-") &&
        !EXPECTED_NATIVE_PACKAGES.includes(name)
      ) {
        errors.push(`Unexpected optionalDependency "${name}": "${depVer}".`);
      }
    }
  }

  const bloodChecks = [
    {
      rel: join("blood-render", "blood_native", "package.blood"),
      pattern: bloodPkgPattern,
      label: "version",
    },
    {
      rel: join("blood-render", "screenplay_gpu", "package.blood"),
      pattern: bloodPkgPattern,
      label: "version",
    },
    {
      rel: join("blood-render", "blood_native", "src", "main.blood"),
      pattern: bloodBannerPattern,
      label: "ENGINE_VERSION",
    },
    {
      rel: join("blood-render", "screenplay_gpu", "src", "main.blood"),
      pattern: bloodBannerPattern,
      label: "ENGINE_VERSION",
    },
  ];

  for (const check of bloodChecks) {
    const text = readFileSync(join(root, check.rel), "utf8");
    const match = check.pattern.exec(text);
    if (!match) {
      errors.push(`${check.rel} is missing a ${check.label} declaration.`);
    } else if (match[1] !== version) {
      errors.push(`${check.rel} ${check.label} is "${match[1]}", expected "${version}".`);
    }
  }

  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  const heading = new RegExp(`^## ${version.replaceAll(".", "\\.")}[ \\t]*$`, "m").exec(changelog);
  if (!heading) {
    errors.push(
      `CHANGELOG.md has no \`## ${version}\` section. Run \`bun run release ${version}\` to create it.`,
    );
  } else {
    const rest = changelog.slice(heading.index + heading[0].length);
    const end = rest.search(/^## /m);
    const notes = (end === -1 ? rest : rest.slice(0, end)).trim();
    if (!notes) {
      errors.push(`The \`## ${version}\` section of CHANGELOG.md is empty.`);
    }
  }

  return { ok: errors.length === 0, version, errors, warnings };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      tag: { type: "string" },
      root: { type: "string", default: defaultRoot },
      "allow-missing-optional-deps": { type: "boolean", default: false },
    },
  });

  const result = checkRelease({
    root: resolve(values.root),
    tag: values.tag,
    allowMissingOptionalDeps: values["allow-missing-optional-deps"],
  });

  for (const w of result.warnings) console.warn(`warning: ${w}`);
  if (!result.ok) {
    for (const err of result.errors) console.error(`error: ${err}`);
    process.exit(1);
  }
  console.log(
    `release-check ok: ${result.version}${values.tag ? ` (${values.tag})` : ""}${result.warnings.length ? " [with warnings]" : ""}`,
  );
}
