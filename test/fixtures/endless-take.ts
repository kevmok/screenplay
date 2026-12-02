/**
 * A take that never ends on its own, for the Ctrl-C tests: it records a scroll until a signal
 * stops it, saying on stderr each time it has scrolled down and back up, so a test knows frames
 * are on disk. Chromium gets a marker argument, so a test can find the browser process, and a
 * DevTools port it picks, so a test can see the process go. The CLI
 * loads the default export, which takes the page and the marker from SCREENPLAY_TEST_URL and
 * SCREENPLAY_TEST_MARKER.
 */
import { defineScenario } from "../../src/scenario.js";

export const endlessTake = (url: string, marker: string) =>
  defineScenario(
    {
      name: "interrupt",
      viewport: { width: 640, height: 360, deviceScaleFactor: 1 },
      browser: { args: [`--screenplay-test-marker=${marker}`, "--remote-debugging-port=0"] },
    },
    async (s) => {
      await s.goto(url);
      await s.startRecording();
      for (let rounds = 1; ; rounds++) {
        await s.scroll({ dy: 300, duration: 400 });
        await s.scroll({ dy: -300, duration: 400 });
        console.error(`Scrolled down and up ${rounds} times`);
      }
    },
  );

export default endlessTake(
  process.env.SCREENPLAY_TEST_URL ?? "",
  process.env.SCREENPLAY_TEST_MARKER ?? "",
);
