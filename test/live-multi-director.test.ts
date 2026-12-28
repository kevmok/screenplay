import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas, Image } from "@napi-rs/canvas";
import { Effect, Schema } from "effect";
import { afterAll, beforeAll, test } from "vitest";
import {
  CausalSignal,
  createStageOrchestrator,
  planDirectedStage,
  renderRecording,
  StageTake,
  type RenderResult,
  type SurfaceTrack,
} from "../src/index.js";
import { buildTimeline, outToSource, sourceToOut } from "../src/compositor/plan.js";
import { resolveConfig } from "../src/config.js";
import { RenderError, StepError } from "../src/errors.js";
import { resolveFfmpeg } from "../src/ffmpeg.js";
import { decodeTake } from "../src/schema/take.js";
import { manifest } from "./helpers.js";

const viewport = { width: 240, height: 144, deviceScaleFactor: 1 };
const surfaces: SurfaceTrack[] = (["terminal", "code", "browser"] as const).map((kind, i) => {
  const id = ["cli", "code", "web"][i];
  return { id, kind, viewport, dir: `surfaces/${id}` };
});
const config = resolveConfig({
  viewport,
  output: { width: 480, height: 270, fps: 10 },
  frame: { padding: 10, shadow: false, background: "#101010" },
});
const signals: CausalSignal[] = [
  { t: 300, name: "terminal.match", from: "cli", rect: { x: 120, y: 72, width: 0, height: 0 } },
  { t: 800, name: "code.reveal", from: "code", rect: { x: 120, y: 72, width: 0, height: 0 } },
  { t: 6500, name: "build", from: "code", correlationId: "req-42" },
  {
    t: 7150,
    name: "browser.response",
    from: "web",
    correlationId: "req-42",
    detail: "POST /deploy → 200",
  },
];
const take: StageTake = {
  version: 2,
  origin: 1730000000000,
  createdAt: "2026-12-15",
  updatedAt: "2026-12-15",
  config,
  chapters: [],
  surfaces,
  stageEvents: [],
  signals,
};
const plan = (signals: CausalSignal[]) => planDirectedStage({ take, durationMs: 8000, signals });

test("the stage bus stamps and snapshots typed JSON, v2 decodes older takes and rejects bad data", () => {
  let now = 32;
  const stage = createStageOrchestrator({ origin: 123, now: () => now, toTake: (w) => w - 123 });
  stage.director.enable({ causalWindowMs: 300 });
  const detail = { pending: ["one", "two"], ok: true };
  stage.emit("deploy", { from: "cli", to: "web", correlationId: "req-42", detail });
  detail.pending.push("three");
  now += 200;
  stage.emit("ack", { from: "web" });
  assert.deepEqual(stage.signals[0].detail, { pending: ["one", "two"], ok: true });
  assert.equal(stage.signals[1].t, 232);
  assert.throws(() => stage.emit("", {}), StepError);
  assert.throws(() => stage.director.enable({ idleSpeed: 0 }), StepError);
  const data = { ...take, signals: [...stage.signals], director: stage.director.rules };
  const encoded = Schema.encodeSync(StageTake)(data);
  const decoded = Effect.runSync(decodeTake(JSON.parse(JSON.stringify(encoded)), "take.json"));
  assert.equal(decoded.version, 2);
  assert.deepEqual(decoded.signals, data.signals);
  assert.deepEqual(decoded.director, data.director);
  const { signals: _signals, ...legacy } = take;
  assert.deepEqual(Schema.decodeSync(StageTake)(legacy).signals, []);
  assert.equal(Schema.is(CausalSignal)({ ...signals[0], t: Infinity }), false);
  for (const bad of [{ from: "../x" }, { t: -1 }, { rect: { x: 1 } }, { correlationId: 9 }])
    assert.throws(
      () =>
        Effect.runSync(decodeTake({ ...take, signals: [{ ...signals[0], ...bad }] }, "take.json")),
      RenderError,
    );
});

test("addresses win over nearby noise and can bridge to an uninstrumented destination", () => {
  const deploy = { t: 500, name: "deploy", from: "cli", to: "web", detail: "Deploy" };
  for (const events of [
    [deploy],
    [deploy, { ...signals[1], t: 600 }, { name: "browser.dom", t: 980, from: "web" }],
  ]) {
    const result = plan(events);
    assert.deepEqual(
      result.links.map((l) => [l.from, l.to, l.badge]),
      [["cli", "web", "Deploy"]],
    );
    assert.deepEqual(
      result.stageEvents.map((e) => [e.layout, e.surfaces, e.focus]),
      [
        ["single", ["cli"], undefined],
        ["split", ["cli", "web"], undefined],
        ["single", ["web"], "web"],
      ],
    );
  }
});

test("temporal pairing respects the window, different IDs, surface identity and explicit correlations", () => {
  const cause = { name: "browser.click", from: "web", t: 100 };
  const effect = { name: "browser.dom", from: "code", t: 500 };
  assert.equal(plan([effect, cause]).links.length, 1);
  assert.equal(plan([cause, { ...effect, t: 6000 }]).links.length, 0);
  assert.equal(plan([cause, { ...effect, from: "web" }]).links.length, 0);
  assert.equal(
    plan([
      { ...cause, correlationId: "first" },
      { ...effect, correlationId: "second" },
    ]).links.length,
    0,
  );
  const result = plan([
    { ...cause, correlationId: "blue" },
    { ...effect, from: "cli" },
    { ...effect, t: 6000, correlationId: "blue" },
  ]);
  assert.deepEqual(
    result.links.map((l) => [l.from, l.to, l.badge]),
    [["web", "code", "blue"]],
  );
  assert.ok(result.links[0].end > 6000);
});

test("a correlated response wins over earlier DOM noise and anchors on the resulting toast", () => {
  const button = { x: 90, y: 20, width: 24, height: 18 };
  const toast = { x: 150, y: 100, width: 80, height: 22 };
  const result = plan([
    { name: "browser.click", from: "web", t: 90, rect: button },
    { name: "submit", from: "web", to: "code", t: 100, correlationId: "message" },
    { name: "browser.dom", from: "code", t: 150 },
    { name: "browser.response", from: "code", t: 4000, correlationId: "message" },
    { name: "browser.dom", from: "code", t: 4050, rect: toast },
  ]);
  assert.equal(result.links.length, 1);
  assert.ok(result.links[0].end > 4000);
  assert.deepEqual(result.links[0].fromRect, button);
  assert.deepEqual(result.links[0].toRect, toast);
});

test("a manual cue interrupts the bridge and holds, without changing the source signals", () => {
  const manual = { t: 680, layout: "grid" as const, duration: 100 };
  const input = { take: { ...take, stageEvents: [manual] }, durationMs: 8000 };
  const original = structuredClone(input);
  const result = planDirectedStage(input);
  assert.equal(result.links.length, 1);
  assert.equal(result.links[0].end, 680);
  assert.deepEqual(result.stageEvents.at(-1), manual);
  assert.deepEqual(planDirectedStage(input), result);
  assert.deepEqual(input, original);
  assert.deepEqual(
    planDirectedStage({ ...input, take: { ...take, stageEvents: [{ ...manual, t: 0 }] } }).links,
    [],
  );
});

test("one dual clock compresses only shared quiet gaps and preserves an offscreen action and a keep", () => {
  const m = manifest([], { duration: 10000, config });
  const activity = [
    {
      frames: [{ t: 0, file: "a" }],
      events: [{ type: "idle" as const, t: 0, end: 10000, reason: "build" }],
    },
    {
      frames: [{ t: 4000, file: "b" }],
      events: [
        { type: "idle" as const, t: 6500, end: 9800, reason: "inspect", edit: "keep" as const },
      ],
    },
  ];
  const input = { take, signals: [], activity, durationMs: m.duration };
  const { idle } = planDirectedStage(input);
  assert.ok(idle.length);
  assert.ok(idle.every((gap) => (gap.end < 4000 || gap.t > 4000) && gap.end <= 6500));
  const { ranges, outDuration } = buildTimeline({ ...m, events: [...m.events, ...idle] }, config);
  assert.ok(outDuration < 8000);
  for (const t of [0, 1200, 4000, 4200, 6500, 9100, 10000]) {
    const out = sourceToOut(ranges, t)!;
    assert.ok(Math.abs(outToSource(ranges, out) - t) < 0.001);
  }
  assert.deepEqual(planDirectedStage({ ...input, rules: { compressIdle: false } }).idle, []);
  assert.deepEqual(planDirectedStage({ ...input, activity: [...activity, m] }).idle, []);
});

test("a continuously painting spinner is idle only while the other surfaces are quiet", () => {
  const spinner = manifest([{ type: "loading", what: "spinner", t: 0, end: 10000 }], {
    duration: 10000,
  });
  const editor = { frames: [{ t: 5000, file: "change.png" }], events: [] };
  const { idle } = planDirectedStage({
    take,
    durationMs: 10000,
    signals: [],
    activity: [spinner, editor],
  });
  assert.equal(idle.length, 2);
  assert.ok(idle[0].end < 5000 && idle[1].t > 5000);
});

const dir = mkdtempSync(join(tmpdir(), "screenplay-directed-unit-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let movie: RenderResult, manual: RenderResult;
let frames: Buffer, manualFrames: Buffer;
function decode(file: string) {
  return execFileSync(
    resolveFfmpeg(),
    ["-v", "error", "-i", file, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
    { maxBuffer: 40 * 1024 * 1024 },
  );
}

beforeAll(async () => {
  for (const [i, surface] of surfaces.entries()) {
    const path = join(dir, surface.dir);
    mkdirSync(join(path, "frames"), { recursive: true });
    const m = manifest([], { duration: 8000, config });
    m.frames = [{ t: 0, file: "frame.png" }];
    m.frameSize = { width: viewport.width, height: viewport.height };
    const ctx = createCanvas(viewport.width, viewport.height).getContext("2d");
    ctx.fillStyle = ["#a12b27", "#175f29", "#233bac"][i];
    ctx.fillRect(0, 0, viewport.width, viewport.height);
    writeFileSync(join(path, "frames", "frame.png"), ctx.canvas.toBuffer("image/png"));
    writeFileSync(join(path, "manifest.json"), JSON.stringify(m));
  }
  writeFileSync(join(dir, "take.json"), JSON.stringify(take));
  movie = await renderRecording({
    recordingDir: dir,
    outFile: join(dir, "directed.mp4"),
    noSaveLook: true,
    director: { transitionMs: 100, pulseMs: 800, idleSpeed: 5 },
  });
  frames = decode(movie.outFile);
  manual = await renderRecording({
    recordingDir: dir,
    outFile: join(dir, "manual.mp4"),
    noSaveLook: true,
    director: { compressIdle: false },
    contactSheet: false,
    config: { edits: [{ at: 0, layout: "single", surfaces: ["web"] }] },
  });
  manualFrames = decode(manual.outFile);
}, 60000);

function rgb(data: Buffer, frame: number, x: number, y: number) {
  const index = 3 * ((frame * 270 + y) * 480 + x);
  return [...data.subarray(index, index + 3)];
}

test("Skia encodes all three cards and a moving bright pulse across the gutter into the MP4 and sheet", () => {
  assert.equal(readFileSync(movie.outFile).toString("ascii", 4, 8), "ftyp");
  assert.ok(movie.durationMs < 5000);
  const sheet = new Image();
  sheet.src = readFileSync(movie.contactSheet!);
  assert.ok(sheet.width > 480 && sheet.height > 270);
  assert.ok(rgb(frames, 1, 240, 135)[0] > 130);
  assert.ok(rgb(frames, 7, 50, 120)[0] > 130);
  assert.ok(rgb(frames, 7, 420, 120)[1] > 70);
  assert.ok(rgb(frames, 16, 240, 135)[1] > 70);
  assert.ok(rgb(frames, movie.frames - 1, 240, 135)[2] > 145);
  const bright = (frame: number, left: number, right: number) => {
    let count = 0;
    for (let x = left; x < right; x++)
      for (let y = 95; y < 150; y++) if (Math.min(...rgb(frames, frame, x, y)) > 180) count++;
    return count;
  };
  assert.ok(bright(7, 237, 243) > 0);
  assert.ok(bright(5, 135, 195) > bright(9, 135, 195));
  assert.ok(bright(9, 295, 350) > bright(5, 295, 350));
});

test("a render-time layout edit holds over subsequent signals, with the source take untouched", () => {
  assert.equal(manual.durationMs, 8000);
  for (const i of [1, 7, 35, 71, 79]) assert.ok(rgb(manualFrames, i, 240, 135)[2] > 145);
  assert.equal(readFileSync(join(dir, "take.json"), "utf8"), JSON.stringify(take));
});
