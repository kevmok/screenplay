// One take, the same 20 second build twice: first as an 8x time-lapse, then trimmed.
// Written by `screenplay session export`, then edited to wrap each wait.
// Record it with the demo app running (see hero.ts):
//   node dist/cli.js record examples/long-wait.ts
import { defineScenario, withExplore } from "screenplay-video";
import base from "./harbor.js";

const deployed = { text: "Deployed in", exact: false };

export default withExplore(
  defineScenario(
    {
      ...base.config,
      name: "long-wait",
      frame: { padding: 56, background: "linear-gradient(135deg, #3b1d0f 0%, #b4532a 100%)" },
      // Keep the whole page in view, so the build clock and the progress bar stay on screen.
      zoom: { auto: false },
    },
    async (s) => {
      await s.goto("http://harbor.localhost:4383/#/p/docs");
      await s.ready();

      await s.startRecording();
      await s.wait(500);
      // screenplay:steps-begin
      await s.caption("A 20 second build, as an 8x time-lapse", { hold: 60000 });
      await s.click({ role: "button", name: "Redeploy" });
      // A caption's hold counts recorded time, and the time-lapse plays 20 seconds in 2.5,
      // so each caption holds until the next one replaces it or the recording ends.
      await s.lapse(8, () => s.waitFor(deployed, { timeout: 60000 }));
      await s.wait(1200);
      await s.caption("The same build, trimmed", { hold: 60000 });
      await s.click({ role: "button", name: "Redeploy" });
      await s.trim(() => s.waitFor(deployed, { timeout: 60000 }));
      // screenplay:steps-end
      await s.wait(1800);
      await s.stopRecording();
    },
  ),
  base.explore ?? { pages: [] },
);
