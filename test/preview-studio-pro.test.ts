import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { afterEach, describe, expect, test } from "vitest";
import {
  buildUnifiedDiff,
  findDefineScenarioConfigSpan,
  promoteEditsToScenario,
} from "../src/authoring/promote-edits.js";
import { BACKGROUND_PRESETS } from "../src/compositor/presets.js";
import { shouldUseWebPreview } from "../src/gpu-binary.js";
import { safeResolveInside, startPreviewWebServer } from "../src/preview-web/server.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** Create a bright white PNG/JPEG frame with a dark background so redaction changes pixels measurably. */
function makeHighContrastFrame(): Buffer {
  const canvas = createCanvas(320, 180);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#101828";
  ctx.fillRect(0, 0, 320, 180);
  // Secret bright rectangle at (40, 40, 120, 50)
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(40, 40, 120, 50);
  return canvas.toBuffer("image/jpeg", 95);
}

/** Measure average luminance inside the secret rectangle (40..160, 40..90). */
async function averageLuminance(jpeg: Buffer, x: number, y: number, w: number, h: number) {
  const skia = await import("@napi-rs/canvas");
  const img = new skia.Image();
  img.src = jpeg;
  const c = skia.createCanvas(img.width, img.height);
  const ctx = c.getContext("2d");
  ctx.drawImage(img, 0, 0);
  const data = ctx.getImageData(x, y, w, h).data;
  let sum = 0;
  const pixels = w * h;
  for (let i = 0; i < data.length; i += 4) {
    sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
  }
  return sum / pixels;
}

function makeTestTake(dir: string, extra?: { redact?: Record<string, unknown> }) {
  const framesDir = join(dir, "frames");
  const frameBytes = makeHighContrastFrame();
  mkdirSync(framesDir, { recursive: true });
  writeFileSync(join(framesDir, "0000.jpg"), frameBytes);
  const manifest = {
    version: 1,
    createdAt: "2026-12-28T00:00:00Z",
    viewport: { width: 320, height: 180, deviceScaleFactor: 1 },
    frameSize: { width: 320, height: 180 },
    duration: 4000,
    config: {
      output: { width: 320, height: 180, fps: 30 },
      frame: { padding: 48, borderRadius: 12, background: "midnight" },
      ...(extra?.redact ? { redact: extra.redact } : {}),
    },
    renderConfig: {
      frame: {
        background: "cobalt",
        padding: 72,
        borderRadius: 20,
        tilt: true,
        shadow: { blur: 40, offsetY: 16, color: "rgba(0,0,0,0.48)" },
      },
      theme: { accent: "#00e5ff" },
      captions: { position: "top" },
      edits: [{ cut: true, at: 1, until: 2 }],
    },
    customTopKeep: "preserve-me",
    frames: [{ t: 0, file: "0000.jpg" }],
    events: [{ type: "step", t: 0, name: "Start" }],
  };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return { frameBytes, manifest };
}

describe("promoteEditsToScenario", () => {
  test("finds defineScenario config literal ignoring comments and strings", () => {
    const src = `
      // defineScenario({ fake: true })
      const note = "defineScenario({ nope: 1 })";
      export default defineScenario({
        name: "demo", // keep comment
        frame: { padding: 48 },
      }, async (s) => {
        await s.goto("http://localhost:3000");
      });
    `;
    const span = findDefineScenarioConfigSpan(src);
    assert.ok(span);
    assert.deepEqual(
      span.props.map((p) => p.key),
      ["name", "frame"],
    );
  });

  test("generates minimal unified diff preserving comments and applies round-trip cleanly", async () => {
    const dir = makeTempDir("screenplay-promote-");
    makeTestTake(dir);
    const scenarioPath = join(dir, "demo.ts");
    const original = `import { defineScenario } from "screenplay-video";

// Keep this header comment intact!
export default defineScenario(
  {
    name: "launch-demo",
    // Keep viewport untouched
    viewport: { width: 1920, height: 1080, deviceScaleFactor: 2 },
    frame: {
      // Custom frame comment
      background: "midnight",
      padding: 48,
    },
  },
  async (s) => {
    await s.goto("https://example.com");
  },
);
`;
    writeFileSync(scenarioPath, original, "utf8");

    // Dry run first: file stays untouched, unified diff returned.
    const preview = await promoteEditsToScenario({ takeDir: dir, scenarioFile: scenarioPath });
    assert.equal(preview.hasChanges, true);
    assert.equal(preview.applied, false);
    assert.ok(preview.diff.includes("--- a/demo.ts"));
    assert.ok(preview.diff.includes("+++ b/demo.ts"));
    assert.ok(preview.diff.includes('+"cobalt"') || preview.diff.includes('"cobalt"'));
    assert.ok(preview.diff.includes("tilt: true"));
    assert.equal(readFileSync(scenarioPath, "utf8"), original);

    // Apply atomically: preserves comments, unrelated keys, and handler body.
    const applied = await promoteEditsToScenario({
      takeDir: dir,
      scenarioFile: scenarioPath,
      apply: true,
    });
    assert.equal(applied.applied, true);
    const updated = readFileSync(scenarioPath, "utf8");
    assert.ok(updated.includes("// Keep this header comment intact!"));
    assert.ok(updated.includes("// Keep viewport untouched"));
    assert.ok(updated.includes("// Custom frame comment"));
    assert.ok(updated.includes('name: "launch-demo"'));
    assert.ok(updated.includes('background: "cobalt"'));
    assert.ok(updated.includes("padding: 72"));
    assert.ok(updated.includes("borderRadius: 20"));
    assert.ok(updated.includes("tilt: true"));
    assert.ok(updated.includes('accent: "#00e5ff"'));
    assert.ok(updated.includes('position: "top"'));
    assert.ok(updated.includes("cut: true"));
    assert.ok(updated.includes('await s.goto("https://example.com")'));

    // Second run detects zero changes for already-promoted scalar/object fields.
    const again = await promoteEditsToScenario({ takeDir: dir, scenarioFile: scenarioPath });
    assert.equal(again.changedKeys.includes("frame.background"), false);
    assert.equal(again.changedKeys.includes("frame.padding"), false);
    assert.equal(again.changedKeys.includes("frame.tilt"), false);
    assert.equal(again.changedKeys.includes("theme.accent"), false);
    assert.equal(again.changedKeys.includes("captions.position"), false);
  });

  test("returns empty diff when original and patched match", () => {
    assert.equal(buildUnifiedDiff("a.ts", "const x = 1;\n", "const x = 1;\n"), "");
  });

  test("fails cleanly when scenario has no defineScenario object literal", async () => {
    const dir = makeTempDir("screenplay-promote-bad-");
    makeTestTake(dir);
    const scenarioPath = join(dir, "bad.ts");
    writeFileSync(scenarioPath, "export const nope = 42;\n", "utf8");
    await expect(
      promoteEditsToScenario({ takeDir: dir, scenarioFile: scenarioPath }),
    ).rejects.toThrow(/defineScenario/);
  });
});

describe("shouldUseWebPreview", () => {
  test("selects web studio on --web or missing gpu binary, never for --smoke/--bench", () => {
    const present = { path: "/bin/screenplay-gpu", source: "local" as const };
    const missing = { error: "not installed" };
    assert.equal(shouldUseWebPreview({ web: true }, present), true);
    assert.equal(shouldUseWebPreview({ web: false }, missing), true);
    assert.equal(shouldUseWebPreview({ web: false }, present), false);
    assert.equal(shouldUseWebPreview({ smoke: true }, missing), false);
    assert.equal(shouldUseWebPreview({ bench: true }, missing), false);
  });
});

describe("Preview Web Studio server", () => {
  test("rejects path traversal and absolute escapes", () => {
    const dir = makeTempDir("screenplay-safe-path-");
    assert.equal(safeResolveInside(dir, "../secret.txt"), undefined);
    assert.equal(safeResolveInside(dir, "/etc/passwd"), undefined);
    assert.equal(safeResolveInside(dir, "foo\0bar"), undefined);
    assert.ok(safeResolveInside(dir, "frames/0000.jpg")?.startsWith(dir));
  });

  test("serves studio HTML, redacted frame stills, atomic saves, promote diff, re-record, and export status", async () => {
    const dir = makeTempDir("screenplay-web-");
    // Cover the dark background and a white secret box at (40,40,120,50) with a solid redaction box.
    // Add a tiny border inside a larger dark region so blur/solid smears noticeably lower luminance.
    const { frameBytes } = makeTestTake(dir, {
      redact: {
        style: "solid",
        amount: 24,
        boxes: [{ box: { x: 20, y: 20, width: 200, height: 120 }, from: 0, until: 4 }],
      },
    });
    const scenarioPath = join(dir, "studio.ts");
    writeFileSync(
      scenarioPath,
      `export default defineScenario({\n  name: "web-demo",\n  frame: { padding: 48 },\n}, async () => {});\n`,
      "utf8",
    );

    const rerecordCalls: { chapter: number | string; scenarioFile?: string }[] = [];
    let finishExport: (() => void) | undefined;
    const exportDone = new Promise<{ outFile: string }>((resolve) => {
      finishExport = () => resolve({ outFile: join(dir, "preview-export.mp4") });
    });

    const handle = await startPreviewWebServer({
      takeDir: dir,
      scenarioFile: scenarioPath,
      rerecordChapter: async (args) => {
        rerecordCalls.push({ chapter: args.chapter, scenarioFile: args.scenarioFile });
        return { exitCode: 0 };
      },
      exportTake: async () => exportDone,
    });

    try {
      // 1. Studio HTML includes all 10 presets, multi-track labels, undo/redo, box tools, and controls.
      const htmlRes = await fetch(`${handle.url}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      for (const preset of Object.keys(BACKGROUND_PRESETS)) {
        assert.ok(html.includes(preset), `missing preset ${preset}`);
      }
      for (const label of ["Chapters", "Temporal", "Zooms", "Captions", "Overlays"]) {
        assert.ok(html.includes(label), `missing track ${label}`);
      }
      assert.ok(html.includes("btnUndo"));
      assert.ok(html.includes("btnRedo"));
      assert.ok(html.includes("audioPreview"));

      // 2. GET /api/take returns metadata and all 10 presets.
      const takeRes = await fetch(`${handle.url}/api/take`);
      assert.equal(takeRes.status, 200);
      const takeJson = (await takeRes.json()) as {
        title: string;
        presets: Record<string, string>;
        frames: unknown[];
      };
      assert.equal(Object.keys(takeJson.presets).length, 10);
      assert.equal(takeJson.frames.length, 1);

      // 3. GET /api/frame applies redactStill (luminance inside secret box drops significantly!).
      const rawLum = await averageLuminance(frameBytes, 40, 40, 120, 50);
      const frameRes = await fetch(`${handle.url}/api/frame?index=0`);
      assert.equal(frameRes.status, 200);
      assert.equal(frameRes.headers.get("content-type"), "image/jpeg");
      assert.equal(frameRes.headers.get("x-screenplay-redacted"), "1");
      const redactedBytes = Buffer.from(await frameRes.arrayBuffer());
      const redactedLum = await averageLuminance(redactedBytes, 40, 40, 120, 50);
      assert.ok(
        redactedLum < rawLum - 80,
        `expected redaction to lower luminance (raw=${rawLum.toFixed(1)}, redacted=${redactedLum.toFixed(1)})`,
      );

      // 4. Path traversal on /api/audio is refused.
      const travRes = await fetch(`${handle.url}/api/audio?name=../../etc/passwd`);
      assert.equal(travRes.status, 404);

      // 5. POST /api/save writes atomically and preserves unknown top-level keys.
      const saveRes = await fetch(`${handle.url}/api/save`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          renderConfig: {
            frame: { background: "aurora", padding: 80, borderRadius: 24, tilt: true },
            edits: [{ freeze: true, at: 1.5, hold: 1 }],
          },
        }),
      });
      assert.equal(saveRes.status, 200);
      const savedManifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as {
        customTopKeep: string;
        renderConfig: { frame: { background: string; padding: number; tilt: boolean } };
      };
      assert.equal(savedManifest.customTopKeep, "preserve-me");
      assert.equal(savedManifest.renderConfig.frame.background, "aurora");
      assert.equal(savedManifest.renderConfig.frame.padding, 80);
      assert.equal(savedManifest.renderConfig.frame.tilt, true);

      // 6. POST /api/promote previews diff and applies to .ts.
      const promRes = await fetch(`${handle.url}/api/promote`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ apply: true }),
      });
      assert.equal(promRes.status, 200);
      const promJson = (await promRes.json()) as { applied: boolean; diff: string };
      assert.equal(promJson.applied, true);
      assert.ok(promJson.diff.includes("aurora"));
      assert.ok(readFileSync(scenarioPath, "utf8").includes('background: "aurora"'));

      // 7. POST /api/rerecord-chapter invokes injected handler.
      const reRes = await fetch(`${handle.url}/api/rerecord-chapter`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chapter: 2 }),
      });
      assert.equal(reRes.status, 200);
      assert.equal(rerecordCalls.length, 1);
      assert.equal(rerecordCalls[0].chapter, 2);

      // 8. POST /api/export + GET /api/export/status lifecycle.
      const expRes = await fetch(`${handle.url}/api/export`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ format: "mp4" }),
      });
      assert.equal(expRes.status, 202);
      const runningRes = await fetch(`${handle.url}/api/export/status`);
      const runningJson = (await runningRes.json()) as { status: string; format: string };
      assert.equal(runningJson.status, "running");
      assert.equal(runningJson.format, "mp4");

      finishExport?.();
      // Let microtasks flush cleanly without fixed sleeps.
      await exportDone;
      await new Promise<void>((r) => setImmediate(r));
      const doneRes = await fetch(`${handle.url}/api/export/status`);
      const doneJson = (await doneRes.json()) as { status: string; outFile: string };
      assert.equal(doneJson.status, "done");
      assert.ok(doneJson.outFile.endsWith("preview-export.mp4"));
    } finally {
      await handle.close();
    }
  });
});
