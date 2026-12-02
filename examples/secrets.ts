// Open a project's environment variables, with its API key and an email kept blurred through a
// zoom, and two callouts: a box round the hidden key, and an arrow to the button that adds one.
// Redactions and callouts are drawn after the take, over the page under the camera, so the blur
// zooms with the page and never sharpens. Record it with the demo app running (see hero.ts):
//   node dist/cli.js record examples/secrets.ts
import { defineScenario, withExplore } from "screenplay-video";
import base from "./harbor.js";

export default withExplore(
  defineScenario(
    {
      ...base.config,
      name: "secrets",
      zoom: { auto: false },
      frame: { padding: 56, background: "linear-gradient(135deg, #2a1846 0%, #7b3fa0 100%)" },
      // Hidden from the first frame: the key by its own marker, the email by its words.
      redact: ["[data-secret]", { text: "ana.silva@acme.dev" }],
    },
    async (s) => {
      await s.goto("http://harbor.localhost:4383/#/p/dashboard");
      await s.ready();

      await s.startRecording();
      await s.wait(700);
      // screenplay:steps-begin
      await s.click({ role: "button", name: "Project settings" });
      await s.wait(500);
      await s.click({ role: "menuitem", name: "Environment variables" });
      await s.wait(900);
      await s.zoom({ role: "dialog", name: "Environment variables" });
      await s.wait(700);
      await s.callout('[data-var="HARBOR_API_KEY"] .env-value', "Blurred in every frame", {
        style: "box",
      });
      await s.wait(1600);
      await s.callout({ role: "button", name: "Add variable" }, "One per environment");
      await s.wait(2000);
      await s.calloutOff();
      await s.zoomOut();
      // screenplay:steps-end
      await s.wait(1200);
      await s.stopRecording();
    },
  ),
  base.explore ?? { pages: [] },
);
