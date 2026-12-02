import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { Effect, Stream } from "effect";
import * as NodeWorkerPlatform from "@effect/platform-node/NodeWorker";
import { collapseRepeats, sameSourceFiles } from "../src/compositor/repeats.js";
import { nativeFrames, planRender, renderPool } from "../src/compositor/render.js";
import type { FrameInstruction } from "../src/compositor/draw.js";
import { resolveConfig } from "../src/config.js";
import { manifest } from "./helpers.js";

let dir: string;

const jpeg = (colour: string) => {
  const canvas = createCanvas(64, 36);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = colour;
  ctx.fillRect(0, 0, 64, 36);
  return canvas.toBuffer("image/jpeg");
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "screenplay-repeats-"));
  const frames = join(dir, "frames");
  mkdirSync(frames);
  const red = jpeg("#c02020"),
    blue = jpeg("#2040c0");
  writeFileSync(join(frames, "a.jpg"), red);
  writeFileSync(join(frames, "b.jpg"), red);
  writeFileSync(join(frames, "c.jpg"), red);
  writeFileSync(join(frames, "d.jpg"), blue);
  // Another red: the same size as the red frames, so they are read and compared.
  const other = jpeg("#c22020");
  if (other.length !== red.length || other.equals(red))
    throw new Error("the second red should differ from the first only in its bytes");
  writeFileSync(join(frames, "e.jpg"), other);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const still = (file: string, extra: Partial<FrameInstruction> = {}): FrameInstruction => ({
  file,
  cam: { px: 32, py: 18, scale: 1 },
  cursor: { x: 10, y: 10, pressed: false, visible: true },
  ripples: [],
  uiScale: 1,
  hud: null,
  ...extra,
});

describe("sameSourceFiles", () => {
  it("names neighbouring files with the same bytes as the first of them", () => {
    const same = sameSourceFiles(join(dir, "frames"), [
      "a.jpg",
      "b.jpg",
      "c.jpg",
      "d.jpg",
      "e.jpg",
    ]);
    expect(Object.fromEntries(same)).toEqual({ "b.jpg": "a.jpg", "c.jpg": "a.jpg" });
  });

  it("only compares neighbours", () => {
    // a and c are the same, but d comes between them.
    const same = sameSourceFiles(join(dir, "frames"), ["a.jpg", "d.jpg", "c.jpg"]);
    expect(same.size).toBe(0);
  });
});

describe("collapseRepeats", () => {
  it("draws a run of equal frames once, and counts it", () => {
    const { drawn, repeats } = collapseRepeats(
      [still("a.jpg"), still("b.jpg"), still("c.jpg"), still("d.jpg"), still("d.jpg")],
      join(dir, "frames"),
    );
    expect(drawn.map((f) => f.file)).toEqual(["a.jpg", "d.jpg"]);
    expect(repeats).toEqual([3, 2]);
  });

  it("draws every frame where anything on it changes", () => {
    const frames = [
      still("a.jpg"),
      still("a.jpg", { ripples: [{ x: 10, y: 10, p: 0.1 }] }),
      still("a.jpg", { ripples: [{ x: 10, y: 10, p: 0.2 }] }),
      still("a.jpg", { caption: { text: "Hi", alpha: 0.5 } }),
      still("a.jpg", { caption: { text: "Hi", alpha: 1 } }),
      still("a.jpg", { cam: { px: 32, py: 18, scale: 1.01 } }),
      still("a.jpg", {
        cam: { px: 32, py: 18, scale: 1.01 },
        blur: [
          { px: 32, py: 18, scale: 1, cursor: null },
          { px: 32, py: 18, scale: 1.02, cursor: null },
        ],
      }),
      still("e.jpg", {
        cam: { px: 32, py: 18, scale: 1.01 },
        blur: [
          { px: 32, py: 18, scale: 1, cursor: null },
          { px: 32, py: 18, scale: 1.02, cursor: null },
        ],
      }),
    ];
    const { drawn, repeats } = collapseRepeats(frames, join(dir, "frames"));
    expect(drawn.length).toBe(frames.length);
    expect(repeats.every((n) => n === 1)).toBe(true);
  });
});

describe("nativeFrames", () => {
  it("sends a repeated frame's pixels once for each frame it stands for, in order", async () => {
    const cfg = resolveConfig({
      output: { width: 64, height: 36, fps: 30 },
      frame: { padding: 0, background: "#000", shadow: false },
    });
    const { setup } = planRender(manifest([], { config: cfg }), cfg);
    const plan = [
      still("a.jpg"),
      still("b.jpg"),
      still("c.jpg"),
      still("d.jpg"),
      still("d.jpg"),
      still("e.jpg"),
    ];
    const frames = await Effect.runPromise(
      nativeFrames(
        plan,
        { setup, framesDir: join(dir, "frames"), background: { css: "#000" } },
        2,
      ).pipe(Stream.runCollect, Effect.provide(NodeWorkerPlatform.layerPlatform)),
    );
    expect(frames.length).toBe(6);
    const same = (i: number, j: number) => Buffer.from(frames[i]).equals(Buffer.from(frames[j]));
    expect([same(0, 1), same(1, 2), same(3, 4)]).toEqual([true, true, true]);
    expect([same(2, 3), same(4, 5)]).toEqual([false, false]);
    expect(frames[0].length).toBe(64 * 36 * 1.5);
  });

  it("fails with a RenderError naming a source frame that is not there", async () => {
    const cfg = resolveConfig({
      output: { width: 64, height: 36, fps: 30 },
      frame: { padding: 0, background: "#000", shadow: false },
    });
    const { setup } = planRender(manifest([], { config: cfg }), cfg);
    const error = await Effect.runPromise(
      nativeFrames(
        [still("a.jpg"), still("gone.jpg")],
        { setup, framesDir: join(dir, "frames"), background: { css: "#000" } },
        1,
      ).pipe(Stream.runDrain, Effect.flip, Effect.provide(NodeWorkerPlatform.layerPlatform)),
    );
    expect(error._tag).toBe("RenderError");
    expect(error.message).toContain("gone.jpg");
  });
});

describe("renderPool", () => {
  /** A look of `width` x `height` on black, drawn from the test's frames. */
  const look = (width: number, height: number) => {
    const cfg = resolveConfig({
      output: { width, height, fps: 30 },
      frame: { padding: 0, background: "#000", shadow: false },
    });
    return {
      setup: planRender(manifest([], { config: cfg }), cfg).setup,
      framesDir: join(dir, "frames"),
      background: { css: "#000" },
    };
  };

  it("draws the next look in its own size after a look that stopped early", async () => {
    // The first look stops after its first batch, while its second, blurred over many camera
    // positions, is still being drawn. The next look has a batch for each worker, so one of its
    // batches goes to the worker still drawing.
    const sharp = (i: number) => still(i % 2 ? "d.jpg" : "a.jpg");
    const blurred = (i: number) => ({
      ...sharp(i),
      blur: Array.from({ length: 64 }, (_, k) => ({
        px: 32,
        py: 18,
        scale: 1 + k / 64,
        cursor: null,
      })),
    });
    const stopped = [0, 1, 2, 3].map(sharp).concat([4, 5, 6, 7].map(blurred));
    const { first, next } = await Effect.runPromise(
      Effect.gen(function* () {
        const pool = yield* renderPool(2);
        const first = yield* Stream.runCollect(
          pool.frames(stopped, look(640, 360)).pipe(Stream.take(1)),
        );
        const next = yield* Stream.runCollect(
          pool.frames([0, 1, 2, 3, 4, 5, 6, 7].map(sharp), look(32, 18)),
        );
        return { first, next };
      }).pipe(Effect.scoped, Effect.provide(NodeWorkerPlatform.layerPlatform)),
    );
    expect(first.map((f) => f.length)).toEqual([640 * 360 * 1.5]);
    expect(next.map((f) => f.length)).toEqual(Array(8).fill(32 * 18 * 1.5));
  });
});
