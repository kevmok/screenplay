import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas, Image } from "@napi-rs/canvas";
import { afterAll, beforeAll, test } from "vitest";
import { compareRecordings, type CompareResult } from "../src/compositor/compare.js";
import { RenderError } from "../src/errors.js";
import { resolveFfmpeg } from "../src/ffmpeg.js";
import { manifest } from "./helpers.js";

const root = mkdtempSync(join(tmpdir(), "screenplay-compare-"));
const takeA = join(root, "before"),
  takeB = join(root, "after");
const common = { takeA, takeB, width: 480, height: 200, fps: 10, timers: true };
const path = (file: string) => join(root, "out", file);
afterAll(() => rmSync(root, { force: true, recursive: true }));

// The centre white square is covered by a tracked redaction. On the right a saved
// box comes on at 100 ms, while the same frame is still being displayed.
function take(dir: string, first: boolean) {
  mkdirSync(join(dir, "frames"), { recursive: true });
  const m = manifest(
    [
      { type: "redact", t: 0, id: "email", target: "#email", style: "solid" },
      { type: "track", t: 0, id: "email", rects: [{ x: 60, y: 30, width: 40, height: 30 }] },
      first
        ? { type: "step", t: 200, name: "Checkout" }
        : { type: "step", t: 500, name: "mark", detail: "Checkout" },
    ],
    {
      duration: first ? 400 : 1000,
      config: { viewport: { width: 160, height: 90, deviceScaleFactor: 2 } },
    },
  );
  m.frameSize = { width: 320, height: 180 };
  m.renderConfig = {
    redact: {
      style: "solid",
      boxes: [{ box: { x: 105, y: 30, width: 30, height: 30 }, from: 0.1 }],
    },
  };
  const frame = createCanvas(320, 180);
  const ctx = frame.getContext("2d");
  const colors = first ? ["red", "lime", "magenta"] : ["blue", "yellow"];
  m.frames = colors.map((color, i) => {
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 320, 180);
    ctx.fillStyle = "white";
    for (const x of [160, 240]) ctx.fillRect(x - 10, 80, 20, 20);
    const file = color + ".png";
    writeFileSync(join(dir, "frames", file), frame.toBuffer("image/png"));
    return { t: i * (first ? 200 : 500), file };
  });
  const json = JSON.stringify(m);
  writeFileSync(join(dir, "manifest.json"), json);
  return json;
}

function decode(result: CompareResult) {
  const { width, height, frames } = result;
  const pixels = execFileSync(
    resolveFfmpeg(),
    [
      "-v",
      "error",
      "-i",
      result.outFile,
      "-vsync",
      "0",
      "-pix_fmt",
      "rgb24",
      "-f",
      "rawvideo",
      "-",
    ],
    { maxBuffer: 8 * 1024 * 1024 },
  );
  assert.equal(pixels.length, width * height * frames * 3);
  const row = (frame: number, x: number, y: number, length = 1) => {
    const offset = ((frame * height + y) * width + x) * 3;
    return pixels.subarray(offset, offset + length * 3);
  };
  return {
    rgb: (frame: number, x: number, y: number) =>
      [...row(frame, x, y)].map((c) => (c > 128 ? 1 : 0)).join(""),
    hud: (frame: number, x: number) =>
      Buffer.concat(Array.from({ length: 22 }, (_, i) => row(frame, x, 24 + i, 102))),
  };
}

let split: ReturnType<typeof decode>,
  aligned: ReturnType<typeof decode>,
  wipe: ReturnType<typeof decode>,
  stack: ReturnType<typeof decode>;
let gif: CompareResult, mp4: CompareResult, originals: string[];
beforeAll(async () => {
  originals = [take(takeA, true), take(takeB, false)];
  gif = await compareRecordings({
    ...common,
    background: "#101010",
    labels: ["v1", "v2"],
    outFile: path("split.gif"),
  });
  split = decode(gif);
  mp4 = await compareRecordings({ ...common, sync: "step:Checkout", outFile: path("aligned.mp4") });
  aligned = decode(mp4);
  wipe = decode(
    await compareRecordings({
      ...common,
      mode: "wipe",
      width: 320,
      height: 180,
      outFile: path("wipe.mp4"),
    }),
  );
  stack = decode(
    await compareRecordings({
      ...common,
      mode: "stack",
      sync: "stretch",
      width: 320,
      height: 480,
      background: "ocean",
      outFile: path("stack.gif"),
    }),
  );
});

test("split holds the final frame and freezes only the finished take's timer", () => {
  assert.equal(readFileSync(gif.outFile).toString("ascii", 0, 6), "GIF89a");
  assert.equal(gif.durationMs, 1000);
  assert.equal(gif.frames, 10);
  assert.equal(split.rgb(0, 64, 110), "100");
  assert.equal(split.rgb(3, 64, 110), "010");
  for (const frame of [4, 9]) assert.equal(split.rgb(frame, 64, 110), "101");
  assert.notDeepEqual(split.hud(2, 130), split.hud(3, 130));
  assert.notDeepEqual(split.hud(3, 130), split.hud(4, 130));
  assert.deepEqual(split.hud(4, 130), split.hud(9, 130));
  assert.notDeepEqual(split.hud(4, 364), split.hud(9, 364));
});

test("both takes and the contact sheet mask secrets before scaling, even on repeated frames", () => {
  for (const x of [123, 357]) {
    for (let frame = 0; frame < 10; frame++) {
      assert.notEqual(split.rgb(frame, x, 112), "111");
      assert.equal(split.rgb(frame, x + 55, 112) === "111", frame === 0);
    }
  }
  const sheet = new Image();
  sheet.src = readFileSync(gif.contactSheet);
  assert.equal(sheet.width, 4 * 480 + 60);
  const ctx = createCanvas(sheet.width, sheet.height).getContext("2d");
  ctx.drawImage(sheet, 0, 0);
  for (const x of [123, 357])
    assert.ok(Math.min(...ctx.getImageData(x + 12, 124, 1, 1).data) < 100);
  assert.deepEqual(
    [takeA, takeB].map((dir) => readFileSync(join(dir, "manifest.json"), "utf8")),
    originals,
  );
});

test("step sync pads 300 ms so both colours switch on frame five", () => {
  assert.equal(readFileSync(mp4.outFile).toString("ascii", 4, 8), "ftyp");
  assert.equal(mp4.durationMs, 1000);
  for (let i = 0; i < 10; i++) {
    assert.equal(aligned.rgb(i, 64, 110), i < 5 ? "100" : i < 7 ? "010" : "101");
    assert.equal(aligned.rgb(i, 300, 110), i < 5 ? "001" : "110");
  }
});

test("wipe reveals the second take across the frame with both masked", () => {
  assert.equal(wipe.rgb(0, 260, 70), "100");
  assert.equal(wipe.rgb(0, 160, 90), "100");
  assert.equal(wipe.rgb(4, 65, 70), "101");
  assert.equal(wipe.rgb(4, 260, 70), "001");
  assert.equal(wipe.rgb(9, 65, 70), "110");
  assert.equal(wipe.rgb(9, 160, 90), "110");
});

test("stretch slows the top take so both reach their midpoint together", () => {
  for (let i = 0; i < 10; i++) {
    assert.equal(stack.rgb(i, 70, 120), i < 5 ? "100" : "010");
    assert.equal(stack.rgb(i, 70, 360), i < 5 ? "001" : "110");
  }
});

test("an absent step reports the recording and name before writing anything", async () => {
  await assert.rejects(
    compareRecordings({ ...common, sync: "step:missing", outFile: path("missing.mp4") }),
    (e) => e instanceof RenderError && e.recording === takeA && e.message.includes('"missing"'),
  );
  assert.ok(
    !readdirSync(path("")).some((file) => file.includes("missing") || file.startsWith(".compare-")),
  );
});

test("failed frame reads keep the previous output and clean up the encoder's temporary files", async () => {
  const broken = join(root, "broken");
  take(broken, true);
  rmSync(join(broken, "frames", "lime.png"));
  const outFile = path("existing.mp4");
  writeFileSync(outFile, "previous");
  await assert.rejects(
    compareRecordings({ ...common, takeB: broken, outFile }),
    (e) => e instanceof RenderError && e.message.includes("lime.png"),
  );
  assert.equal(readFileSync(outFile, "utf8"), "previous");
  assert.ok(!readdirSync(path("")).some((file) => file.startsWith(".compare-")));
});

test("a step during a pause cannot serve as an on-camera anchor", async () => {
  const paused = join(root, "paused");
  mkdirSync(paused);
  const m = manifest([
    { type: "recording", state: "pause", t: 100 },
    { type: "step", name: "Checkout", t: 200 },
    { type: "recording", state: "resume", t: 300 },
  ]);
  writeFileSync(join(paused, "manifest.json"), JSON.stringify(m));
  await assert.rejects(
    compareRecordings({
      ...common,
      takeB: paused,
      sync: "step:Checkout",
      outFile: path("paused.mp4"),
    }),
    (e) => e instanceof RenderError && e.recording === paused && e.message.includes('"Checkout"'),
  );
});
