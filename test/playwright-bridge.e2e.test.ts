import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, test } from "vitest";
import { renderRecording, type RenderResult } from "../src/compositor/render.js";
import {
  clearRecordedTakes,
  demo,
  getRecordedTakes,
  withScreenplay,
  type ScreenplayStopResult,
} from "../src/playwright/index.js";
import { decodeManifestSync } from "../src/schema/manifest.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

function startDemoApp(): Promise<{ server: Server; url: string }> {
  const root = resolve("examples/demo-app");
  return new Promise((done, fail) => {
    const server = createServer((req, res) => {
      const pathName = (req.url ?? "/").split("?")[0]!;
      const file = join(root, pathName === "/" ? "index.html" : pathName);
      if (!existsSync(file)) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
      res.end(readFileSync(file));
    });
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        fail(new Error("Could not bind demo-app server"));
        return;
      }
      done({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe("withScreenplay E2E against examples/demo-app", () => {
  let server: Server | undefined;
  let browser: Browser | undefined;
  let tempDir = "";
  let stopResult: ScreenplayStopResult | undefined;
  let renderResult: RenderResult | undefined;
  let disabledSamePage = false;

  beforeAll(async () => {
    clearRecordedTakes();
    tempDir = mkdtempSync(join(tmpdir(), "screenplay-pw-e2e-"));
    const app = await startDemoApp();
    server = app.server;
    browser = await chromium.launch({ headless: true });

    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const rawPage = await context.newPage();

    // Disabled handle must pass through the original page with zero proxy overhead.
    const disabled = await withScreenplay(rawPage, { enabled: false });
    disabledSamePage = disabled.page === rawPage && disabled.recording === false;

    const outDir = join(tempDir, "take");
    const sp = await withScreenplay(rawPage, {
      name: "demo-app-bridge",
      outDir,
      enabled: true,
      config: {
        viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
        output: { width: 640, height: 360, fps: 15, format: "mp4" },
        capture: { pacing: "fast" },
      },
    });

    await sp.run(async () => {
      await sp.page.goto(app.url);
      await demo.caption("Browsing Harbor projects");
      await sp.page.getByRole("link", { name: "Deployments" }).click();
      await demo.spotlight(".topbar");
      await demo.callout(".search", "Search any project");
      await sp.page.getByLabel("Search projects").fill("harbor");
      await demo.say("Filtering projects by name");
      await demo.calloutOff();
      await demo.spotlightOff();
    });

    stopResult = await sp.stop();
    renderResult = await renderRecording({
      recordingDir: outDir,
      draft: true,
      contactSheet: false,
    });
    await context.close();
  }, 60_000);

  afterAll(async () => {
    clearRecordedTakes();
    await browser?.close();
    server?.close();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  test("disabled handle returns unwrapped page", () => {
    assert.strictEqual(disabledSamePage, true);
  });

  test("records a valid manifest with frames, layout log, cursor, keys, and @demo events", () => {
    assert.ok(stopResult?.recorded);
    assert.ok(stopResult.outDir && stopResult.manifestPath);
    assert.ok(existsSync(stopResult.manifestPath));
    assert.ok(existsSync(join(stopResult.outDir, "layout.jsonl")));

    const raw = JSON.parse(readFileSync(stopResult.manifestPath, "utf8")) as unknown;
    const manifest = decodeManifestSync(raw, stopResult.manifestPath);
    assert.ok(manifest.frames.length > 0);
    assert.ok(manifest.duration > 0);

    const types = new Set(manifest.events.map((e) => e.type));
    assert.ok(types.has("recording"));
    assert.ok(types.has("mouse"));
    assert.ok(types.has("mousedown"));
    assert.ok(types.has("mouseup"));
    assert.ok(types.has("key"));
    assert.ok(types.has("step"));
    assert.ok(types.has("url"));
    assert.ok(types.has("caption"));
    assert.ok(types.has("spotlight"));
    assert.ok(types.has("callout"));
    assert.ok(types.has("say"));

    assert.strictEqual(getRecordedTakes().length, 1);
  });

  test("renders a draft MP4 from the bridged take", () => {
    assert.ok(renderResult?.outFile);
    assert.ok(existsSync(renderResult.outFile));
    assert.ok(renderResult.frames > 0);
  });
});
