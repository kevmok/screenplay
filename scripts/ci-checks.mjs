#!/usr/bin/env node
// Runs each package.json script it is given, in order, all of them even when one fails, and ends
// with a list of every one that failed: `node scripts/ci-checks.mjs lint typecheck test:ci build`.
// `bun run validate:ci` runs it, so that in CI a lint error does not hide a failing test behind it.
// Exits 1 when any script failed.
import { spawnSync } from "node:child_process";

const names = process.argv.slice(2);
if (names.length === 0) {
  console.error("Usage: node scripts/ci-checks.mjs <package.json script>...");
  process.exit(1);
}
const actions = process.env.GITHUB_ACTIONS === "true";
const results = [];
for (const name of names) {
  if (actions) console.log(`::group::bun run ${name}`);
  const start = performance.now();
  const run = spawnSync("bun", ["run", name], { stdio: "inherit" });
  const seconds = (performance.now() - start) / 1000;
  if (actions) console.log("::endgroup::");
  // A script killed by a signal has no exit status; it failed all the same.
  const ok = run.status === 0;
  results.push({
    name,
    ok,
    seconds,
    why: run.error?.message ?? (run.signal ? `killed by ${run.signal}` : `exit ${run.status}`),
  });
}

console.log();
for (const r of results)
  console.log(
    `${r.ok ? "ok  " : "FAIL"}  ${r.name.padEnd(12)} ${r.seconds.toFixed(1).padStart(6)} s${r.ok ? "" : `  (${r.why})`}`,
  );
const failed = results.filter((r) => !r.ok);
for (const r of failed) {
  if (actions)
    console.log(
      `::error title=${r.name} failed::bun run ${r.name} failed (${r.why}). Its output is in the group above.`,
    );
}
if (failed.length > 0) {
  console.error(
    `\n${failed.length} of ${results.length} checks failed: ${failed.map((r) => r.name).join(", ")}.`,
  );
  process.exit(1);
}
