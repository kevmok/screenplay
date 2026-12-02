import { configDefaults, defineConfig } from "vitest/config";

// A test file that launches Chromium or starts the CLI is named *.e2e.test.ts. Those files run only
// on your machine: `bun run test` and `bun run validate` run every file, and CI runs the others with
// `bun run test:ci`, with no browser installed. So run `bun run validate` before merging into main.
// docs/ci.md has the rest.
const e2e = "test/**/*.e2e.test.ts";
// code-mode's tests give a script a budget of 0.3 s to 2.5 s of wall-clock time and check where it
// was when the budget ran out. Beside other files on a CI runner's 3 or 4 cores the script's thread
// misses them, so this file runs alone, after every other: a project with fileParallelism off is
// scheduled in a group of its own, last.
const alone = "test/code-mode.test.ts";

export default defineConfig({
  test: {
    // vitest's own reporters, and one that names the rule above when a file that breaks it fails
    // for want of a browser in `bun run test:ci`.
    reporters: [...configDefaults.reporters, "./scripts/ci-e2e-rule.mjs"],
    // Each project names its own files: a project inherits the root config, and an include set
    // there would be added to, not replaced by, the project's.
    projects: [
      { test: { name: "unit", include: ["test/**/*.test.ts"], exclude: [...configDefaults.exclude, e2e, alone] } },
      { test: { name: "unit-alone", include: [alone], fileParallelism: false } },
      { test: { name: "e2e", include: [e2e] } },
    ],
  },
});
