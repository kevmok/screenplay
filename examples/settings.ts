// Move a project to another region, give it a logo, and redeploy it as an 8x time-lapse.
// Written by `screenplay session export` from a rehearsal, with only the URL and the config
// changed: the rehearsal's s.lapse is written as it was rehearsed, and the logo's path is
// relative to this file. Record it with the demo app running (see hero.ts):
//   node dist/cli.js record examples/settings.ts
import { defineScenario, withExplore } from "screenplay-video";
import base from "./harbor.js";

export default withExplore(
  defineScenario(
    {
      ...base.config,
      name: "settings",
      frame: { padding: 56, background: "linear-gradient(135deg, #0f2b3b 0%, #2a8fb4 100%)" },
    },
    async (s) => {
      await s.goto("http://harbor.localhost:4383/#/p/dashboard");
      await s.ready();

      await s.startRecording();
      await s.wait(800);
      // screenplay:steps-begin
      await s.click({ role: "button", name: "Project settings" });
      await s.wait(800);
      await s.click({ role: "menuitem", name: "General" });
      await s.wait(800);
      await s.select({ role: "button", name: "Region" }, "Singapore");
      await s.wait(800);
      await s.upload({ text: "Upload logo" }, "./assets/acme-logo.png");
      await s.wait(800);
      await s.click({ role: "button", name: "Save" });
      await s.wait(800);
      await s.lapse(8, async () => {
        await s.click({ role: "button", name: "Redeploy" });
        await s.wait(800);
        await s.waitFor({ text: "Deployed in" }, { timeout: 60000 });
      });
      await s.wait(800);
      await s.zoom({ role: "group", name: "Production status" });
      await s.wait(1400);
      // screenplay:steps-end
      await s.wait(1200);
      await s.stopRecording();
    },
  ),
  base.explore ?? { pages: [] },
);
