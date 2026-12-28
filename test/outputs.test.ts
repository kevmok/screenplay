import { assert, describe, it } from "vitest";
import {
  capBps,
  draftEncoder,
  videoEncoder,
  drawingKey,
  drawingOf,
  formatBytes,
  formatOfFile,
  gifDrawing,
  gifSize,
  parseBytes,
  sizeLimit,
} from "../src/compositor/outputs.js";
import { resolveConfig } from "../src/config.js";
import { decodeUserConfigSync } from "../src/schema/config.js";

describe("outputs", () => {
  it("reads a size limit in decimal units", () => {
    assert.strictEqual(parseBytes("10MB"), 10_000_000);
    assert.strictEqual(parseBytes(" 800 kb "), 800_000);
    assert.strictEqual(parseBytes("1.5GB"), 1_500_000_000);
    assert.strictEqual(parseBytes(1234.9), 1234);
    assert.strictEqual(formatBytes(9_400_000), "9.4 MB");
    assert.strictEqual(formatBytes(820_400), "820 KB");
  });

  it("refuses a size limit it can't read, naming the forms it takes", () => {
    assert.throws(
      () => decodeUserConfigSync({ output: { maxBytes: "10 megs" } }),
      /output.maxBytes/,
    );
    assert.throws(() => decodeUserConfigSync({ output: { maxBytes: 0 } }), /output.maxBytes/);
  });

  it("holds a GIF to 10 MB unless told otherwise, and a video to nothing", () => {
    const cfg = (output: object) => resolveConfig(decodeUserConfigSync({ output }));
    assert.strictEqual(sizeLimit(cfg({ format: "gif" })), 10_000_000);
    assert.strictEqual(sizeLimit(cfg({ format: "gif", maxBytes: "3MB" })), 3_000_000);
    assert.strictEqual(sizeLimit(cfg({ format: "gif", maxBytes: false })), undefined);
    assert.strictEqual(sizeLimit(cfg({ format: "mp4" })), undefined);
    assert.strictEqual(sizeLimit(cfg({ format: "mp4", maxBytes: "8MB" })), 8_000_000);
    assert.strictEqual(sizeLimit(cfg({ format: "webp" })), 10_000_000);
  });

  it("refuses WebP, gifski and subtitle settings it can't use, naming the key", () => {
    assert.throws(
      () => decodeUserConfigSync({ output: { webp: { quality: 120 } } }),
      /output.webp.quality/,
    );
    assert.throws(
      () => decodeUserConfigSync({ output: { gif: { encoder: "imagemagick" } } }),
      /output.gif.encoder/,
    );
    assert.throws(() => decodeUserConfigSync({ output: { subtitles: "ass" } }), /output.subtitles/);
    assert.throws(() => decodeUserConfigSync({ output: { format: "avif" } }), /output.format/);
    assert.deepStrictEqual(
      decodeUserConfigSync({ output: { subtitles: ["vtt", "srt"], format: "webp" } }).output,
      { subtitles: ["vtt", "srt"], format: "webp" },
    );
  });

  it("draws a WebP at its own size and rate, and keeps WebP and subtitle settings out of the drawing", () => {
    const cfg = drawingOf(
      resolveConfig({ output: { format: "webp", webp: { size: 640, fps: 25 } } }),
    );
    assert.deepStrictEqual([cfg.output.width, cfg.output.height, cfg.output.fps], [640, 360, 25]);
    const gif = drawingOf(
      resolveConfig({ output: { format: "gif", gif: { size: 640, fps: 25 } } }),
    );
    const webp = drawingOf(
      resolveConfig({
        output: { format: "webp", subtitles: "vtt", webp: { size: 640, fps: 25, quality: 50 } },
      }),
    );
    assert.strictEqual(drawingKey(gif), drawingKey(webp));
  });

  it("draws once for outputs that differ only in what encodes them", () => {
    const key = (output: object) => drawingKey(resolveConfig(decodeUserConfigSync({ output })));
    assert.strictEqual(key({ encoder: "x264" }), key({ encoder: "videotoolbox", crf: 24 }));
    assert.strictEqual(key({ codec: "hevc" }), key({ codec: "h264" }));
    assert.throws(() => decodeUserConfigSync({ output: { codec: "av1" } }), /output.codec/);
    assert.notStrictEqual(key({ encoder: "x264" }), key({ encoder: "x264", fps: 30 }));
    assert.throws(() => decodeUserConfigSync({ output: { encoder: "nvenc" } }), /output.encoder/);
  });

  it("uses the hvc1 tag and x265 in software HEVC renders including drafts", () => {
    const cfg = resolveConfig({ output: { codec: "hevc" } });
    for (const args of [videoEncoder(cfg, 1, false), draftEncoder(cfg)]) {
      assert.deepStrictEqual(args.slice(0, 4), ["-c:v", "libx265", "-tag:v", "hvc1"]);
    }
    cfg.output.lossless = true;
    assert.include(videoEncoder(cfg, 1, false), "lossless=1");
    cfg.output.format = "webm";
    assert.include(videoEncoder(cfg, 1, false), "libvpx-vp9");
  });

  it("draws a GIF at its own size and rate, with the frame shrunk to match", () => {
    const cfg = gifDrawing(
      resolveConfig({ output: { format: "gif" }, frame: { padding: 96, borderRadius: 16 } }),
    );
    assert.deepStrictEqual([cfg.output.width, cfg.output.height, cfg.output.fps], [960, 540, 20]);
    assert.deepStrictEqual([cfg.frame.padding, cfg.frame.borderRadius], [48, 8]);
    assert.deepStrictEqual(
      cfg.frame.shadow && [cfg.frame.shadow.blur, cfg.frame.shadow.offsetY],
      [30, 12],
    );
  });

  it("names the format from the extension, and nothing else", () => {
    assert.strictEqual(formatOfFile("a/b/Demo.GIF"), "gif");
    assert.strictEqual(formatOfFile("x.webm"), "webm");
    assert.strictEqual(formatOfFile("x.WebP"), "webp");
    assert.strictEqual(formatOfFile("x.mov"), "mov");
    assert.strictEqual(formatOfFile("x.vtt"), undefined);
    assert.strictEqual(formatOfFile("x.avi"), undefined);
    assert.strictEqual(formatOfFile("gif"), undefined);
  });

  it("sizes a GIF by its longer side, never up, with even sides", () => {
    assert.deepStrictEqual(gifSize(1920, 1080, 960), { width: 960, height: 540 });
    assert.deepStrictEqual(gifSize(1080, 1920, 960), { width: 540, height: 960 });
    assert.deepStrictEqual(gifSize(640, 360, 960), { width: 640, height: 360 });
    assert.deepStrictEqual(gifSize(1080, 1350, 961), { width: 768, height: 960 });
  });

  it("leaves room for the encoder's buffer and the sound in a video's budget", () => {
    // 10 MB over 30 s, with a second of buffer: 76.8 Mbit / 31 s.
    assert.strictEqual(capBps(10_000_000, 30, false), Math.floor(76_800_000 / 31));
    assert.strictEqual(capBps(10_000_000, 30, true), Math.floor((76_800_000 - 192_000 * 30) / 31));
  });
});
