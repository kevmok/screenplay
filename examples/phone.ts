// The hero's story on a phone: open a project, promote a preview, and watch it go live.
// The page is recorded as a phone lays it out (390x844 at 3x, mobile, touch), so the demo app
// switches to its phone layout and every tap shows as a touch, not an arrow. The look puts it on
// a phone's screen in a 1080x1920 video; the camera zooms on the screen while the phone stays put.
// Record it with the demo app running (see hero.ts):
//   node dist/cli.js record examples/phone.ts
// The same take on a phone in a 16:9 frame, with a light body:
//   node dist/cli.js render recordings/phone-<time> -o phone-16x9.mp4 --width 1920 --height 1080 --config '{"frame":{"device":{"color":"light"}}}'
import { defineScenario, viewports, withExplore } from "screenplay-video";
import base from "./harbor.js";

export default withExplore(
  defineScenario(
    {
      ...base.config,
      name: "phone",
      viewport: viewports.phone,
      output: { width: 1080, height: 1920 },
      frame: {
        device: "phone",
        padding: 120,
        background: "linear-gradient(160deg, #161d45 0%, #3b3fc4 100%)",
      },
      // The zoom below is placed by hand, so taps don't add their own.
      zoom: { auto: false },
    },
    async (s) => {
      await s.goto("http://harbor.localhost:4383/");
      await s.ready();

      await s.startRecording();
      await s.wait(700);
      // screenplay:steps-begin
      await s.click({ role: "link", name: /dashboard/ });
      await s.wait(900);
      await s.click({ role: "button", name: "Promote dark-mode" });
      await s.wait(900);
      await s.click({ role: "button", name: "Promote to production" });
      await s.wait(300);
      await s.scrollTo({ role: "group", name: "Production status" }, { block: "start" });
      await s.lapse(8, () => s.waitFor({ text: "Deployed in", exact: false }, { timeout: 60000 }));
      await s.wait(400);
      await s.zoom({ role: "group", name: "Live deployment" }, { scale: 1.5 });
      // screenplay:steps-end
      await s.wait(2200);
      await s.stopRecording();
    },
  ),
  base.explore ?? { pages: [] },
);
