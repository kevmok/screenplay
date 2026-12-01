import { afterAll, beforeAll, vi } from "vitest";
import { assert, describe, it } from "@effect/vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Worker as NodeWorker } from "node:worker_threads";
import { createCanvas } from "@napi-rs/canvas";
import * as NodeWorkerPlatform from "@effect/platform-node/NodeWorker";
import { Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect";
import { render, RenderLayer } from "../src/compositor/render.js";
import { Ffmpeg, resolveFfmpeg } from "../src/ffmpeg.js";
import { manifest } from "./helpers.js";

// Every render worker the render starts, to check that none outlives it.
const workers = vi.hoisted(() => [] as { exited: boolean }[]);
vi.mock("node:worker_threads", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:worker_threads")>();
  class Worker extends real.Worker {
    constructor(...args: ConstructorParameters<typeof real.Worker>) {
      super(...args);
      const seen = { exited: false };
      workers.push(seen);
      (this as NodeWorker).on("exit", () => (seen.exited = true));
    }
  }
  return { ...real, Worker, default: { ...real, Worker } };
});

/** ffmpeg processes this test process started and that are still running. */
const ffmpegChildren = () => {
  try {
    return execFileSync("pgrep", ["-P", String(process.pid), "-l"], { encoding: "utf8" })
      .split("\n")
      .filter((l) => /ffmpeg/.test(l));
  } catch (e) {
    // pgrep exits 1 when it matches nothing.
    if ((e as { status?: number }).status === 1) return [];
    throw e;
  }
};

let root: string;

/** A recording on disk: `seconds` of small source frames and its manifest. */
function recording(name: string, seconds: number, edit?: (m: Record<string, unknown>) => void) {
  const dir = join(root, name);
  mkdirSync(join(dir, "frames"), { recursive: true });
  const m = manifest([{ type: "mouse", t: 0, x: 200, y: 200 }, { type: "mouse", t: seconds * 1000, x: 1600, y: 900 }], {
    duration: seconds * 1000,
    config: { output: { width: 320, height: 180, fps: 30, workers: 2 }, frame: { background: "#203040" } },
  });
  const canvas = createCanvas(192, 108);
  const ctx = canvas.getContext("2d");
  const jpeg = (i: number) => {
    ctx.fillStyle = `hsl(${(i * 7) % 360}, 60%, 60%)`;
    ctx.fillRect(0, 0, 192, 108);
    return canvas.toBuffer("image/jpeg");
  };
  // The frames all look alike, so a few files stand in for all of them.
  const files = Array.from({ length: 8 }, (_, i) => jpeg(i));
  m.frames.forEach((f, i) => writeFileSync(join(dir, "frames", f.file), files[i % files.length]));
  const json = JSON.parse(JSON.stringify(m));
  edit?.(json);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(json));
  return dir;
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "screenplay-render-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("render", () => {
  it.live("renders a recording to a video and a keyframe sheet", () =>
    Effect.gen(function* () {
      const dir = recording("small", 2);
      const res = yield* render({ recordingDir: dir, log: () => {} });
      assert.strictEqual(res.frames, 60);
      assert.ok(existsSync(res.outFile));
      assert.ok(res.contactSheet && existsSync(res.contactSheet));
      assert.isFalse(existsSync(join(dir, ".segments")));
    }).pipe(Effect.provide(RenderLayer)));

  it.live("interrupting a render stops ffmpeg and every worker", () =>
    Effect.gen(function* () {
      const dir = recording("long", 60);
      workers.length = 0;
      const drawing = yield* Deferred.make<void>();
      let running: string[] = [];
      const fiber = yield* render({
        recordingDir: dir,
        log: () => {},
        onProgress: () => {
          if (!running.length) running = ffmpegChildren();
          Deferred.doneUnsafe(drawing, Exit.void);
        },
      }).pipe(Effect.forkChild);
      yield* Deferred.await(drawing);
      assert.strictEqual(running.length, 1, "ffmpeg runs while the frames are drawn");
      assert.strictEqual(workers.length, 2);
      yield* Fiber.interrupt(fiber);
      assert.deepStrictEqual(ffmpegChildren(), []);
      assert.deepStrictEqual(workers.map((w) => w.exited), [true, true]);
      // As a failed render leaves it: the video so far, and the scratch folder.
      assert.ok(existsSync(join(dir, "output.mp4")));
      assert.ok(existsSync(join(dir, ".segments")));
    }).pipe(Effect.provide(RenderLayer)));

  for (const format of ["mp4", "webm"] as const) {
    it.live(`output.lossless encodes the ${format} without changing a pixel`, () => {
      // The frames the compositor pipes into the encoder, to check the video against.
      const piped: Uint8Array[] = [];
      const tapped = Layer.effect(
        Ffmpeg,
        Effect.gen(function* () {
          const real = yield* Ffmpeg;
          return Ffmpeg.of({
            run: (args, input) => real.run(args, input?.pipe(Stream.tap((chunk) => Effect.sync(() => void piped.push(chunk))))),
          });
        }),
      ).pipe(Layer.provide(Ffmpeg.layer));
      return Effect.gen(function* () {
        const dir = recording(`lossless-${format}`, 1);
        const res = yield* render({ recordingDir: dir, config: { output: { lossless: true, format } }, contactSheet: false, log: () => {} });
        const decoded = execFileSync(resolveFfmpeg(), ["-v", "error", "-i", res.outFile, "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"], { maxBuffer: 1 << 28 });
        assert.strictEqual(decoded.length, 30 * 320 * 180 * 1.5);
        assert.ok(decoded.equals(Buffer.concat(piped)), "the decoded video is the frames the compositor drew");
      }).pipe(Effect.provide(Layer.mergeAll(tapped, NodeWorkerPlatform.layerPlatform)));
    });
  }

  it.live("a manifest that does not decode fails with a RenderError naming the key", () =>
    Effect.gen(function* () {
      const dir = recording("bad", 1, (m) => {
        (m.frames as { t: unknown }[])[2].t = "soon";
      });
      const error = yield* Effect.flip(render({ recordingDir: dir, log: () => {} }));
      assert.strictEqual(error._tag, "RenderError");
      assert.include(error.message, "manifest.json is not valid: frames[2].t");
      assert.isFalse(existsSync(join(dir, ".segments")));
    }).pipe(Effect.provide(RenderLayer)));
});

describe("ffmpeg", () => {
  it.live("an ffmpeg that fails says why, with its stderr", () =>
    Effect.gen(function* () {
      const ffmpeg = yield* Ffmpeg;
      const error = yield* Effect.flip(ffmpeg.run(["-f", "lavfi", "-i", "nullsrc=s=16x16:d=1", "-c:v", "no-such-encoder", join(root, "x.mp4")]));
      assert.strictEqual(error._tag, "FfmpegError");
      assert.notStrictEqual(error.exitCode, 0);
      assert.include(error.stderr, "no-such-encoder");
      assert.include(error.message, `ffmpeg exited with ${error.exitCode}`);
    }).pipe(Effect.provide(Ffmpeg.layer)));

  it.live("an ffmpeg that quits while frames are still coming says why, not that the pipe broke", () =>
    Effect.gen(function* () {
      const ffmpeg = yield* Ffmpeg;
      const frames = Stream.forever(Stream.succeed(new Uint8Array(16 * 16 * 1.5)));
      const error = yield* Effect.flip(
        ffmpeg.run(["-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", "16x16", "-i", "-", "-c:v", "no-such-encoder", join(root, "y.mp4")], frames),
      );
      assert.strictEqual(error._tag, "FfmpegError");
      assert.include(error.stderr, "no-such-encoder");
    }).pipe(Effect.provide(Ffmpeg.layer)));
});
