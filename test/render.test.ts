import { afterAll } from "vitest";
import { assert, beforeAll, describe, it } from "@effect/vitest";
import { execFileSync } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Worker } from "node:worker_threads";
import { createCanvas } from "@napi-rs/canvas";
import * as NodeWorkerPlatform from "@effect/platform-node/NodeWorker";
import { Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect";
import {
  render,
  logoDimensions,
  RenderLayer,
  type RenderedOutput,
  type RenderResult,
} from "../src/compositor/render.js";
import { frameAt } from "../src/compositor/frame.js";
import { FfmpegError } from "../src/errors.js";
import { Ffmpeg, resolveFfmpeg } from "../src/ffmpeg.js";
import { manifest } from "./helpers.js";

// Every render worker the render starts, to check that none outlives it. Node announces each
// worker thread on this channel as it is created.
const workers: { exited: boolean }[] = [];
subscribe("worker_threads", (message) => {
  const seen = { exited: false };
  workers.push(seen);
  (message as { worker: Worker }).worker.on("exit", () => (seen.exited = true));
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
  const m = manifest(
    [
      { type: "mouse", t: 0, x: 200, y: 200 },
      { type: "mouse", t: seconds * 1000, x: 1600, y: 900 },
    ],
    {
      duration: seconds * 1000,
      config: {
        output: { width: 320, height: 180, fps: 30, workers: 2 },
        frame: { background: "#203040" },
      },
    },
  );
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
  it("reads PNG and JPEG logo headers and rejects incomplete segments", () => {
    const canvas = createCanvas(321, 123);
    for (const bytes of [canvas.toBuffer("image/jpeg"), canvas.toBuffer("image/png")]) {
      assert.deepEqual(logoDimensions(bytes), { width: 321, height: 123 });
      assert.isUndefined(logoDimensions(bytes.subarray(0, 16)));
    }
    assert.isUndefined(logoDimensions(Buffer.from([255, 216, 255, 224, 0, 0])));
  });

  it.live("renders a recording to a video and a keyframe sheet", () =>
    Effect.gen(function* () {
      const dir = recording("small", 2);
      const ffmpeg = yield* Ffmpeg;
      const calls: string[][] = [];
      const res = yield* render({ recordingDir: dir, log: () => {} }).pipe(
        Effect.provideService(Ffmpeg, {
          run(args, input, onStderr) {
            calls.push([...args]);
            return ffmpeg.run(args, input, onStderr);
          },
        }),
      );
      assert.isFalse(
        calls.some((args) => args.includes("-i") && args[args.indexOf("-i") + 1] === res.outFile),
      );
      assert.strictEqual(res.frames, 60);
      assert.ok(existsSync(res.outFile));
      assert.ok(res.contactSheet && existsSync(res.contactSheet));
      assert.isFalse(existsSync(join(dir, ".segments")));
    }).pipe(Effect.provide(RenderLayer)),
  );

  it.live("a failed encoder leaves the previous output intact and removes the staged file", () =>
    Effect.gen(function* () {
      const dir = recording("atomic-output", 1);
      const outFile = join(dir, "demo.mp4");
      writeFileSync(outFile, "previous");
      const failure = yield* render({ recordingDir: dir, outFile, contactSheet: false }).pipe(
        Effect.provideService(Ffmpeg, {
          run(args) {
            const staged = args.at(-1)!;
            writeFileSync(staged, "partial");
            return Effect.fail(new FfmpegError({ message: "interrupted encode" }));
          },
        }),
        Effect.flip,
      );
      assert.equal(failure.message, "interrupted encode");
      assert.equal(readFileSync(outFile, "utf8"), "previous");
      assert.isFalse(readdirSync(dir).some((f) => f.startsWith(".out-")));
    }).pipe(Effect.provide(RenderLayer)),
  );

  describe("interrupting a render", () => {
    /** What was running while the frames were drawn, what was left once the render was interrupted, and what it left on disk. */
    let interrupted: {
      dir: string;
      running: string[];
      started: number;
      left: string[];
      exited: boolean[];
    };
    beforeAll(
      () =>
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
          const started = workers.length;
          yield* Fiber.interrupt(fiber);
          interrupted = {
            dir,
            running,
            started,
            left: ffmpegChildren(),
            exited: workers.map((w) => w.exited),
          };
        }).pipe(Effect.provide(RenderLayer)),
      30_000,
    );

    it("stops ffmpeg and every worker", () => {
      assert.strictEqual(interrupted.running.length, 1, "ffmpeg runs while the frames are drawn");
      assert.strictEqual(interrupted.started, 2);
      assert.deepStrictEqual(interrupted.left, []);
      assert.deepStrictEqual(interrupted.exited, [true, true]);
      // As a failed render leaves it: the video (or active segment) so far, and the scratch folder.
      assert.ok(existsSync(join(interrupted.dir, ".segments")));
      const hasInProgressMp4 =
        existsSync(join(interrupted.dir, "output.mp4")) ||
        readdirSync(join(interrupted.dir, ".segments"), { recursive: true }).some((f) =>
          String(f).endsWith(".mp4"),
        );
      assert.ok(hasInProgressMp4);
    });
  });

  describe("output.lossless", () => {
    /** Per format, the frames the compositor piped into the encoder and the video decoded back to raw frames. */
    const encoded = new Map<"mp4" | "webm", { piped: Buffer; decoded: Buffer }>();
    for (const format of ["mp4", "webm"] as const) {
      beforeAll(() => {
        // The frames the compositor pipes into the encoder, to check the video against.
        const piped: Uint8Array[] = [];
        const tapped = Layer.effect(
          Ffmpeg,
          Effect.gen(function* () {
            const real = yield* Ffmpeg;
            return Ffmpeg.of({
              run: (args, input) =>
                real.run(
                  args,
                  input?.pipe(Stream.tap((chunk) => Effect.sync(() => void piped.push(chunk)))),
                ),
            });
          }),
        ).pipe(Layer.provide(Ffmpeg.layer));
        return Effect.gen(function* () {
          const dir = recording(`lossless-${format}`, 1);
          const res = yield* render({
            recordingDir: dir,
            config: { output: { lossless: true, format } },
            contactSheet: false,
            log: () => {},
          });
          const decoded = execFileSync(
            resolveFfmpeg(),
            ["-v", "error", "-i", res.outFile, "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"],
            { maxBuffer: 1 << 28 },
          );
          encoded.set(format, { piped: Buffer.concat(piped), decoded });
        }).pipe(Effect.provide(Layer.mergeAll(tapped, NodeWorkerPlatform.layerPlatform)));
      }, 30_000);

      it(`encodes the ${format} without changing a pixel`, () => {
        const { piped, decoded } = encoded.get(format)!;
        assert.strictEqual(decoded.length, 30 * 320 * 180 * 1.5);
        assert.ok(decoded.equals(piped), "the decoded video is the frames the compositor drew");
      });
    }
  });

  describe("a GIF", () => {
    /** Every frame of a GIF as RGB. */
    const decodeGif = (file: string) =>
      execFileSync(
        resolveFfmpeg(),
        ["-v", "error", "-i", file, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        { maxBuffer: 1 << 26 },
      );
    /** What ffmpeg says it read from a file. */
    const probe = (file: string) => {
      try {
        execFileSync(resolveFfmpeg(), ["-hide_banner", "-i", file], {
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (e) {
        // ffmpeg with no output file exits 1 after printing what it read.
        return String((e as { stderr: Buffer }).stderr);
      }
      return "";
    };

    /** A GIF rendered with `-o demo.gif`, and what ffmpeg reads back from it. */
    let gif: { dir: string; out: string; res: RenderResult; info: string; rgb: Buffer };
    beforeAll(
      () =>
        Effect.gen(function* () {
          const dir = recording("gif", 2);
          const out = join(dir, "demo.gif");
          const res = yield* render({
            recordingDir: dir,
            outFile: out,
            config: { output: { gif: { size: 160 } }, frame: { background: "#2563eb" } },
            log: () => {},
          });
          gif = { dir, out, res, info: probe(out), rgb: decodeGif(out) };
        }).pipe(Effect.provide(RenderLayer)),
      30_000,
    );

    it("-o demo.gif draws it at gif.fps, scales it to gif.size and keeps the colours", () => {
      const { dir, out, res, info, rgb } = gif;
      assert.strictEqual(res.outFile, out);
      assert.strictEqual(res.frames, 40, "2 s at the default 20 fps, not the video's 30");
      assert.include(info, "gif, bgra, 160x90");
      assert.strictEqual(rgb.length, 40 * 160 * 90 * 3);
      // The corner is the background. A saturated blue, since BT.601 shifts it far more than a grey.
      const [r, g, b] = rgb.subarray(0, 3);
      assert.ok(
        Math.abs(r - 0x25) <= 4 && Math.abs(g - 0x63) <= 4 && Math.abs(b - 0xeb) <= 4,
        `corner is ${r},${g},${b}`,
      );
      assert.ok(res.contactSheet && existsSync(res.contactSheet));
      assert.isFalse(existsSync(join(dir, ".segments")));
      // The format came from the file name, so it is not part of the saved look.
      const saved = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).renderConfig;
      assert.deepStrictEqual(saved, {
        output: { gif: { size: 160 } },
        frame: { background: "#2563eb" },
      });
    });

    it.live("loops unless gif.loop is false", () =>
      Effect.gen(function* () {
        const dir = recording("gif-loop", 1);
        const looped = yield* render({
          recordingDir: dir,
          outFile: join(dir, "a.gif"),
          contactSheet: false,
          log: () => {},
        });
        const once = yield* render({
          recordingDir: dir,
          outFile: join(dir, "b.gif"),
          config: { output: { gif: { loop: false } } },
          contactSheet: false,
          log: () => {},
        });
        // The NETSCAPE2.0 block is what makes a GIF repeat.
        assert.include(readFileSync(looped.outFile).toString("latin1"), "NETSCAPE2.0");
        assert.notInclude(readFileSync(once.outFile).toString("latin1"), "NETSCAPE2.0");
      }).pipe(Effect.provide(RenderLayer)),
    );

    it.live("output.format gif leaves the sound out instead of failing on it", () =>
      Effect.gen(function* () {
        const dir = recording("gif-music", 1);
        const lines: string[] = [];
        const res = yield* render({
          recordingDir: dir,
          config: { output: { format: "gif" }, audio: { music: "missing.mp3" } },
          contactSheet: false,
          log: (m) => void lines.push(m),
        });
        assert.strictEqual(res.outFile, join(dir, "output.gif"));
        assert.ok(lines.some((l) => l.includes("A GIF has no sound")));
      }).pipe(Effect.provide(RenderLayer)),
    );
  });

  it.live("-o demo.webm writes VP9, though the config says mp4", () =>
    Effect.gen(function* () {
      const dir = recording("webm-by-name", 1);
      const res = yield* render({
        recordingDir: dir,
        outFile: join(dir, "demo.webm"),
        contactSheet: false,
        log: () => {},
      });
      // A WebM names its video codec in its track header.
      assert.include(readFileSync(res.outFile).toString("latin1"), "V_VP9");
    }).pipe(Effect.provide(RenderLayer)),
  );

  it.live("a manifest that does not decode fails with a RenderError naming the key", () =>
    Effect.gen(function* () {
      const dir = recording("bad", 1, (m) => {
        (m.frames as { t: unknown }[])[2].t = "soon";
      });
      const error = yield* Effect.flip(render({ recordingDir: dir, log: () => {} }));
      assert.strictEqual(error._tag, "RenderError");
      assert.include(error.message, "manifest.json is not valid: frames[2].t");
      assert.isFalse(existsSync(join(dir, ".segments")));
    }).pipe(Effect.provide(RenderLayer)),
  );
});

/** No padding, so the page fills the small test output: the default 96 px leaves it a speck. */
const fillWindow = (m: Record<string, unknown>) =>
  void ((m.config as { frame: { padding: number } }).frame.padding = 0);

/**
 * Overwrite a recording's frames with noise, which no encoder can squeeze, so a size limit has to
 * cut in. Grey noise: a GIF's palette is then picked from a few thousand colours. Colour noise has
 * millions, which ffmpeg's palettegen and paletteuse took seconds over on every GIF.
 */
function noisy(dir: string) {
  const canvas = createCanvas(192, 108);
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(192, 108);
  const files = readdirSync(join(dir, "frames"));
  for (const file of files) {
    for (let i = 0; i < img.data.length; i += 4) {
      img.data.fill(Math.floor(Math.random() * 256), i, i + 3);
      img.data[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    writeFileSync(join(dir, "frames", file), canvas.toBuffer("image/jpeg"));
  }
}

describe("several outputs", () => {
  it.live("draws outputs that look the same once, and the others on their own", () =>
    Effect.gen(function* () {
      const dir = recording("many", 1);
      const outputs = [
        { file: join(dir, "a.mp4") },
        { file: join(dir, "a.webm") },
        { file: join(dir, "a.gif") },
      ];
      const res = yield* render({ recordingDir: dir, outputs, contactSheet: false, log: () => {} });
      // The MP4 and WebM share 30 frames at 30 fps; the GIF draws its own 20.
      assert.strictEqual(res.frames, 50);
      assert.deepStrictEqual(
        res.outputs.map((o) => [basename(o.file), o.format, o.fps]),
        [
          ["a.mp4", "mp4", 30],
          ["a.webm", "webm", 30],
          ["a.gif", "gif", 20],
        ],
      );
      for (const o of res.outputs) assert.ok(existsSync(o.file) && o.bytes > 0);
      assert.strictEqual(res.outFile, outputs[0].file);
    }).pipe(Effect.provide(RenderLayer)),
  );

  it.live("outputs drawn alike share a keyframe sheet, and a sheet never lands on another's", () =>
    Effect.gen(function* () {
      const dir = recording("sheets", 1);
      const res = yield* render({
        recordingDir: dir,
        outputs: [
          { file: join(dir, "a.mp4") },
          { file: join(dir, "a.webm") },
          { file: join(dir, "a.gif") },
          { file: join(dir, "b.gif") },
        ],
        log: () => {},
      });
      assert.deepStrictEqual(
        res.outputs.map((o) => basename(o.contactSheet ?? "none")),
        [
          "a-mp4-keyframes.jpg",
          "a-mp4-keyframes.jpg",
          "a-gif-keyframes.jpg",
          "a-gif-keyframes.jpg",
        ],
      );
      for (const o of res.outputs) assert.ok(existsSync(o.contactSheet!));
    }).pipe(Effect.provide(RenderLayer)),
  );

  it.live(
    "a preset shapes only its own file, is named after itself, and is not saved as the look",
    () =>
      Effect.gen(function* () {
        // A preset's 1080 px frames are slow to draw and encode, so the take is short and the preset the smallest.
        const dir = recording("preset", 0.3);
        const res = yield* render({
          recordingDir: dir,
          outputs: [{}, { preset: "square" }, { preset: "readme" }],
          config: { frame: { padding: 10 } },
          contactSheet: false,
          log: () => {},
        });
        assert.deepStrictEqual(
          res.outputs.map((o) => [basename(o.file), `${o.width}x${o.height}`]),
          [
            ["output.mp4", "320x180"],
            ["square.mp4", "1080x1080"],
            ["readme.gif", "320x180"],
          ],
        );
        const saved = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).renderConfig;
        assert.deepStrictEqual(saved, { frame: { padding: 10 } });
      }).pipe(Effect.provide(RenderLayer)),
  );

  it.live("writes the config's outputs when it is not told which", () =>
    Effect.gen(function* () {
      const dir = recording("config-outputs", 0.3);
      const file = join(dir, "manifest.json");
      const m = JSON.parse(readFileSync(file, "utf8"));
      m.config.outputs = [{ preset: "square" }, { file: join(dir, "docs.gif") }];
      writeFileSync(file, JSON.stringify(m));
      const res = yield* render({ recordingDir: dir, contactSheet: false, log: () => {} });
      assert.deepStrictEqual(
        res.outputs.map((o) => basename(o.file)),
        ["square.mp4", "docs.gif"],
      );
    }).pipe(Effect.provide(RenderLayer)),
  );

  it.live("refuses two outputs to one file, and a size limit on a lossless video", () =>
    Effect.gen(function* () {
      const dir = recording("refused", 1);
      const twice = yield* Effect.flip(
        render({
          recordingDir: dir,
          outputs: [{ file: join(dir, "x.mp4") }, { file: join(dir, "x.mp4"), preset: "github" }],
          log: () => {},
        }),
      );
      assert.include(twice.message, "Two outputs write");
      const lossless = yield* Effect.flip(
        render({
          recordingDir: dir,
          config: { output: { lossless: true, maxBytes: "1MB" } },
          log: () => {},
        }),
      );
      assert.include(lossless.message, "lossless");
    }).pipe(Effect.provide(RenderLayer)),
  );
});

describe("a draft", () => {
  /** A draft of a take that already has its video, and what it left behind. */
  let draft: {
    dir: string;
    res: RenderResult;
    lines: string[];
    video: { before: Buffer; after: Buffer };
    manifest: { before: string; after: string };
    decoded: string;
  };
  beforeAll(
    () =>
      Effect.gen(function* () {
        const dir = recording("draft", 2);
        const full = yield* render({ recordingDir: dir, contactSheet: false, log: () => {} });
        const video = readFileSync(full.outFile);
        const manifest = readFileSync(join(dir, "manifest.json"), "utf8");
        const lines: string[] = [];
        const res = yield* render({
          recordingDir: dir,
          draft: true,
          config: { output: { fps: 60 }, frame: { padding: 10 } },
          log: (m) => void lines.push(m),
        });
        const decoded = execFileSync(
          resolveFfmpeg(),
          ["-v", "error", "-i", res.outFile, "-f", "framemd5", "-"],
          { encoding: "utf8" },
        );
        draft = {
          dir,
          res,
          lines,
          video: { before: video, after: readFileSync(full.outFile) },
          manifest: { before: manifest, after: readFileSync(join(dir, "manifest.json"), "utf8") },
          decoded,
        };
      }).pipe(Effect.provide(RenderLayer)),
    30_000,
  );

  it("is half the size at 30 fps, in draft.mp4, and leaves the take's video and look alone", () => {
    const { dir, res, lines, video, manifest, decoded } = draft;
    assert.strictEqual(res.outFile, join(dir, "draft.mp4"));
    assert.deepStrictEqual(
      res.outputs.map((o) => [o.format, `${o.width}x${o.height}`, o.fps]),
      [["mp4", "160x90", 30]],
    );
    // 2 s at 30 fps, though the look asks for 60.
    assert.include(decoded, "#dimensions 0: 160x90");
    assert.strictEqual(decoded.split("\n").filter((l) => l && !l.startsWith("#")).length, 60);
    assert.strictEqual(basename(res.contactSheet ?? ""), "draft-keyframes.jpg");
    assert.ok(video.after.equals(video.before), "the take's video is untouched");
    assert.strictEqual(manifest.after, manifest.before, "no look is saved");
    assert.ok(lines.some((l) => l.includes("A draft does not save the look")));
  });

  it.live("may be named, drafts one preset's look, and is one MP4", () =>
    Effect.gen(function* () {
      const dir = recording("draft-named", 1);
      const named = yield* render({
        recordingDir: dir,
        draft: true,
        outFile: join(dir, "look-a.mp4"),
        contactSheet: false,
        log: () => {},
      });
      assert.strictEqual(named.outFile, join(dir, "look-a.mp4"));
      const vertical = yield* render({
        recordingDir: dir,
        draft: true,
        outputs: [{ preset: "vertical" }],
        contactSheet: false,
        log: () => {},
      });
      assert.deepStrictEqual(
        vertical.outputs.map((o) => [basename(o.file), `${o.width}x${o.height}`, o.fps]),
        [["draft.mp4", "540x960", 30]],
      );
      const gif = yield* Effect.flip(
        render({ recordingDir: dir, draft: true, outFile: join(dir, "a.gif"), log: () => {} }),
      );
      assert.include(gif.message, "A draft is an MP4");
      const two = yield* Effect.flip(
        render({
          recordingDir: dir,
          draft: true,
          outputs: [{ preset: "readme" }, { preset: "vertical" }],
          log: () => {},
        }),
      );
      assert.include(two.message, "A draft is one file");
    }).pipe(Effect.provide(RenderLayer)),
  );
});

describe("output.maxBytes", () => {
  it.live("caps a video's bitrate so the file fits", () =>
    Effect.gen(function* () {
      const dir = recording("cap-mp4", 2, fillWindow);
      noisy(dir);
      const free = yield* render({
        recordingDir: dir,
        outFile: join(dir, "free.mp4"),
        contactSheet: false,
        log: () => {},
      });
      const limit = Math.floor(free.outputs[0].bytes / 3);
      const capped = yield* render({
        recordingDir: dir,
        outFile: join(dir, "capped.mp4"),
        config: { output: { maxBytes: limit } },
        contactSheet: false,
        log: () => {},
      });
      assert.isAtMost(capped.outputs[0].bytes, limit);
      assert.deepStrictEqual(capped.warnings, []);
    }).pipe(Effect.provide(RenderLayer)),
  );

  describe("a GIF over its limit", () => {
    /** A GIF with no limit, then the same take held to half its size, and what that render logged. */
    let ladder: { limit: number; out: RenderedOutput; lines: string[] };
    beforeAll(
      () =>
        Effect.gen(function* () {
          const dir = recording("cap-gif", 2, fillWindow);
          noisy(dir);
          const big = { width: 640, height: 360 };
          const free = yield* render({
            recordingDir: dir,
            outFile: join(dir, "free.gif"),
            config: { output: { ...big, maxBytes: false } },
            contactSheet: false,
            log: () => {},
          });
          const limit = Math.floor(free.outputs[0].bytes / 2);
          const lines: string[] = [];
          const fitted = yield* render({
            recordingDir: dir,
            outFile: join(dir, "fitted.gif"),
            config: { output: { ...big, maxBytes: limit } },
            contactSheet: false,
            log: (l) => void lines.push(l),
          });
          ladder = { limit, out: fitted.outputs[0], lines };
        }).pipe(Effect.provide(RenderLayer)),
      30_000,
    );

    it("is made again, slower and smaller, until it fits", () => {
      const { limit, out, lines } = ladder;
      assert.isAtMost(out.bytes, limit);
      assert.isBelow(out.fps, 20);
      assert.isBelow(out.width, 640);
      assert.ok(
        lines.some((l) => l.includes("over its")),
        "it says why it tried again",
      );
      // Every frame lasts a whole number of hundredths of a second, as a GIF stores it.
      assert.closeTo(Math.round(100 / out.fps) * out.fps, 100, 0.1);
    });
  });

  it.live("keeps the smallest GIF it can make, with a warning, when none fits", () =>
    Effect.gen(function* () {
      const dir = recording("cap-gif-tiny", 1, fillWindow);
      noisy(dir);
      const res = yield* render({
        recordingDir: dir,
        outFile: join(dir, "tiny.gif"),
        config: { output: { maxBytes: "2KB" } },
        contactSheet: false,
        log: () => {},
      });
      assert.ok(existsSync(res.outFile));
      assert.strictEqual(res.warnings.length, 1);
      assert.include(res.warnings[0], "over its 2 KB limit");
    }).pipe(Effect.provide(RenderLayer)),
  );
});

describe("edits", () => {
  /** A 2 s take with one `s.zoom()` from 0.5 s to 1.5 s. */
  const zoomed = (name: string) =>
    recording(name, 2, (m) => {
      const events = m.events as Record<string, unknown>[];
      events.splice(
        2,
        0,
        {
          type: "zoom",
          t: 500,
          target: { cx: 960, cy: 540, scale: 2 },
          duration: 300,
          easing: "smooth",
          source: "manual",
        },
        { type: "zoomOut", t: 1500, duration: 300, easing: "smooth", source: "manual" },
      );
    });
  const savedLook = (dir: string) =>
    JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).renderConfig;

  it.live("are kept with the look until edits: [] drops them, and the render lists the zooms", () =>
    Effect.gen(function* () {
      const dir = zoomed("edits-saved");
      const first = yield* render({
        recordingDir: dir,
        config: { edits: [{ zoom: 1, remove: true }] },
        contactSheet: false,
        log: () => {},
      });
      assert.deepStrictEqual(
        first.zooms.map((z) => [z.zoom, z.kind, z.at, z.until]),
        [[1, "manual", 0.5, 1.5]],
      );
      assert.deepStrictEqual(savedLook(dir), { edits: [{ zoom: 1, remove: true }] });
      yield* render({
        recordingDir: dir,
        config: { edits: [] },
        contactSheet: false,
        log: () => {},
      });
      assert.isUndefined(savedLook(dir));
    }).pipe(Effect.provide(RenderLayer)),
  );

  it.live("that can't be made fail before a frame is drawn, and leave the look as it was", () =>
    Effect.gen(function* () {
      const dir = zoomed("edits-bad");
      const error = yield* Effect.flip(
        render({
          recordingDir: dir,
          config: { edits: [{ zoom: 2, remove: true }] },
          log: () => {},
        }),
      );
      assert.strictEqual(error._tag, "RenderError");
      assert.include(error.message, "edits[0] names zoom 2, but the take has 1 zoom,");
      assert.isFalse(existsSync(join(dir, "output.mp4")));
      assert.isUndefined(savedLook(dir));
    }).pipe(Effect.provide(RenderLayer)),
  );

  it.live(
    "screenplay frame draws the page at its CSS size, with the camera's view at that moment",
    () =>
      Effect.gen(function* () {
        const dir = zoomed("camera-frame");
        const inZoom = yield* frameAt({ recordingDir: dir, at: 1 });
        const before = yield* frameAt({ recordingDir: dir, at: 0.1, out: join(dir, "early.png") });
        assert.strictEqual(inZoom.image, join(dir, "frame-1s.png"));
        // A PNG's width and height are the first two numbers of its header chunk.
        const png = readFileSync(inZoom.image);
        assert.deepStrictEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1920, 1080]);
        assert.deepStrictEqual(inZoom.camera, {
          zoom: 1,
          box: { x: 480, y: 270, width: 960, height: 540 },
          scale: 2,
        });
        assert.isNull(before.camera);
        assert.strictEqual(inZoom.zooms.length, 1);
      }).pipe(Effect.provide(RenderLayer)),
  );
});

describe("callouts", () => {
  /** A 1 s take with a callout on a named card, and the layout log that names it. */
  const called = (name: string) => {
    const dir = recording(name, 1, (m) => {
      (m.events as unknown[]).splice(
        1,
        0,
        {
          type: "callout",
          t: 100,
          id: "c1",
          target: 'role=region name="Balance"',
          text: "Your balance",
        },
        { type: "track", t: 100, id: "c1", rects: [{ x: 40, y: 116, width: 384, height: 120 }] },
      );
    });
    writeFileSync(
      join(dir, "layout.jsonl"),
      [
        { layout: 1, viewport: { width: 1920, height: 1080 } },
        { t: 0, why: "start", set: [["region", "Balance", 1, 40, 116, 384, 120]], gone: [] },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );
    return dir;
  };
  const savedLook = (dir: string) =>
    JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).renderConfig;

  it.live("callouts: false is kept with the look, and callouts: {} brings them back", () =>
    Effect.gen(function* () {
      const dir = called("callouts-off");
      const off = yield* render({
        recordingDir: dir,
        config: { callouts: false },
        contactSheet: false,
        log: () => {},
      });
      // Still listed, so an edit can name them.
      assert.deepStrictEqual(
        off.callouts.map((c) => c.text),
        ["Your balance"],
      );
      assert.deepStrictEqual(savedLook(dir), { callouts: false });
      yield* render({
        recordingDir: dir,
        config: { callouts: {} },
        contactSheet: false,
        log: () => {},
      });
      assert.deepStrictEqual(savedLook(dir), { callouts: {} });
    }).pipe(Effect.provide(RenderLayer)),
  );
});

describe("redaction", () => {
  /** A take of fine black and white stripes, with a box of it redacted for the whole take. */
  const striped = (name: string) => {
    const dir = recording(name, 1, (m) => {
      const events = m.events as unknown[];
      events.splice(
        1,
        0,
        { type: "redact", t: 0, id: "r1", target: ".pnl" },
        { type: "track", t: 0, id: "r1", rects: [{ x: 600, y: 300, width: 600, height: 300 }] },
      );
    });
    const canvas = createCanvas(192, 108);
    const ctx = canvas.getContext("2d");
    for (let x = 0; x < 192; x++) {
      ctx.fillStyle = x % 2 ? "#000" : "#fff";
      ctx.fillRect(x, 0, 1, 108);
    }
    const jpeg = canvas.toBuffer("image/png");
    for (const f of readdirSync(join(dir, "frames"))) writeFileSync(join(dir, "frames", f), jpeg);
    return dir;
  };
  /** The spread of the luma in a box of the middle frame of a 320x180 video. */
  const spread = (file: string, box: { x: number; y: number; w: number; h: number }) => {
    const yuv = execFileSync(
      resolveFfmpeg(),
      ["-v", "error", "-i", file, "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"],
      { maxBuffer: 1 << 28 },
    );
    const frame = 320 * 180 * 1.5;
    const y0 = 15 * frame;
    let lo = 255,
      hi = 0;
    for (let y = box.y; y < box.y + box.h; y++)
      for (let x = box.x; x < box.x + box.w; x++) {
        const v = yuv[y0 + y * 320 + x];
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
    return hi - lo;
  };
  const look = { frame: { padding: 0 }, output: { lossless: true } };
  /** The take rendered as it is and with redact: false: the luma's spread inside the redaction and beside it, and what was logged. */
  let rendered: {
    dir: string;
    on: { inside: number; beside: number };
    off: number;
    logs: string[];
  };
  // The page is 1920 CSS px over 320 output px: the redacted box is 100,50 100x50 in the video.
  const inside = { x: 110, y: 60, w: 80, h: 30 },
    beside = { x: 10, y: 60, w: 80, h: 30 };
  beforeAll(
    () =>
      Effect.gen(function* () {
        const dir = striped("redact");
        const on = yield* render({
          recordingDir: dir,
          config: look,
          contactSheet: false,
          log: () => {},
        });
        const logs: string[] = [];
        const off = yield* render({
          recordingDir: dir,
          outFile: join(dir, "check.mp4"),
          config: { ...look, redact: false },
          contactSheet: false,
          log: (m) => void logs.push(m),
        });
        rendered = {
          dir,
          on: { inside: spread(on.outFile, inside), beside: spread(on.outFile, beside) },
          off: spread(off.outFile, inside),
          logs,
        };
      }).pipe(Effect.provide(RenderLayer)),
    30_000,
  );

  it("hides what the take redacted, under the camera, and redact: false shows it without saving that", () => {
    assert.isBelow(rendered.on.inside, 40, "inside the redaction");
    assert.isAbove(rendered.on.beside, 120, "the stripes beside it");
    assert.isAbove(rendered.off, 120, "redact: false draws the page as captured");
    assert.ok(
      rendered.logs.some((l) =>
        /redact: false: this render shows what the take's redactions hide/.test(l),
      ),
      rendered.logs.join("\n"),
    );
    assert.notProperty(
      JSON.parse(readFileSync(join(rendered.dir, "manifest.json"), "utf8")).renderConfig ?? {},
      "redact",
    );
  });
});

describe("ffmpeg", () => {
  it.live("an ffmpeg that fails says why, with its stderr", () =>
    Effect.gen(function* () {
      const ffmpeg = yield* Ffmpeg;
      const error = yield* Effect.flip(
        ffmpeg.run([
          "-f",
          "lavfi",
          "-i",
          "nullsrc=s=16x16:d=1",
          "-c:v",
          "no-such-encoder",
          join(root, "x.mp4"),
        ]),
      );
      assert.strictEqual(error._tag, "FfmpegError");
      assert.notStrictEqual(error.exitCode, 0);
      assert.include(error.stderr, "no-such-encoder");
      assert.include(error.message, `ffmpeg exited with ${error.exitCode}`);
    }).pipe(Effect.provide(Ffmpeg.layer)),
  );

  it.live(
    "an ffmpeg that quits while frames are still coming says why, not that the pipe broke",
    () =>
      Effect.gen(function* () {
        const ffmpeg = yield* Ffmpeg;
        const frames = Stream.forever(Stream.succeed(new Uint8Array(16 * 16 * 1.5)));
        const error = yield* Effect.flip(
          ffmpeg.run(
            [
              "-f",
              "rawvideo",
              "-pix_fmt",
              "yuv420p",
              "-s",
              "16x16",
              "-i",
              "-",
              "-c:v",
              "no-such-encoder",
              join(root, "y.mp4"),
            ],
            frames,
          ),
        );
        assert.strictEqual(error._tag, "FfmpegError");
        assert.include(error.stderr, "no-such-encoder");
      }).pipe(Effect.provide(Ffmpeg.layer)),
  );
});

describe("subtitles, WebP and gifski", () => {
  const captioned = (name: string) =>
    recording(name, 2, (m) => {
      const events = m.events as unknown[];
      events.splice(
        1,
        0,
        { type: "caption", t: 300, text: "First", hold: 600 },
        { type: "caption", t: 1000, text: "Second", hold: 600 },
      );
    });
  /** The chunk names of a RIFF file, such as a WebP's VP8X, ANIM and ANMF. */
  const chunks = (file: string) => {
    const b = readFileSync(file);
    const names: string[] = [];
    for (
      let at = 12;
      at + 8 <= b.length;
      at += 8 + b.readUInt32LE(at + 4) + (b.readUInt32LE(at + 4) % 2)
    )
      names.push(b.toString("latin1", at, at + 4));
    return { riff: b.toString("latin1", 0, 4) + b.toString("latin1", 8, 12), names, buffer: b };
  };

  it.live("-o captions.vtt writes the captions without drawing a frame", () =>
    Effect.gen(function* () {
      const dir = captioned("vtt-only");
      const res = yield* render({
        recordingDir: dir,
        outFile: join(dir, "captions.vtt"),
        outputs: [{ file: join(dir, "captions.srt") }],
        log: () => {},
      });
      assert.strictEqual(res.frames, 0);
      assert.deepStrictEqual(res.outputs, []);
      assert.strictEqual(res.outFile, join(dir, "captions.vtt"));
      assert.deepStrictEqual(
        res.subtitles.map((s) => [basename(s.file), s.cues]),
        [
          ["captions.vtt", 2],
          ["captions.srt", 2],
        ],
      );
      const vtt = readFileSync(join(dir, "captions.vtt"), "utf8");
      // The second replaces the first at 1 s, on the 30 fps clock.
      assert.match(
        vtt,
        /^WEBVTT\n\n1\n00:00:00\.333 --> 00:00:01\.000\nFirst\n\n2\n00:00:01\.033 --> /,
      );
      assert.include(
        readFileSync(join(dir, "captions.srt"), "utf8"),
        "00:00:00,333 --> 00:00:01,000\nFirst",
      );
    }).pipe(Effect.provide(RenderLayer)),
  );

  it.live("subtitles alone for a take with no captions fail and say why", () =>
    Effect.gen(function* () {
      const dir = recording("vtt-none", 1);
      const error = yield* Effect.flip(
        render({ recordingDir: dir, outFile: join(dir, "captions.vtt"), log: () => {} }),
      );
      assert.strictEqual(error._tag, "RenderError");
      assert.include(error.message, "no captions");
      assert.isFalse(existsSync(join(dir, "captions.vtt")));
    }).pipe(Effect.provide(RenderLayer)),
  );

  it.live(
    "output.subtitles writes them next to the video, and a take with no captions warns instead",
    () =>
      Effect.gen(function* () {
        const dir = captioned("vtt-sidecar");
        const res = yield* render({
          recordingDir: dir,
          outFile: join(dir, "demo.mp4"),
          config: { output: { subtitles: ["vtt", "srt"] } },
          contactSheet: false,
          log: () => {},
        });
        assert.deepStrictEqual(
          res.subtitles.map((s) => basename(s.file)),
          ["demo.vtt", "demo.srt"],
        );
        assert.ok(existsSync(join(dir, "demo.vtt")) && existsSync(join(dir, "demo.srt")));
        const bare = recording("vtt-sidecar-none", 1);
        const none = yield* render({
          recordingDir: bare,
          outFile: join(bare, "demo.mp4"),
          config: { output: { subtitles: "vtt" } },
          contactSheet: false,
          log: () => {},
        });
        assert.deepStrictEqual(none.subtitles, []);
        assert.isFalse(existsSync(join(bare, "demo.vtt")));
        assert.include(none.warnings[0], "no captions");
      }).pipe(Effect.provide(RenderLayer)),
  );

  it.live(
    "-o demo.webp writes an animated WebP at webp.size and webp.fps, drawn with the GIF of the same look",
    () =>
      Effect.gen(function* () {
        const dir = recording("webp", 2);
        const res = yield* render({
          recordingDir: dir,
          outFile: join(dir, "demo.webp"),
          outputs: [{ file: join(dir, "demo.gif") }],
          config: { output: { gif: { size: 160 }, webp: { size: 160, loop: false } } },
          contactSheet: false,
          log: () => {},
        });
        assert.strictEqual(res.frames, 40, "one drawing at 20 fps for both files");
        const [webp, gif] = res.outputs;
        assert.deepStrictEqual(
          [webp.format, webp.width, webp.height, webp.fps],
          ["webp", 160, 90, 20],
        );
        assert.strictEqual(gif.format, "gif");
        const { riff, names, buffer } = chunks(webp.file);
        assert.strictEqual(riff, "RIFFWEBP");
        assert.deepStrictEqual(names.slice(0, 2), ["VP8X", "ANIM"]);
        // The canvas size is stored less one, in 24 bits; the loop count follows the ANIM background colour.
        assert.deepStrictEqual(
          [buffer.readUIntLE(24, 3) + 1, buffer.readUIntLE(27, 3) + 1],
          [160, 90],
        );
        assert.strictEqual(buffer.readUInt16LE(30 + 8 + 4), 1, "plays once");
        assert.ok(names.includes("ANMF"));
      }).pipe(Effect.provide(RenderLayer)),
  );

  it.live("gif.encoder gifski with no gifski fails before drawing, with the install command", () =>
    Effect.gen(function* () {
      const dir = recording("gifski-missing", 1);
      const before = process.env.GIFSKI_PATH;
      process.env.GIFSKI_PATH = join(root, "no-gifski");
      const error = yield* Effect.flip(
        render({
          recordingDir: dir,
          outFile: join(dir, "demo.gif"),
          config: { output: { gif: { encoder: "gifski" } } },
          log: () => {},
        }),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() =>
            before === undefined
              ? delete process.env.GIFSKI_PATH
              : (process.env.GIFSKI_PATH = before),
          ),
        ),
      );
      assert.strictEqual(error._tag, "RenderError");
      assert.include(error.message, "brew install gifski");
      assert.isFalse(existsSync(join(dir, ".segments")), "nothing was drawn");
    }).pipe(Effect.provide(RenderLayer)),
  );

  const hasGifski = (() => {
    try {
      execFileSync("gifski", ["--version"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();

  /** A small gifski GIF on a blue background, and a noisy take's GIF with no limit and then held to half that. */
  let gifski: { rgb: Buffer; limit: number; fitted: RenderedOutput } | undefined;
  beforeAll(
    () =>
      Effect.gen(function* () {
        if (!hasGifski) return;
        const plain = recording("gifski-colour", 1);
        const small = yield* render({
          recordingDir: plain,
          outFile: join(plain, "demo.gif"),
          config: {
            output: { gif: { size: 160, encoder: "gifski" } },
            frame: { background: "#2563eb" },
          },
          contactSheet: false,
          log: () => {},
        });
        const rgb = execFileSync(resolveFfmpeg(), [
          "-v",
          "error",
          "-i",
          small.outFile,
          "-frames:v",
          "1",
          "-f",
          "rawvideo",
          "-pix_fmt",
          "rgb24",
          "-",
        ]);
        const dir = recording("gifski", 2, fillWindow);
        noisy(dir);
        const big = { width: 640, height: 360, gif: { encoder: "gifski" as const } };
        const free = yield* render({
          recordingDir: dir,
          outFile: join(dir, "free.gif"),
          config: { output: { ...big, maxBytes: false } },
          contactSheet: false,
          log: () => {},
        });
        const limit = Math.floor(free.outputs[0].bytes / 2);
        const fitted = yield* render({
          recordingDir: dir,
          outFile: join(dir, "fitted.gif"),
          config: { output: { ...big, maxBytes: limit } },
          contactSheet: false,
          log: () => {},
        });
        gifski = { rgb, limit, fitted: fitted.outputs[0] };
      }).pipe(Effect.provide(RenderLayer)),
    30_000,
  );

  it.skipIf(!hasGifski)(
    "gif.encoder gifski makes the GIF with gifski, keeping its colours, and fits it under its limit",
    () => {
      const { rgb, limit, fitted } = gifski!;
      assert.strictEqual(rgb.length, 160 * 90 * 3);
      // A saturated blue, which BT.601 would shift.
      const [r, g, b] = rgb.subarray(0, 3);
      assert.ok(
        Math.abs(r - 0x25) <= 6 && Math.abs(g - 0x63) <= 6 && Math.abs(b - 0xeb) <= 6,
        `corner is ${r},${g},${b}`,
      );
      assert.isAtMost(fitted.bytes, limit);
      assert.isBelow(fitted.width, 640);
    },
  );
});
