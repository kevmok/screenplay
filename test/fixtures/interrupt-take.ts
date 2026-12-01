/**
 * The endless take through the library's `recordScenario`, for the Ctrl-C tests. Arguments: the
 * output folder, a marker passed to Chromium so the test can find the browser process, and the
 * page to record.
 */
import { recordScenario } from "../../src/runner/index.js";
import { endlessTake } from "./endless-take.js";

const [outDir, marker, url] = process.argv.slice(2);
await recordScenario(endlessTake(url, marker), { outDir, session: false, log: (m) => console.error(m) });
