import { configDefaults, defineConfig } from "vitest/config";

// A test file that launches Chromium or starts the CLI is named *.e2e.test.ts. Those files run only
// on your machine: `bun run test` and `bun run validate` run every file, and CI runs the others with
// `bun run test:ci`, with no browser installed. So run `bun run validate` before merging into main.
// docs/ci.md has the rest.
const e2e = "test/**/*.e2e.test.ts";

export default defineConfig({
  test: {
    // vitest's own reporters, and one that names the rule above when a file that breaks it fails
    // for want of a browser in `bun run test:ci`.
    reporters: [...configDefaults.reporters, "./scripts/ci-e2e-rule.mjs"],
    // Each project names its own files: a project inherits the root config, and an include set
    // there would be added to, not replaced by, the project's.
    projects: [
      {
        test: {
          name: "unit",
          include: ["test/**/*.test.ts"],
          exclude: [...configDefaults.exclude, e2e],
        },
      },
      { test: { name: "e2e", include: [e2e] } },
    ],
  },
});
