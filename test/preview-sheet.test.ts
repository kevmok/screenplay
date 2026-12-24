import { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas, Image } from "@napi-rs/canvas";
import { Effect } from "effect";
import { afterAll, expect, it, vi } from "vitest";
import * as compositor from "../src/compositor/draw.js";
import { backgroundCachePath, writeAtomicFile } from "../src/compositor/cache.js";
import { frameAt } from "../src/compositor/frame.js";
import { renderPreviewSheet } from "../src/compositor/preview-sheet.js";
import { manifest } from "./helpers.js";

const root = mkdtempSync(join(tmpdir(), "screenplay-qa-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
function take(dir: string) {
  mkdirSync(join(dir, "frames"), { recursive: true });
  const m = manifest(
    [
      { type: "step", name: "mark", detail: "Checkout", t: 200 },
      { type: "caption", t: 1000, text: "Review", hold: 1000 },
    ],
    { config: { output: { fps: 20 }, frame: { padding: 10 } } },
  );
  const frame = createCanvas(320, 180),
    ctx = frame.getContext("2d");
  const frames = [0, 1, 2, 3].map((i) => {
    ctx.fillStyle = ["red", "blue", "green", "yellow"][i];
    ctx.fillRect(0, 0, 320, 180);
    const file = i + ".jpg";
    writeFileSync(join(dir, "frames", file), frame.toBuffer("image/jpeg"));
    return { t: i * 1000, file };
  });
  const json = JSON.stringify({ ...m, frames });
  writeFileSync(join(dir, "manifest.json"), json);
  return { json, config: m.config };
}

it("draws a labelled JPEG from selected instructions without subprocesses or saving a look", async () => {
  const recordingDir = join(root, "single");
  const { json } = take(recordingDir);
  const spawn = vi.spyOn(ChildProcess.prototype, "spawn");
  const draw = vi.spyOn(compositor, "drawFrame");
  try {
    const preview = await renderPreviewSheet({
      recordingDir,
      config: { edits: [{ cut: true, at: 2, until: 3 }] },
    });
    expect(draw).toHaveBeenCalledTimes(9);
    expect(spawn).not.toHaveBeenCalled();
    expect(preview.duration).toBe(3);
    expect(preview.frames).toHaveLength(9);
    expect(preview.frames.some((f) => f.label.includes("Review"))).toBe(true);
    const bytes = readFileSync(preview.path);
    expect(bytes.toString("hex", 0, 2)).toBe("ffd8");
    const img = new Image();
    img.src = bytes;
    expect([img.width, img.height]).toEqual([3 * 480 + 48, 3 * (270 + 28) + 48]);
    expect(readFileSync(join(recordingDir, "manifest.json"), "utf8")).toBe(json);
  } finally {
    draw.mockRestore();
    spawn.mockRestore();
  }
});

it("honours the requested timestamp order, grid and dimensions, and bounds automatic picks", async () => {
  const recordingDir = join(root, "specific");
  take(recordingDir);
  const timestamps = [3.5, 0, 1.25, 4];
  const preview = await renderPreviewSheet({
    recordingDir,
    timestamps,
    outFile: join(root, "out", "custom.jpg"),
    grid: true,
    width: 240,
    columns: 2,
  });
  expect(preview.frames.map((f) => f.t)).toEqual(timestamps);
  expect(preview.frames[2].label).toContain("Review");
  const img = new Image();
  img.src = readFileSync(preview.path);
  expect([img.width, img.height]).toEqual([516, 362]);
  expect((await renderPreviewSheet({ recordingDir, count: 50, width: 120 })).frames).toHaveLength(
    16,
  );
  await expect(renderPreviewSheet({ recordingDir, timestamps: [5] })).rejects.toThrow(
    /seconds between/,
  );
});

it("keeps chapter edits on their own clocks", async () => {
  const dir = join(root, "chapters");
  const { config } = take(join(dir, "one"));
  take(join(dir, "two"));
  const createdAt = "2026-01-01T00:00:00.000Z";
  writeFileSync(
    join(dir, "take.json"),
    JSON.stringify({
      version: 1,
      createdAt,
      updatedAt: createdAt,
      config,
      chapters: ["one", "two"].map((name) => ({
        name,
        dir: name,
        status: "recorded",
        setup: false,
      })),
    }),
  );
  const preview = await renderPreviewSheet({
    recordingDir: dir,
    timestamps: [1.5, 5.5],
    config: { edits: [{ chapter: "two", speed: 2, at: 0, until: 4 }] },
  });
  await expect(
    renderPreviewSheet({
      recordingDir: dir,
      config: { chapters: { transition: "fade", duration: 1e306 } },
    }),
  ).rejects.toThrow(/600000 frames/);
  expect(preview.duration).toBe(6);
  expect(preview.frames[0].label).toContain("Review");
  expect(preview.frames[1].label).not.toContain("Review");
});

it("inspects a frame in the extended part of a saved freeze", async () => {
  const recordingDir = join(root, "freeze");
  const { json } = take(recordingDir);
  writeFileSync(
    join(recordingDir, "manifest.json"),
    JSON.stringify({
      ...JSON.parse(json),
      renderConfig: { edits: [{ freeze: true, at: 1.5, hold: 4 }] },
    }),
  );
  const frame = await Effect.runPromise(frameAt({ recordingDir, at: 5 }));
  const img = new Image();
  img.src = readFileSync(frame.image);
  const ctx = createCanvas(1, 1).getContext("2d");
  ctx.drawImage(img, -25, -25);
  expect(ctx.getImageData(0, 0, 1, 1).data[2]).toBeGreaterThan(240);
});

it("reuses the compositor's Chromium raster for a complex CSS preview", async () => {
  const recordingDir = join(root, "complex-css");
  take(recordingDir);
  const css = "conic-gradient(red, blue)";
  const cached = backgroundCachePath(recordingDir, css, 480, 270);
  const bg = createCanvas(480, 270);
  const ctx = bg.getContext("2d");
  ctx.fillStyle = "#00ff00";
  ctx.fillRect(0, 0, 480, 270);
  writeAtomicFile(cached, bg.toBuffer("image/png"));
  const preview = await renderPreviewSheet({
    recordingDir,
    count: 1,
    config: { frame: { background: css, padding: 180, shadow: false } },
  });
  const img = new Image();
  img.src = readFileSync(preview.path);
  const pixel = createCanvas(1, 1).getContext("2d");
  pixel.drawImage(img, -30, -30);
  expect(pixel.getImageData(0, 0, 1, 1).data[1]).toBeGreaterThan(220);
});
