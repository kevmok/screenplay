#!/usr/bin/env node
// Prints the `## <version>` section of CHANGELOG.md, the notes of that release, and fails when
// there is none: `node scripts/release-notes.mjs 0.3.1`. The release workflow runs it.
import { readFileSync } from "node:fs";

const version = process.argv[2]?.replace(/^v/, "");
if (!version) fail("Usage: node scripts/release-notes.mjs <version>");
const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
const heading = new RegExp(`^## ${version.replaceAll(".", "\\.")}[ \\t]*$`, "m").exec(changelog);
if (!heading)
  fail(
    `CHANGELOG.md has no \`## ${version}\` section. \`bun run release ${version}\` writes one from \`## Unreleased\`.`,
  );
const rest = changelog.slice(heading.index + heading[0].length);
const end = rest.search(/^## /m);
const notes = (end === -1 ? rest : rest.slice(0, end)).trim();
if (!notes) fail(`The \`## ${version}\` section of CHANGELOG.md is empty.`);
console.log(notes);

function fail(message) {
  console.error(message);
  process.exit(1);
}
