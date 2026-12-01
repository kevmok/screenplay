// A short take with the default look, made to be rendered again in other looks.
// Written by `screenplay session export`, then edited: auto zoom is off, so every render
// shows the whole frame. Record it with the demo app running (see hero.ts):
//   node dist/cli.js record examples/restyle.ts
// Then restyle the take without recording it again:
//   node dist/cli.js render recordings/restyle-<time> --reset-look --config '{"frame":{"window":{"style":"macos","dark":true},"background":"linear-gradient(135deg, #fde68a, #f97316)"},"cursor":{"size":"xl"}}'
//   node dist/cli.js render recordings/restyle-<time> --reset-look --width 1080 --height 1920 --config '{"frame":{"fit":"fill"}}'
import { defineScenario, withExplore } from "screenplay-video";
import base from "./harbor.js";

export default withExplore(
  defineScenario({ ...base.config, name: "restyle", zoom: { auto: false } }, async (s) => {
    await s.goto("http://harbor.localhost:4383/");
    await s.ready();

    await s.startRecording();
    await s.wait(600);
    // screenplay:steps-begin
    await s.click({ role: "link", name: /dashboard/ });
    await s.wait(800);
    await s.click({ role: "button", name: "Project settings" });
    await s.wait(500);
    await s.move({ role: "menuitem", name: "Domains" });
    // screenplay:steps-end
    await s.wait(1200);
    await s.stopRecording();
  }),
  base.explore ?? { pages: [] },
);
