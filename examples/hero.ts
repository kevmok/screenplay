// Promote a preview deployment to production and watch it go live.
// Written by `screenplay session export`, then edited: the zooms are placed by hand, the build
// is shown as an 8x time-lapse, and the look is set below. Record it with the demo app running:
//   (cd examples/demo-app && python3 -m http.server 4383)
//   node dist/cli.js record examples/hero.ts
// Chromium sends any *.localhost name to this machine, so the window bar reads harbor.localhost.
import { defineScenario, withExplore } from "screenplay-video";
import base from "./harbor.js";

export default withExplore(
  defineScenario(
    {
      ...base.config,
      name: "hero",
      frame: {
        window: "macos",
        padding: 56,
        background: "linear-gradient(135deg, #161d45 0%, #3b3fc4 100%)",
      },
      // The zooms below are placed by hand, so clicks don't add their own.
      zoom: { auto: false },
    },
    async (s) => {
      await s.goto("http://harbor.localhost:4383/#/p/dashboard");
      await s.ready();

      await s.startRecording();
      await s.wait(700);
      // screenplay:steps-begin
      await s.click({ role: "button", name: "Promote dark-mode" });
      await s.zoom({ role: "dialog", name: "Promote dark-mode to production?" }, { follow: false });
      await s.wait(900);
      await s.click({ role: "button", name: "Promote to production" });
      await s.zoomOut();
      await s.lapse(8, () => s.waitFor({ text: "Deployed in", exact: false }, { timeout: 60000 }));
      await s.wait(400);
      await s.zoom({ role: "group", name: "Production status" });
      // screenplay:steps-end
      await s.wait(2200);
      await s.stopRecording();
    },
  ),
  base.explore ?? { pages: [] },
);
