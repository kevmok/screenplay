/**
 * A dry run for the Ctrl-C test: three quick steps, then a wait only a signal ends. The page and a
 * marker passed to Chromium come from SCREENPLAY_TEST_URL and SCREENPLAY_TEST_MARKER.
 */
import { defineScenario } from "../../src/scenario.js";

export default defineScenario(
  {
    name: "interrupt-dry-run",
    viewport: { width: 640, height: 360, deviceScaleFactor: 1 },
    browser: { args: [`--screenplay-test-marker=${process.env.SCREENPLAY_TEST_MARKER ?? ""}`] },
  },
  async (s) => {
    await s.goto(process.env.SCREENPLAY_TEST_URL ?? "");
    await s.click("#create");
    await s.scroll({ dy: 200, duration: 200 });
    await s.wait(60_000);
  },
);
