// Written by `screenplay session export`, then edited to add the title cards.
// Captions and the spotlight are drawn after the take, so they never touch the page.
// Record it with the demo app running (see hero.ts):
//   node dist/cli.js record examples/spotlight.ts
import { defineScenario, withExplore } from "screenplay-video";
import base from "./harbor.js";

export default withExplore(
  defineScenario(
    {
      ...base.config,
      name: "spotlight",
      zoom: { auto: false },
      // The spotlit results sit low on the page, so the captions go above them.
      captions: { position: "top" },
      frame: { padding: 56, background: "linear-gradient(135deg, #0f3b3a 0%, #1f7a5c 100%)" },
      cards: {
        intro: { title: "Harbor", subtitle: "What every deploy tells you", duration: 2000 },
        outro: { title: "Recorded with screenplay", duration: 1600 },
      },
    },
    async (s) => {
      await s.goto("http://harbor.localhost:4383/#/p/dashboard");
      await s.ready();

      await s.startRecording();
      await s.wait(600);
      // screenplay:steps-begin
      await s.caption("Every deploy gets its own URL");
      await s.spotlight({ role: "group", name: "Live deployment" });
      await s.wait(1800);
      await s.caption("Build time, bundle size, Lighthouse and tests");
      await s.spotlight({ role: "group", name: "Build results" });
      await s.wait(2000);
      await s.caption("Every branch gets a preview to promote");
      await s.spotlight({ role: "region", name: "Preview deployments" });
      await s.wait(2000);
      await s.spotlightOff();
      await s.caption(null);
      // screenplay:steps-end
      await s.wait(1200);
      await s.stopRecording();
    },
  ),
  base.explore ?? { pages: [] },
);
