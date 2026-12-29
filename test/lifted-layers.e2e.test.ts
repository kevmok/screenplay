import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createCanvas, Image, Path2D } from "@napi-rs/canvas";
import { Schema } from "effect";
import { afterAll, beforeAll, describe, test } from "vitest";
import { compare } from "../blood-render/screenplay_gpu/parity-fixture.mjs";
import {
  defineScenario,
  recordScenario,
  renderRecording,
  type RenderResult,
} from "../src/index.js";
import { recordScenario as recordInternal } from "../src/runner/index.js";
import { buildRenderPlanV1 } from "../src/compositor/blood-bridge.js";
import { drawFrame } from "../src/compositor/draw.js";
import { planRender } from "../src/compositor/render.js";
import { RecordingManifest, type Rect } from "../src/schema/manifest.js";

const binary = existsSync(resolve("blood-render/target/screenplay-engine"))
  ? resolve("blood-render/target/screenplay-engine")
  : resolve("blood-render/target/screenplay-gpu");
const metal = process.platform === "darwin" && existsSync(binary);
const dir = mkdtempSync(join(tmpdir(), "screenplay-lift-"));
const width = 960,
  height = 640;
const framesDir = join(dir, "frames");
const load = (file: string) => {
  const image = new Image();
  image.src = readFileSync(join(framesDir, file));
  return image;
};
let take: RecordingManifest;
let result: RenderResult;
let secret: Rect;
let metrics: { ssim: number; psnr: number; mae: number }[] = [];

beforeAll(async () => {
  const scenario = defineScenario(
    {
      viewport: { width, height, deviceScaleFactor: 1 },
      output: { width, height, fps: 20, motionBlur: { enabled: false } },
      capture: { format: "png", pacing: "fast" },
      cursor: { enabled: false },
      frame: {
        padding: 0,
        shadow: false,
        borderRadius: 0,
        background: "#111111",
        tilt: { maxDeg: 14 },
      },
      dryRun: { contactSheet: false },
      idleTrim: { enabled: false },
    },
    async (s) => {
      await s.goto(pathToFileURL(resolve("examples/demo-app/index.html")).href);
      await s.page.locator("#new-project").click();
      const dialog = s.page.locator(".dialog[data-open]");
      await dialog.evaluate(async (el) => {
        await Promise.all(el.getAnimations().map((a) => a.finished));
      });
      const repo = s.page.locator("#np-repo");
      const box = await repo.boundingBox();
      assert.ok(box);
      secret = box;
      await s.redact("#np-repo");
      await s.startRecording();
      await s.lift({ role: "dialog" }, { elevation: 70, scale: 1.1, backdropBlur: 4 });
      await s.zoom({ x: 300, y: 200 }, { scale: 1.25, duration: 440 });
      await s.unlift();
      await s.zoomOut({ duration: 260 });
      await s.lift("#np-title", { hold: 150, specular: false });
      await s.stopRecording();
    },
  );
  const recorded = await recordScenario(scenario, { outDir: dir, session: false });
  take = Schema.decodeUnknownSync(Schema.fromJsonString(RecordingManifest))(
    readFileSync(recorded.manifestPath, "utf8"),
  );
  const start = take.events.find((e) => e.type === "recording" && e.state === "start");
  const first = take.events.find((e) => e.type === "lift");
  assert.ok(start && first);
  const at = (first.t - start.t) / 1000;
  result = await renderRecording({
    recordingDir: dir,
    contactSheet: false,
    config: {
      edits: [{ lift: true, at, until: at + 0.7, elevation: 84, backdropBlur: 3, specular: true }],
    },
  });
  if (!metal) return;
  const cfg = take.config;
  const { setup, instructions } = planRender(take, cfg);
  const active = instructions.filter((f) => f.lift?.file === "layers/lift-1.png");
  const frames = [
    active.find((f) => f.lift!.progress > 0.35 && f.lift!.progress < 0.85),
    active.find((f) => f.lift!.progress === 1 && f.lift!.specularPhase! >= 0.48),
    active.filter((f) => f.lift!.progress === 1 && f.cam.tilt).at(-1),
    active.find((f) => f.lift!.progress < 0.8 && f.lift!.specularPhase! > 0.7 && f.cam.tilt),
  ].map((f) => {
    assert.ok(f);
    return f;
  });
  const outputPath = join(dir, "test.rgba");
  const plan = buildRenderPlanV1({
    cfg,
    setup,
    instructions: frames,
    framesDir,
    outputPath,
    background: { css: "#111111" },
    draft: false,
    withAudio: false,
    fonts: [],
  });
  const path = join(dir, "plan.json");
  writeFileSync(path, JSON.stringify({ ...plan, format: "rgba" }));
  execFileSync(binary, ["render", path]);
  const pixels = readFileSync(outputPath);
  const size = width * height * 4;
  assert.equal(pixels.length, size * frames.length);
  metrics = frames.map((frame, i) => {
    const canvas = createCanvas(width, height);
    const bg = createCanvas(width, height);
    const ctx = bg.getContext("2d");
    ctx.fillStyle = "#111111";
    ctx.fillRect(0, 0, width, height);
    drawFrame(
      {
        ctx: canvas.getContext("2d"),
        canvas,
        setup,
        bg,
        img: null,
        makePath: (d) => new Path2D(d),
        makeCanvas: createCanvas,
        cache: {},
      },
      frame,
      load,
    );
    return compare(canvas.data(), pixels.subarray(i * size, (i + 1) * size), width, height);
  });
}, 60_000);

afterAll(() => rmSync(dir, { force: true, recursive: true }));

test("captures a transparent masked dialog and pairs both explicit and timed exits", () => {
  const events = take.events.filter((e) => e.type === "lift" || e.type === "unlift");
  assert.deepEqual(
    events.map((e) => e.type),
    ["lift", "unlift", "lift", "unlift"],
  );
  const first = events[0],
    second = events[2];
  assert.ok(first.type === "lift" && second.type === "lift");
  assert.equal(first.file, "layers/lift-1.png");
  assert.equal(first.png, undefined);
  assert.equal(first.radius, 16);
  assert.equal(first.rect.width, 500);
  assert.equal(second.file, "layers/lift-2.png");
  assert.equal(second.specular, false);
  assert.ok(events[3].t - second.t >= 500);
  const image = load("../" + first.file);
  assert.equal(image.width, 500);
  const g = createCanvas(image.width, image.height).getContext("2d");
  g.drawImage(image, 0, 0);
  assert.equal(g.getImageData(0, 0, 1, 1).data[3], 0);
  assert.equal(g.getImageData(25, 25, 1, 1).data[3], 255);
  const x = Math.round(secret.x - first.rect.x),
    y = Math.round(secret.y - first.rect.y);
  const mask = g.getImageData(x, y, Math.floor(secret.width), Math.floor(secret.height)).data;
  for (let i = 0; i < mask.length; i += 4)
    assert.ok(mask[i] === 32 && mask[i + 1] === 33 && mask[i + 2] === 36 && mask[i + 3] === 255);
  const title = load("../" + second.file);
  const text = createCanvas(title.width, title.height).getContext("2d");
  text.drawImage(title, 0, 0);
  assert.equal(text.getImageData(title.width - 1, 4, 1, 1).data[3], 0);
  assert.ok(
    text
      .getImageData(0, 0, title.width, title.height)
      .data.some((value, i) => i % 4 === 3 && value > 0),
  );
});

test("renders a lifted MP4 with a retuned first lift", () => {
  assert.ok(result.frames > 20 && result.outputs[0].bytes > 1000);
  assert.equal(readFileSync(result.outFile).toString("ascii", 4, 8), "ftyp");
});

test.skipIf(!metal)(
  "matches Skia for entry, sheen, tilted hold and release on the captured UI",
  () => {
    console.log("Lift SSIM, PSNR and MAE", metrics);
    assert.equal(metrics.length, 4);
    for (const m of metrics) {
      assert.ok(m.ssim >= 0.99, JSON.stringify(m));
      assert.ok(m.psnr >= 35, JSON.stringify(m));
    }
  },
);

describe("whole-run capture without a session output directory", () => {
  const outDir = join(dir, "implicit");
  let implicit: RecordingManifest;
  beforeAll(async () => {
    const scenario = defineScenario(
      {
        viewport: { width: 320, height: 192, deviceScaleFactor: 1 },
        output: { width: 320, height: 192, fps: 20 },
        frame: { padding: 0, borderRadius: 0, shadow: false, background: "#111111" },
        capture: { format: "png", pacing: "fast" },
        dryRun: { contactSheet: false },
      },
      async (s) => {
        await s.page
          .setContent(`<style>body {background: #165249} section {background: white; width:200px;height:80px} aside {width:400px}</style>
        <section>Public <span>Private</span></section><aside>Too large</aside>`);
        await s.redact("span");
        await s.lift("section", { hold: 100 });
        await assert.rejects(s.lift("aside"), /fit inside the viewport/);
      },
    );
    const recorded = await recordInternal(scenario, { outDir, session: false });
    implicit = recorded.manifest;
    await renderRecording({ recordingDir: outDir, contactSheet: false });
  }, 60_000);

  test("restores the page for the screencast and materializes only the masked plate", () => {
    const plates = implicit.events.filter((e) => e.type === "lift");
    assert.equal(plates.length, 1);
    const first = plates[0];
    assert.ok(first.png);
    assert.deepEqual(readFileSync(join(outDir, first.file)), Buffer.from(first.png, "base64"));
    const page = createCanvas(320, 192).getContext("2d");
    const frames = planRender(implicit, implicit.config).instructions.filter((f) => f.lift);
    assert.ok(frames.length > 0);
    for (const file of new Set(frames.map((f) => f.file))) {
      const image = new Image();
      image.src = readFileSync(join(outDir, "frames", file));
      page.clearRect(0, 0, 320, 192);
      page.drawImage(image, 0, 0);
      assert.deepEqual([...page.getImageData(280, 150, 1, 1).data], [22, 82, 73, 255]);
    }
  });
});
