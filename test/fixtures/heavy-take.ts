/**
 * A take of the heavy page (heavy.html), for comparing capture modes: its scene redrawn on every
 * frame, a click on its Pulse button, and a few seconds of animation, at the default 1920x1080
 * and 2x. Each captured frame shows the number of the page frame it came from in the squares at
 * the top left. SCREENPLAY_HEAVY_URL picks the page, such as one served over HTTP or `?mode=2d`;
 * by default it is the file beside this one.
 */
import { defineScenario } from "../../src/scenario.js";

const url = process.env.SCREENPLAY_HEAVY_URL ?? new URL("./heavy.html", import.meta.url).href;

export default defineScenario({ name: "heavy", zoom: { auto: false } }, async (s) => {
  await s.goto(url);
  await s.wait(500);
  await s.startRecording();
  await s.wait(1500);
  await s.click({ role: "button", name: "Pulse" });
  await s.wait(2500);
  await s.stopRecording();
});
