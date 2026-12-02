import { beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import { chromium } from "playwright";
import { record } from "../src/runner/index.js";
import { defineScenario } from "../src/scenario.js";

const hasChromium = existsSync(chromium.executablePath());

/**
 * Three progress bars that have finished, a spinner the take hides before it records, and buttons
 * that show what is still loading: a bar partway through, then a `<progress>` with no value. The
 * page throws once as it loads, and again when the sync starts.
 */
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Uploads</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 24px; }
  .bar { width: 200px; height: 8px; margin: 8px 0; background: #36f; }
  .spinner { width: 20px; height: 20px; border-radius: 50%; background: #999; }
</style></head>
<body>
<h1>Uploads</h1>
<div class="bar" role="progressbar" aria-label="Build" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100"></div>
<div class="bar" role="progressbar" aria-label="Tests" aria-valuenow="100"></div>
<progress class="bar" value="1" max="1"></progress>
<div class="spinner" id="spinner"></div>
<button onclick="spinner.hidden = true">Hide spinner</button>
<button onclick="spinner.hidden = false">Show spinner</button>
<button onclick="upload.hidden = false">Start upload</button>
<button onclick="upload.setAttribute('aria-valuenow', '8')">Finish upload</button>
<button onclick="sync.hidden = false; setTimeout(() => { throw new Error('sync failed'); })">Start sync</button>
<div class="bar" id="upload" role="progressbar" aria-label="Upload" aria-valuemax="8" aria-valuenow="3" hidden></div>
<progress class="bar" id="sync" hidden></progress>
<script>setTimeout(() => { throw new Error("failed before recording"); });</script>
</body></html>`;

const button = (name: string) => ({ role: "button", name }) as const;

describe.skipIf(!hasChromium)("a take's warnings", () => {
  let warnings: string[];
  // Record the take once, in a browser of its own; the test reads its warnings.
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "screenplay-warnings-"));
    writeFileSync(join(dir, "uploads.html"), PAGE);
    const url = pathToFileURL(join(dir, "uploads.html")).href;
    // With loading spans in real time, the review keeps its advice to wait for what comes after one.
    const scenario = defineScenario(
      {
        name: "warnings",
        viewport: { width: 640, height: 400, deviceScaleFactor: 1 },
        zoom: { auto: false },
        loading: false,
      },
      async (s) => {
        // Off camera: the spinner is on screen after the goto, and the page throws.
        await s.goto(url);
        await s.click(button("Hide spinner"));
        await s.startRecording();
        await s.wait(300);
        // Off camera again while paused.
        await s.pauseRecording();
        await s.click(button("Show spinner"));
        await s.click(button("Hide spinner"));
        await s.resumeRecording();
        await s.click(button("Start upload"));
        await s.click(button("Finish upload"));
        await s.click(button("Start sync"));
        await s.wait(300);
        await s.stopRecording();
      },
    );
    ({ warnings } = await Effect.runPromise(
      record(scenario, { outDir: join(dir, "take"), session: false }),
    ));
  }, 60_000);

  test("a take warns about what loads on camera only, and a finished progress bar is not loading", () => {
    // Numbered as the step sheet numbers them: the steps on camera.
    const loading = warnings.filter((w) => w.includes("loading indicator"));
    assert.equal(loading.length, 2, loading.join("\n"));
    assert.match(
      loading[0],
      /^step 1 \(click [^)]*Start upload[^)]*\): a loading indicator \(role=progressbar\) was on screen\. If the video should not show it, wait-for what appears after it\./,
    );
    assert.match(
      loading[1],
      /^step 3 \(click [^)]*Start sync[^)]*\): a loading indicator \(<progress>\) was on screen\./,
    );
    const pageErrors = warnings.filter((w) => w.includes("page error"));
    assert.deepEqual(
      pageErrors.map((w) => w.replace(/^\d+:\d\d /, "")),
      ["page error: sync failed"],
    );
  });
});
