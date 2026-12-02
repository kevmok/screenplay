import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Render tests draw and encode real video on the CPU: a 1080x1920 preset takes about 2 s here
    // and 9 to 12 s on a 4-CPU CI runner, past vitest's 5 s default.
    testTimeout: process.env.CI ? 30_000 : 5_000,
  },
});
