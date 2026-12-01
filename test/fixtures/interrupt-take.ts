/**
 * A take that never ends on its own, for the Ctrl-C test: it records a scroll until a signal stops
 * it. Arguments: the output folder, a marker passed to Chromium so the test can find the browser
 * process, and the page to record.
 */
import { recordScenario } from "../../src/runner/index.js";
import { defineScenario } from "../../src/scenario.js";

const [outDir, marker, url] = process.argv.slice(2);
const scenario = defineScenario(
  { name: "interrupt", viewport: { width: 640, height: 360, deviceScaleFactor: 1 }, browser: { args: [`--screenplay-test-marker=${marker}`] } },
  async (s) => {
    await s.goto(url);
    await s.startRecording();
    for (;;) {
      await s.scroll({ dy: 300, duration: 400 });
      await s.scroll({ dy: -300, duration: 400 });
    }
  },
);
await recordScenario(scenario, { outDir, session: false, log: (m) => console.error(m) });
