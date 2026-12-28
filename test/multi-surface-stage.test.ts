import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas, Image } from "@napi-rs/canvas";
import { Effect, Schema } from "effect";
import { afterAll, beforeAll, test } from "vitest";
import { renderRecording, type RenderResult } from "../src/compositor/render.js";
import { resolveConfig } from "../src/config.js";
import { RenderError, StepError } from "../src/errors.js";
import { resolveFfmpeg } from "../src/ffmpeg.js";
import { decodeTake, readTake, TakeManifest } from "../src/schema/take.js";
import { stageEdits, stageEvaluator, stageLayout } from "../src/stage/layouts.js";
import { createStageOrchestrator } from "../src/stage/orchestrator.js";
import type { SurfaceTrack, StageLayoutEvent } from "../src/stage/types.js";
import { manifest } from "./helpers.js";

const viewport = { width: 200, height: 144, deviceScaleFactor: 1 };
const tracks: SurfaceTrack[] = (["browser", "terminal", "code", "native"] as const).map(
  (kind, i) => {
    const id = ["alice", "bob", "editor", "device"][i];
    return {
      id,
      kind,
      dir: `surfaces/${id}`,
      viewport,
      color: ["#00ffff", "#ffff00", "#0000ff", "#ff00ff"][i],
      label: ["Alice", "Bob", "Code", "Native"][i],
    };
  },
);
const size = { width: 1000, height: 600, padding: 20, gap: 20, radius: 12 };
const config = resolveConfig({
  viewport,
  frame: { window: "minimal", padding: 10, shadow: false, background: "#101010" },
  output: { width: 480, height: 200, fps: 10, gif: { fps: 10 }, webp: { fps: 10 } },
});
const base = { createdAt: "2026-12-15", updatedAt: "2026-12-15", config };
const v2 = {
  ...base,
  version: 2,
  origin: 1730000000000,
  surfaces: tracks,
  stageEvents: [{ t: 0, layout: "grid" }],
};
const decode = (data: unknown) => Effect.runSync(decodeTake(data, "take.json"));

test("round-trips legacy chapters and heterogeneous stage tracks through the public schema", () => {
  const chapter = { name: "Arrival", dir: "chapters/1", setup: false, status: "recorded" };
  const v1 = decode({ ...base, version: 1, chapters: [chapter] });
  assert.equal(v1.version, 1);
  assert.deepEqual(v1.chapters, [chapter]);
  assert.deepEqual(decode(Schema.encodeSync(TakeManifest)(v1)), v1);
  const stage = decode(v2);
  assert.equal(stage.version, 2);
  assert.deepEqual(stage.surfaces, tracks);
  assert.equal(stage.origin, v2.origin);
  assert.deepEqual(stage.stageEvents, v2.stageEvents);
  assert.deepEqual(decode(Schema.encodeSync(TakeManifest)(stage)), stage);
});

test("rejects malformed clocks, duplicate IDs, traversal, invalid events and unrecognized versions", () => {
  for (const broken of [
    { origin: Infinity },
    { version: 3 },
    { surfaces: [] },
    { surfaces: [tracks[1], tracks[1]] },
    { surfaces: [{ ...tracks[0], dir: "../other" }] },
    { surfaces: [{ ...tracks[0], kind: "other" }] },
    { stageEvents: [{ t: 0, layout: "grid", duration: -3 }] },
    { stageEvents: [{ t: 0, layout: "unknown" }] },
  ])
    assert.throws(() => decode({ ...v2, ...broken }), RenderError);
});

test("places one, two and four slots with equal gutters and a raised live inset", () => {
  const layout = (mode: StageLayoutEvent["layout"]) =>
    stageLayout(size, tracks, { t: 0, layout: mode });
  assert.deepEqual(layout("single")[0].dstRect, { x: 20, y: 20, width: 960, height: 560 });
  assert.deepEqual(
    layout("split").map((l) => l.dstRect),
    [
      { x: 20, y: 20, width: 470, height: 560 },
      { x: 510, y: 20, width: 470, height: 560 },
    ],
  );
  const grid = layout("grid");
  assert.deepEqual(
    grid.map((l) => [l.dstRect.x, l.dstRect.y, l.dstRect.width, l.dstRect.height]),
    [
      [20, 20, 470, 270],
      [510, 20, 470, 270],
      [20, 310, 470, 270],
      [510, 310, 470, 270],
    ],
  );
  const [main, pip] = layout("main-pip");
  assert.deepEqual(main.dstRect, layout("single")[0].dstRect);
  assert.ok(pip.z > main.z && pip.shadow > main.shadow && pip.radius < main.radius);
  assert.ok(pip.dstRect.width < main.dstRect.width / 2);
  assert.equal(pip.dstRect.x + pip.dstRect.width, 960);
  assert.equal(pip.dstRect.y + pip.dstRect.height, 560);
});

test("a producer registers on the shared clock and a focus cue promotes the inset", () => {
  let t = 240;
  const stage = createStageOrchestrator({ origin: 90, now: () => t, toTake: (wall) => wall - 90 });
  for (const track of tracks) stage.register(track);
  stage.layout("main-pip", ["alice", "editor"]);
  t = 690;
  stage.focus("editor", { duration: 200, easing: "spring" });
  const cue = stage.stageEvents[1];
  assert.equal(stage.toTake(780), cue.t);
  assert.deepEqual(cue.surfaces, ["editor", "alice"]);
  const [a, b] = stageLayout(size, tracks, cue);
  assert.equal(a.label, "Code");
  assert.equal(a.dim, 0);
  assert.ok(b.dim > 0);
  assert.throws(() => stage.register(tracks[0]), StepError);
  assert.throws(() => stage.layout("split", ["alice", "alice"]), StepError);
  assert.throws(() => stage.focus("missing"), StepError);
  assert.equal(stage.stageEvents.length, 2);
});

test("interpolates entering, exiting and interrupted layers continuously with cubic and spring easing", () => {
  const events: StageLayoutEvent[] = [
    { t: 0, layout: "single" },
    { t: 100, layout: "split", duration: 400, easing: [0, 0, 1, 1] },
    { t: 300, layout: "grid", duration: 400, easing: "spring", focus: "bob" },
    { t: 900, layout: "single", surfaces: ["device"], duration: 300, easing: "smooth" },
  ];
  const at = stageEvaluator(size, tracks, events);
  assert.equal(at(100).length, 1);
  assert.equal(at(300)[0].dstRect.width, 715);
  assert.equal(at(300)[1].opacity, 0.5);
  assert.deepEqual(at(300), stageEvaluator(size, tracks, events.slice(0, 2))(300));
  assert.ok(at(301).find((s) => s.id === "alice")!.dstRect.width < 715);
  assert.ok(at(500).every((s) => s.opacity <= 1 && s.dim >= 0));
  assert.equal(at(700).length, 4);
  assert.equal(at(700).at(-1)?.id, "bob");
  assert.ok(at(1050).find((s) => s.id === "bob")!.opacity < 0.5);
  assert.deepEqual(
    at(1200).map((l) => l.id),
    ["device"],
  );
  assert.deepEqual(at(0), at(100));
});

test("layout edits use unedited video seconds, skip pauses and override recorded cues at the same time", () => {
  const m = manifest([
    { type: "recording", state: "pause", t: 200 },
    { type: "recording", state: "resume", t: 800 },
  ]);
  const edits = stageEdits(
    [{ layout: "single", t: 1000 }],
    m,
    resolveConfig({
      edits: [
        { layout: "split", surfaces: ["bob", "alice"], focus: "alice", at: "0.4s" },
        { layout: "grid", at: 1 },
      ],
    }),
    null,
  );
  assert.deepEqual(
    edits.map((e) => [e.layout, e.t]),
    [
      ["single", 1000],
      ["split", 1000],
      ["grid", 1600],
    ],
  );
  const layers = stageEvaluator(size, tracks, edits)(1500);
  assert.equal(layers.length, 2);
  assert.equal(layers.find((s) => s.id === "bob")?.dstRect.x, 20);
  assert.throws(
    () => stageEdits([], m, resolveConfig({ edits: [{ layout: "split" }] }), null),
    /at time/,
  );
});

const outDir = mkdtempSync(join(tmpdir(), "screenplay-stage-unit-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const output = (ext: string) => join(outDir, `actors.${ext}`);
let render: RenderResult;
let pixels: Buffer;
let held: Buffer;

function decodeVideo(file: string) {
  return execFileSync(
    resolveFfmpeg(),
    ["-v", "error", "-i", file, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"],
    { maxBuffer: 8 * 1024 * 1024 },
  );
}

beforeAll(async () => {
  const surfaces = tracks.slice(0, 2);
  for (const [i, track] of surfaces.entries()) {
    const dir = join(outDir, track.dir);
    mkdirSync(join(dir, "frames"), { recursive: true });
    const m = manifest(
      [
        { type: "mouse", t: 0, x: 40, y: 100 },
        { type: "mousedown", t: 100, button: "left", x: 40, y: 100 },
        { type: "mouseup", t: 200, button: "left", x: 40, y: 100 },
        { type: "redact", t: i ? 400 : 0, id: "field", target: "#field", style: "solid" },
        {
          type: "track",
          t: i ? 400 : 0,
          id: "field",
          rects: [{ x: 75, y: 52, width: 50, height: 40 }],
        },
        ...(!i ? [{ type: "unredact" as const, t: 399, id: "field" }] : []),
      ],
      { duration: 800, config },
    );
    m.frameSize = { width: 200, height: 144 };
    const ctx = createCanvas(200, 144).getContext("2d");
    m.frames = (i ? ["blue", "magenta"] : ["red", "lime"]).map((color, j) => {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 200, 144);
      ctx.fillStyle = "white";
      ctx.fillRect(94, 66, 12, 12);
      const file = color + ".png";
      writeFileSync(join(dir, "frames", file), ctx.canvas.toBuffer("image/png"));
      return { file, t: j * (i ? 500 : 300) };
    });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(m));
  }
  writeFileSync(
    join(outDir, "take.json"),
    JSON.stringify({ ...v2, surfaces, stageEvents: [{ t: 0, layout: "single" }] }),
  );
  render = await renderRecording({
    recordingDir: outDir,
    outFile: output("mp4"),
    outputs: ["webm", "gif", "webp"].map((ext) => ({ file: output(ext) })),
    config: { edits: [{ layout: "split", at: "0s" }] },
  });
  pixels = decodeVideo(output("mp4"));
  const master = manifest([{ type: "caption", text: "Live from the stage", t: 0, hold: 800 }], {
    duration: 800,
    config,
  });
  master.frames = [];
  writeFileSync(join(outDir, "manifest.json"), JSON.stringify(master));
  const another = await renderRecording({
    recordingDir: outDir,
    outFile: join(outDir, "held.mp4"),
    noSaveLook: true,
    contactSheet: false,
    config: {
      cards: { intro: { title: "Team chat", duration: 800 } },
      captions: { fontSize: 80 },
      edits: [
        { layout: "split", at: 0 },
        { freeze: true, at: 1, hold: 0.3 },
      ],
    },
  });
  held = decodeVideo(another.outFile);
}, 60000);

function rgb(frame: number, x: number, y: number, video = pixels) {
  const ix = ((frame * 200 + y) * 480 + x) * 3;
  return [...video.subarray(ix, ix + 3)].map((c) => Number(c > 128)).join("");
}

test("Skia exports four real formats and saves the layout override on the stage", async () => {
  assert.equal(render.renderer, "native");
  assert.equal(render.outputs.length, 4);
  assert.equal(render.durationMs, 800);
  assert.equal(readFileSync(output("mp4")).toString("ascii", 4, 8), "ftyp");
  assert.equal(readFileSync(output("webm")).readUInt32BE(), 0x1a45dfa3);
  assert.equal(readFileSync(output("gif")).toString("ascii", 0, 6), "GIF89a");
  assert.equal(readFileSync(output("webp")).toString("ascii", 8, 12), "WEBP");
  const saved = await Effect.runPromise(readTake(outDir));
  assert.deepEqual(saved?.renderConfig?.edits, [{ layout: "split", at: "0s" }]);
});

test("holds each track independently, shows both colored cursor tags, and masks a held frame on cue", () => {
  assert.equal(pixels.length, 480 * 200 * 3 * 8);
  for (let i = 0; i < 8; i++) {
    assert.equal(rgb(i, 50, 60), i < 3 ? "100" : "010");
    assert.equal(rgb(i, 290, 60), i < 5 ? "001" : "101");
    assert.equal(rgb(i, 123, 107) === "111", i >= 4);
    assert.equal(rgb(i, 357, 107) === "111", i < 4);
  }
  assert.equal(rgb(0, 76, 152), "011");
  assert.equal(rgb(0, 310, 152), "110");
});

test("the keyframe sheet shows the same masks on each side of the split", () => {
  const sheet = new Image();
  sheet.src = readFileSync(render.contactSheet!);
  assert.equal(sheet.width, 4 * 480 + 60);
  const ctx = createCanvas(sheet.width, sheet.height).getContext("2d");
  ctx.drawImage(sheet, 0, 0);
  const white = (x: number, y: number) => Math.min(...ctx.getImageData(x, y, 1, 1).data) > 200;
  assert.equal(white(12 + 123, 12 + 107), false);
  assert.equal(white(12 + 357, 12 + 107), true);
  assert.equal(white(12 + 123, 252 + 107), true);
  assert.equal(white(12 + 357, 252 + 107), false);
});

test("a director intro, freeze and caption share both surfaces' output clock", () => {
  assert.equal(held.length, 480 * 200 * 3 * 19);
  assert.equal(rgb(0, 50, 60, held), "000");
  assert.equal(rgb(0, 300, 60, held), "000");
  assert.equal(rgb(13, 50, 60, held), "100");
  assert.equal(rgb(15, 50, 60, held), "010");
  assert.equal(rgb(15, 290, 60, held), "001");
  assert.equal(rgb(17, 290, 60, held), "101");
  const text = (frame: number, y: number) => {
    let white = 0;
    for (let j = y; j < y + 35; j++)
      for (let x = 160; x < 320; x++) if (rgb(frame, x, j, held) === "111") white++;
    return white;
  };
  assert.ok(text(0, 80) > 20 && text(14, 158) > 20);
});
