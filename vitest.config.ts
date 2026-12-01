import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // node:test set no time limit, and the e2e tests wait on a real Chromium.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
