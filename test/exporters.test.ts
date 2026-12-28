import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeWorkerPlatform from "@effect/platform-node/NodeWorker";
import { createCanvas, Image } from "@napi-rs/canvas";
import { assert, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { afterAll, describe } from "vitest";
import { unsupportedByBlood } from "../src/compositor/blood-bridge.js";
import { formatOfFile, isExportFormat } from "../src/compositor/outputs.js";
import { render } from "../src/compositor/render.js";
import { clipKey } from "../src/compositor/voiceover.js";
import { resolveConfig } from "../src/config.js";
import { exportGuide, exportMarkdown, exportMdx } from "../src/exporters/mdx.js";
import { exportPlayer, PlayerTimeline } from "../src/exporters/player.js";
import {
  compileSteps,
  renderStepImage,
  synthesizeAltText,
  TourDocument,
} from "../src/exporters/steps-ir.js";
import { exportTour } from "../src/exporters/tour.js";
import { Ffmpeg } from "../src/ffmpeg.js";
import { LAYOUT_FILE, LAYOUT_VERSION } from "../src/layout-log.js";
import { decodeUserConfigSync } from "../src/schema/config.js";
import type { RecordedEvent } from "../src/types.js";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function makeTempDir(prefix = "screenplay-exporters-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

/** Draw a synthetic 640x360 frame with a distinct high-contrast red secret box and a blue button. */
function makeFrameBuffer(opts: {
  bg?: string;
  secretX?: number;
  secretY?: number;
  secretW?: number;
  secretH?: number;
  withButton?: boolean;
}): Buffer {
  const canvas = createCanvas(640, 360);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = opts.bg ?? "#f0f2f5";
  ctx.fillRect(0, 0, 640, 360);

  if (opts.withButton !== false) {
    ctx.fillStyle = "#2563eb";
    ctx.fillRect(200, 140, 140, 44);
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 16px sans-serif";
    ctx.fillText("Create", 242, 168);
  }

  // High-contrast striped secret region (bright red & white) so blur/pixelate/solid clearly changes pixels.
  const sx = opts.secretX ?? 20;
  const sy = opts.secretY ?? 20;
  const sw = opts.secretW ?? 140;
  const sh = opts.secretH ?? 36;
  ctx.fillStyle = "#dc2626";
  ctx.fillRect(sx, sy, sw, sh);
  ctx.fillStyle = "#ffffff";
  for (let x = sx + 8; x < sx + sw - 4; x += 16) {
    ctx.fillRect(x, sy + 6, 6, sh - 12);
  }

  return canvas.toBuffer("image/png");
}

/** Average absolute RGB difference inside a rectangle between two encoded images. */
function rectMeanDiff(bufA: Buffer, bufB: Buffer, x: number, y: number, w: number, h: number) {
  const imgA = new Image();
  imgA.src = bufA;
  const imgB = new Image();
  imgB.src = bufB;

  const cA = createCanvas(imgA.width, imgA.height);
  const gA = cA.getContext("2d");
  gA.drawImage(imgA, 0, 0);
  const dataA = gA.getImageData(x, y, w, h).data;

  const cB = createCanvas(imgB.width, imgB.height);
  const gB = cB.getContext("2d");
  gB.drawImage(imgB, 0, 0);
  const dataB = gB.getImageData(x, y, w, h).data;

  let sum = 0;
  const pixels = w * h;
  for (let i = 0; i < dataA.length; i += 4) {
    sum +=
      Math.abs(dataA[i] - dataB[i]) +
      Math.abs(dataA[i + 1] - dataB[i + 1]) +
      Math.abs(dataA[i + 2] - dataB[i + 2]);
  }
  return sum / (pixels * 3);
}

/** Create a tiny valid 48 kHz mono 16-bit PCM WAV buffer (~100ms silence). */
function makeSilenceWav(durationMs = 120): Buffer {
  const sampleRate = 48_000;
  const numSamples = Math.max(1, Math.round((sampleRate * durationMs) / 1000));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

interface SyntheticTakeOptions {
  title?: string;
  caption?: string;
  calloutText?: string;
  withRedaction?: boolean;
  redactStyle?: "blur" | "pixelate" | "solid";
  redactWithoutTrack?: boolean;
  withVoiceover?: boolean;
  extraConfig?: Record<string, unknown>;
}

function writeSyntheticTake(dir: string, opts: SyntheticTakeOptions = {}) {
  mkdirSync(join(dir, "frames"), { recursive: true });
  const rawFrame1 = makeFrameBuffer({ bg: "#f0f2f5", withButton: true });
  const rawFrame2 = makeFrameBuffer({ bg: "#e2e8f0", withButton: true });
  writeFileSync(join(dir, "frames", "0001.png"), rawFrame1);
  writeFileSync(join(dir, "frames", "0002.png"), rawFrame2);

  const caption = opts.caption ?? "Open the project creation dialog.";
  const events: RecordedEvent[] = [
    { type: "recording", t: 0, state: "start" },
    { type: "url", t: 0, url: "https://app.example.com/projects" },
    ...(opts.withRedaction
      ? [
          {
            type: "redact" as const,
            t: 0,
            id: "r1",
            target: ".secret-token",
            style: opts.redactStyle ?? "solid",
            amount: 16,
          },
          ...(opts.redactWithoutTrack
            ? []
            : [
                {
                  type: "track" as const,
                  t: 0,
                  id: "r1",
                  rects: [{ x: 20, y: 20, width: 140, height: 36 }],
                },
              ]),
        ]
      : []),
    {
      type: "callout",
      t: 100,
      id: "c1",
      target: "button:Create",
      text: opts.calloutText ?? "Start here",
    },
    {
      type: "track",
      t: 100,
      id: "c1",
      rects: [{ x: 200, y: 140, width: 140, height: 44 }],
    },
    { type: "caption", t: 120, text: caption },
    { type: "mousedown", t: 500, x: 268, y: 162, button: "left" },
    { type: "mouseup", t: 590, x: 268, y: 162, button: "left" },
    { type: "step", t: 740, name: "click", detail: 'button "Create"' },
    { type: "url", t: 1100, url: "https://app.example.com/projects/new" },
    { type: "caption", t: 1200, text: "Enter your workspace name." },
    { type: "step", t: 1500, name: "type", detail: '"acme-prod"' },
    { type: "recording", t: 2200, state: "stop" },
  ];

  const config = {
    name: opts.title ?? "Project Onboarding",
    viewport: { width: 640, height: 360, deviceScaleFactor: 1 },
    output: { width: 640, height: 360, fps: 30 },
    ...(opts.withVoiceover ? { voiceover: { command: "echo ok > {out}" } } : {}),
    ...opts.extraConfig,
  };

  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify(
      {
        version: 1,
        createdAt: "2026-12-28T00:00:00.000Z",
        config,
        viewport: { width: 640, height: 360, deviceScaleFactor: 1 },
        frameSize: { width: 640, height: 360 },
        frames: [
          { t: 0, file: "0001.png" },
          { t: 1000, file: "0002.png" },
        ],
        events,
        duration: 2200,
      },
      null,
      2,
    ),
  );

  // Write layout.jsonl with a wrapper `main` element and a smaller `button` element so smallest-box matching is tested.
  const header = { layout: LAYOUT_VERSION, viewport: { width: 640, height: 360 } };
  const snap1 = {
    t: 200,
    why: "start",
    set: [
      ["main", "Workspace", 1, 0, 0, 640, 360],
      ["button", "Create project", 1, 196, 136, 148, 52, 200, 140, 140, 44],
    ],
    gone: [],
  };
  writeFileSync(join(dir, LAYOUT_FILE), `${JSON.stringify(header)}\n${JSON.stringify(snap1)}\n`);

  if (opts.withVoiceover) {
    mkdirSync(join(dir, "voiceover"), { recursive: true });
    const vo = { voice: undefined, rate: undefined, command: "echo ok > {out}" };
    const engine = { kind: "command" as const, words: ["echo", "ok", ">", "{out}"] };
    for (const line of [caption, "Enter your workspace name."]) {
      const key = clipKey(engine, vo, line);
      writeFileSync(join(dir, "voiceover", `${key}.wav`), makeSilenceWav(150));
    }
  }

  return { rawFrame1, rawFrame2 };
}

function writeChapteredTake(dir: string) {
  const ch1Dir = join(dir, "chapter-01");
  const ch2Dir = join(dir, "chapter-02");
  writeSyntheticTake(ch1Dir, {
    title: "Setup",
    caption: "First chapter step.",
    withRedaction: true,
    redactStyle: "solid",
  });
  writeSyntheticTake(ch2Dir, {
    title: "Deploy",
    caption: "Second chapter step.",
    withRedaction: false,
  });

  writeFileSync(
    join(dir, "take.json"),
    JSON.stringify(
      {
        version: 1,
        name: "Chaptered Tour Demo",
        createdAt: "2026-12-28T00:00:00.000Z",
        updatedAt: "2026-12-28T00:00:00.000Z",
        config: {
          name: "Chaptered Tour Demo",
          viewport: { width: 640, height: 360, deviceScaleFactor: 1 },
          output: { width: 640, height: 360, fps: 30 },
        },
        chapters: [
          {
            name: "Setup",
            setup: false,
            status: "recorded",
            dir: "chapter-01",
          },
          {
            name: "Deploy",
            setup: false,
            status: "recorded",
            dir: "chapter-02",
          },
        ],
      },
      null,
      2,
    ),
  );
}

const RenderTestLayer = Layer.mergeAll(
  Ffmpeg.layer,
  NodeWorkerPlatform.layerPlatform,
  NodeChildProcessSpawner.layer.pipe(
    Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
  ),
);

describe("exporters", () => {
  it.live(
    "compiles steps IR with layout drawnBox hotspot, target role/name, callout, caption and voiceover",
    () =>
      Effect.gen(function* () {
        const dir = makeTempDir();
        writeSyntheticTake(dir, { withRedaction: true, withVoiceover: true });

        const compiled = yield* compileSteps({ recordingDir: dir });
        assert.strictEqual(compiled.steps.length, 2);
        assert.strictEqual(compiled.title, "Project Onboarding");

        const first = compiled.steps[0].step;
        assert.strictEqual(first.index, 1);
        assert.strictEqual(first.action, "click");
        assert.deepStrictEqual(first.target, {
          role: "button",
          name: "Create project",
          nth: 1,
          box: { x: 200, y: 140, width: 140, height: 44 },
        });
        assert.strictEqual(first.hotspot?.source, "layout");
        assert.deepStrictEqual(first.hotspot?.box, { x: 200, y: 140, width: 140, height: 44 });
        assert.strictEqual(first.hotspot?.leftPct, 31.25);
        assert.strictEqual(first.hotspot?.topPct, 38.89);
        assert.strictEqual(first.callout, "Start here");
        assert.strictEqual(first.caption, "Open the project creation dialog.");
        assert.strictEqual(first.redactedCount, 1);
        assert.include(first.alt, 'button "Create project"');
        assert.isDefined(first.voiceover);
        assert.include(compiled.steps[0].voiceoverPath ?? "", "voiceover");
      }),
  );

  it.live("redacts sensitive pixels in exported stills using redactStill", () =>
    Effect.gen(function* () {
      const dir = makeTempDir();
      const { rawFrame1 } = writeSyntheticTake(dir, {
        withRedaction: true,
        redactStyle: "solid",
      });

      const compiled = yield* compileSteps({ recordingDir: dir });
      const redacted = yield* renderStepImage(compiled.steps[0], compiled.viewport, {
        encoding: "png",
      });
      // The red/white striped box at (20,20,140,36) must differ sharply after solid redaction.
      const secretDiff = rectMeanDiff(rawFrame1, redacted.buffer, 20, 20, 140, 36);
      assert.isAbove(secretDiff, 20);
      // An unrelated untouched region of the frame should remain identical.
      const cleanDiff = rectMeanDiff(rawFrame1, redacted.buffer, 450, 250, 100, 60);
      assert.strictEqual(cleanDiff, 0);
    }),
  );

  it.live("fails closed when redaction is disabled or lacks recorded track bounds", () =>
    Effect.gen(function* () {
      const dirNoRedact = makeTempDir();
      writeSyntheticTake(dirNoRedact, { withRedaction: true });
      const err1 = yield* Effect.flip(
        compileSteps({ recordingDir: dirNoRedact, config: { redact: false } }),
      );
      assert.strictEqual(err1._tag, "RenderError");
      assert.match(err1.message, /redact: false/i);

      const dirUntracked = makeTempDir();
      writeSyntheticTake(dirUntracked, { withRedaction: true, redactWithoutTrack: true });
      const err2 = yield* Effect.flip(compileSteps({ recordingDir: dirUntracked }));
      assert.strictEqual(err2._tag, "RenderError");
      assert.match(err2.message, /no recorded track bounds/i);

      const dirMissingFrame = makeTempDir();
      writeSyntheticTake(dirMissingFrame, { withRedaction: true });
      const compiled = yield* compileSteps({ recordingDir: dirMissingFrame });
      rmSync(compiled.steps[0].framePath);
      const err3 = yield* Effect.flip(renderStepImage(compiled.steps[0], compiled.viewport));
      assert.strictEqual(err3._tag, "RenderError");
      assert.match(err3.message, /missing/i);
    }),
  );

  it.live("exports standalone and sidecar interactive HTML tours with XSS-safe embedding", () =>
    Effect.gen(function* () {
      const dir = makeTempDir();
      writeSyntheticTake(dir, {
        title: "Demo </script><img src=x onerror=alert(1)>",
        caption: "Click <b>Create</b> & continue",
        withRedaction: true,
        withVoiceover: true,
      });

      const standaloneOut = join(dir, "standalone-tour.html");
      const standalone = yield* exportTour({
        recordingDir: dir,
        outPath: standaloneOut,
        cta: { label: "Try it", url: "https://example.com/start" },
      });
      assert.strictEqual(standalone.standalone, true);
      assert.strictEqual(standalone.steps, 2);
      assert.isTrue(existsSync(standaloneOut));

      const html = readFileSync(standaloneOut, "utf8");
      assert.include(html, "data:image/webp;base64,");
      assert.include(html, "data:audio/wav;base64,");
      assert.include(html, "screenplay:step_viewed");
      assert.include(html, "screenplay:completed");
      assert.include(html, "screenplay:cta_clicked");
      assert.include(html, "prefers-reduced-motion");
      // XSS payload must be escaped in both HTML text and embedded JSON.
      assert.notInclude(html, "</script><img src=x onerror=alert(1)>");
      assert.include(html, "\\u003c/script\\u003e");

      const sidecarDir = join(dir, "tour-bundle");
      const sidecar = yield* exportTour({
        recordingDir: dir,
        outPath: sidecarDir,
        sidecar: true,
      });
      assert.strictEqual(sidecar.standalone, false);
      assert.isTrue(existsSync(join(sidecarDir, "index.html")));
      assert.isTrue(existsSync(join(sidecarDir, "tour.json")));
      assert.isTrue(existsSync(join(sidecarDir, "images", "step-01.webp")));
      assert.isTrue(existsSync(join(sidecarDir, "audio")) && !!sidecar.audioDir);

      const decoded = Schema.decodeUnknownSync(TourDocument)(
        JSON.parse(readFileSync(join(sidecarDir, "tour.json"), "utf8")),
      );
      assert.strictEqual(decoded.steps.length, 2);
      assert.strictEqual(decoded.steps[0].hotspot?.source, "layout");
    }),
  );

  it.live(
    "exports annotated MDX and Markdown guides with frontmatter, alt text, and redacted annotated images",
    () =>
      Effect.gen(function* () {
        const dir = makeTempDir();
        const { rawFrame1 } = writeSyntheticTake(dir, {
          withRedaction: true,
          redactStyle: "solid",
        });

        const mdxOut = join(dir, "guide.mdx");
        const mdxRes = yield* exportMdx({
          recordingDir: dir,
          outFile: mdxOut,
          encoding: "png",
        });
        assert.strictEqual(mdxRes.format, "mdx");
        assert.strictEqual(mdxRes.images.length, 2);
        const mdxText = readFileSync(mdxOut, "utf8");
        assert.include(mdxText, '---\ntitle: "Project Onboarding"');
        assert.include(mdxText, "<Steps>");
        assert.include(mdxText, '<Step title="Click Create project">');
        assert.include(mdxText, 'Click button "Create project"');
        assert.include(mdxText, "> **Tip:** Start here");
        assert.include(mdxText, "./images/step-01.png");

        // Step image must be both redacted (secret box changed) AND annotated (button border changed).
        const annotatedBuf = readFileSync(mdxRes.images[0]);
        assert.isAbove(rectMeanDiff(rawFrame1, annotatedBuf, 20, 20, 140, 36), 20);
        assert.isAbove(rectMeanDiff(rawFrame1, annotatedBuf, 190, 130, 32, 32), 5);

        const mdOut = join(dir, "guide.md");
        const mdRes = yield* exportMarkdown({
          recordingDir: dir,
          outFile: mdOut,
          imagesSubdir: "md-images",
        });
        assert.strictEqual(mdRes.format, "md");
        const mdText = readFileSync(mdOut, "utf8");
        assert.notInclude(mdText, "<Steps>");
        assert.include(mdText, "## 1. Click Create project");
        assert.include(mdText, "./md-images/step-01.webp");

        const plainMdx = yield* exportGuide({
          recordingDir: dir,
          outFile: join(dir, "plain.mdx"),
          format: "mdx",
          mdxStyle: "plain",
        });
        assert.notInclude(readFileSync(plainMdx.file, "utf8"), "<Steps>");
      }),
  );

  it.live(
    "exports chaptered <screenplay-player> bundle with valid timeline.json and redacted poster",
    () =>
      Effect.gen(function* () {
        const dir = makeTempDir();
        writeChapteredTake(dir);
        const ch1Raw = readFileSync(join(dir, "chapter-01", "frames", "0001.png"));

        const playerDir = join(dir, "player-out");
        const res = yield* exportPlayer({
          recordingDir: dir,
          outPath: playerDir,
          videoSrc: "./demo.mp4",
          posterEncoding: "png",
        });

        assert.isTrue(existsSync(res.timelineFile));
        assert.isTrue(existsSync(res.scriptFile));
        assert.isTrue(existsSync(res.htmlFile));
        assert.isDefined(res.posterFile);
        assert.isTrue(existsSync(res.posterFile!));
        // Poster from chapter 1 must hide the redacted secret box.
        assert.isAbove(rectMeanDiff(ch1Raw, readFileSync(res.posterFile!), 20, 20, 140, 36), 20);

        const timeline = Schema.decodeUnknownSync(PlayerTimeline)(
          JSON.parse(readFileSync(res.timelineFile, "utf8")),
        );
        assert.strictEqual(timeline.version, 1);
        assert.strictEqual(timeline.chapters.length, 2);
        assert.strictEqual(timeline.chapters[0].name, "Setup");
        assert.strictEqual(timeline.chapters[1].name, "Deploy");
        assert.strictEqual(timeline.chapters[1].startMs, 2200);
        assert.strictEqual(timeline.steps.length, 4);
        assert.isAbove(timeline.captions.length, 0);
        assert.strictEqual(timeline.video, "./demo.mp4");

        const js = readFileSync(res.scriptFile, "utf8");
        assert.include(js, 'customElements.define("screenplay-player"');
        assert.include(js, "Search transcript");
        assert.include(js, "prefers-reduced-motion");

        const html = readFileSync(res.htmlFile, "utf8");
        assert.include(html, "<screenplay-player");
        assert.include(html, 'src="./demo.mp4"');
        assert.include(html, 'timeline="./timeline.json"');
      }),
  );

  it.live("routes non-video export formats around Blood GPU and ffmpeg inside render()", () =>
    Effect.gen(function* () {
      for (const fmt of ["tour", "mdx", "md", "player"] as const) {
        const cfg = resolveConfig(decodeUserConfigSync({ output: { format: fmt } }));
        assert.strictEqual(isExportFormat(fmt), true);
        assert.match(unsupportedByBlood(cfg) ?? "", /non-video export format/);
      }
      assert.strictEqual(formatOfFile("docs/tour.html"), "tour");
      assert.strictEqual(formatOfFile("docs/guide.mdx"), "mdx");
      assert.strictEqual(formatOfFile("docs/guide.md"), "md");

      const dir = makeTempDir();
      writeSyntheticTake(dir, { withRedaction: true });

      const tourRender = yield* render({
        recordingDir: dir,
        config: { output: { format: "tour" } },
      }).pipe(Effect.provide(RenderTestLayer));
      assert.strictEqual(tourRender.frames, 0);
      assert.strictEqual(tourRender.renderer, "native");
      assert.strictEqual(tourRender.outputs.length, 1);
      assert.strictEqual(tourRender.outputs[0].format, "tour");
      assert.isTrue(existsSync(tourRender.outFile));

      const multiExport = yield* render({
        recordingDir: dir,
        outputs: [{ file: join(dir, "custom.mdx") }, { file: join(dir, "custom.md") }],
      }).pipe(Effect.provide(RenderTestLayer));
      assert.strictEqual(multiExport.frames, 0);
      assert.strictEqual(multiExport.outputs.length, 2);
      assert.isTrue(existsSync(join(dir, "custom.mdx")));
      assert.isTrue(existsSync(join(dir, "custom.md")));

      // Verify alt text synthesis helper directly.
      assert.strictEqual(
        synthesizeAltText({
          action: "click",
          title: "Click Save",
          target: { role: "button", name: "Save", box: { x: 0, y: 0, width: 10, height: 10 } },
        }),
        'Click button "Save"',
      );
    }),
  );
});
