/**
 * The endless take through the library's `recordScenario`, for the Ctrl-C tests. Arguments: the
 * output folder, a marker passed to Chromium so the test can find the browser process, and the
 * page to record. It says when a SIGINT has reached the take, so a test can send a second signal
 * once the first is being handled.
 */
import { recordScenario } from "../../src/runner/index.js";
import { endlessTake } from "./endless-take.js";

const [outDir, marker, url] = process.argv.slice(2);
const take = recordScenario(endlessTake(url, marker), {
  outDir,
  session: false,
  log: (m) => console.error(m),
});
// Added after the take's own listener, so by the time this prints the take has the signal.
process.on("SIGINT", () => console.error("SIGINT taken"));
await take;
