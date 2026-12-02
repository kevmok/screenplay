// A model scenario: one take of a public page, signed out. It was recorded as written on 2026-11-30.
// Copy its shape for each take, as record/NN-<take>.ts in the video's folder:
//   - Import the base from three folders up, so the take gets the capture size, the house look,
//     and the saved sign-in, when the workspace has one.
//   - Run the base's setup first. It loads the saved sign-in, or says the take starts signed out.
//   - Reach the starting state before startRecording, so the take opens on a ready page.
import { defineScenario, withExplore } from "screenplay-video";
import base, { config } from "../../../_shared/base.js";

export default withExplore(
  defineScenario({ ...config, name: "readme" }, async (s) => {
    await s.run(base.explore!.setup!, "setup");
    await s.goto("https://github.com/kevmok/screenplay");
    await s.ready();
    await s.startRecording();
    await s.wait(1000);
    await s.zoom({ role: "heading", name: "Get started" }, { scale: 1.6 });
    await s.wait(1500);
    await s.zoomOut();
    await s.wait(600);
    await s.stopRecording();
  }),
  base.explore!,
);
