import { afterAll, beforeAll } from "vitest";
import { assert, describe, it } from "@effect/vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { Effect } from "effect";
import { resolveClickSfx, resolveConfig, resolveKeySfx } from "../src/config.js";
import { resolveFfmpeg } from "../src/ffmpeg.js";
import { buildTimeline, type KeptRange } from "../src/compositor/plan.js";
import { planRender, render, RenderLayer } from "../src/compositor/render.js";
import {
  MIN_SFX_SPACING_MS,
  planSfxEvents,
  SFX_SAMPLE_RATE,
  synthesizeSfxWav,
  type SfxEvent,
} from "../src/compositor/sfx.js";
import { decodeManifestSync } from "../src/schema/manifest.js";
import { manifest } from "./helpers.js";

/** Parse a 44-byte PCM WAV header and return its metadata and interleaved int16 samples. */
function parseWav(buf: Buffer) {
  const riff = buf.toString("ascii", 0, 4);
  const riffSize = buf.readUInt32LE(4);
  const wave = buf.toString("ascii", 8, 12);
  const fmt = buf.toString("ascii", 12, 16);
  const fmtSize = buf.readUInt32LE(16);
  const audioFormat = buf.readUInt16LE(20);
  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24);
  const byteRate = buf.readUInt32LE(28);
  const blockAlign = buf.readUInt16LE(32);
  const bitsPerSample = buf.readUInt16LE(34);
  const dataId = buf.toString("ascii", 36, 40);
  const dataBytes = buf.readUInt32LE(40);
  const numFrames = dataBytes / (channels * (bitsPerSample / 8));
  const left = new Int16Array(numFrames);
  const right = new Int16Array(numFrames);
  for (let i = 0; i < numFrames; i++) {
    left[i] = buf.readInt16LE(44 + i * 4);
    right[i] = buf.readInt16LE(44 + i * 4 + 2);
  }
  return {
    riff,
    riffSize,
    wave,
    fmt,
    fmtSize,
    audioFormat,
    channels,
    sampleRate,
    byteRate,
    blockAlign,
    bitsPerSample,
    dataId,
    dataBytes,
    numFrames,
    durationMs: (numFrames / sampleRate) * 1000,
    left,
    right,
  };
}

/** Find the timestamp (ms) of the largest absolute sample inside [fromMs, toMs]. */
function peakAtMs(samples: Int16Array, sampleRate: number, fromMs: number, toMs: number) {
  const start = Math.max(0, Math.floor((fromMs / 1000) * sampleRate));
  const end = Math.min(samples.length, Math.ceil((toMs / 1000) * sampleRate));
  let maxAbs = 0;
  let maxIdx = start;
  for (let i = start; i < end; i++) {
    const a = Math.abs(samples[i]);
    if (a > maxAbs) {
      maxAbs = a;
      maxIdx = i;
    }
  }
  return { peak: maxAbs / 32_767, atMs: (maxIdx / sampleRate) * 1000 };
}

/** Count zero-crossings in a window to estimate dominant frequency. */
function zeroCrossings(samples: Int16Array, sampleRate: number, fromMs: number, toMs: number) {
  const start = Math.max(0, Math.floor((fromMs / 1000) * sampleRate));
  const end = Math.min(samples.length, Math.ceil((toMs / 1000) * sampleRate));
  let crossings = 0;
  for (let i = start + 1; i < end; i++) {
    if ((samples[i - 1] < 0 && samples[i] >= 0) || (samples[i - 1] >= 0 && samples[i] < 0)) {
      crossings++;
    }
  }
  return crossings;
}

/** Inspect an output file's streams using the bundled ffmpeg binary (matches CI). */
function probeStreams(file: string): string[] {
  const stderr = spawnSync(resolveFfmpeg(), ["-hide_banner", "-i", file], {
    encoding: "utf8",
  }).stderr;
  const streams: string[] = [];
  if (/Stream #\d+:\d+.*: Video:/.test(stderr)) streams.push("video");
  if (/Stream #\d+:\d+.*: Audio:/.test(stderr)) streams.push("audio");
  return streams;
}

describe("sfx config & resolvers", () => {
  it("defaults clicks and keys to off", () => {
    const cfg = resolveConfig({});
    assert.isUndefined(cfg.audio.clicks);
    assert.isUndefined(cfg.audio.keys);
    assert.isNull(resolveClickSfx(cfg.audio.clicks));
    assert.isNull(resolveKeySfx(cfg.audio.keys));
  });

  it("fills defaults for boolean true and partial objects", () => {
    assert.deepEqual(resolveClickSfx(true), { style: "subtle", volume: 0.35 });
    assert.deepEqual(resolveClickSfx({ style: "crisp" }), { style: "crisp", volume: 0.45 });
    assert.deepEqual(resolveClickSfx({ volume: 0.2 }), { style: "subtle", volume: 0.2 });
    assert.isNull(resolveClickSfx(false));

    assert.deepEqual(resolveKeySfx(true), { style: "soft", volume: 0.22 });
    assert.deepEqual(resolveKeySfx({ style: "mechanical" }), { style: "mechanical", volume: 0.32 });
    assert.deepEqual(resolveKeySfx({ volume: 0.15 }), { style: "soft", volume: 0.15 });
    assert.isNull(resolveKeySfx(false));
  });

  it("decodes audio.clicks and audio.keys through manifest schema", () => {
    const m = manifest([], {
      config: {
        audio: {
          clicks: { style: "crisp", volume: 0.4 },
          keys: { style: "mechanical", volume: 0.28 },
        },
      },
    });
    const decoded = decodeManifestSync(JSON.parse(JSON.stringify(m)));
    assert.deepEqual(decoded.config.audio.clicks, { style: "crisp", volume: 0.4 });
    assert.deepEqual(decoded.config.audio.keys, { style: "mechanical", volume: 0.28 });
  });
});

describe("sfx WAV synthesis", () => {
  it("writes a valid 48 kHz stereo 16-bit PCM WAV header with exact duration", () => {
    const buf = synthesizeSfxWav([{ at: 250, kind: "click" }], 1500, {
      clicks: resolveClickSfx(true),
    });
    const wav = parseWav(buf);
    assert.strictEqual(wav.riff, "RIFF");
    assert.strictEqual(wav.wave, "WAVE");
    assert.strictEqual(wav.fmt, "fmt ");
    assert.strictEqual(wav.fmtSize, 16);
    assert.strictEqual(wav.audioFormat, 1);
    assert.strictEqual(wav.channels, 2);
    assert.strictEqual(wav.sampleRate, SFX_SAMPLE_RATE);
    assert.strictEqual(wav.byteRate, SFX_SAMPLE_RATE * 2 * 2);
    assert.strictEqual(wav.blockAlign, 4);
    assert.strictEqual(wav.bitsPerSample, 16);
    assert.strictEqual(wav.dataId, "data");
    assert.strictEqual(wav.riffSize, 36 + wav.dataBytes);
    assert.strictEqual(buf.length, 44 + wav.dataBytes);
    assert.closeTo(wav.durationMs, 1500, 0.1);
  });

  it("produces pure silence when there are no events", () => {
    const buf = synthesizeSfxWav([], 1000, {
      clicks: resolveClickSfx(true),
      keys: resolveKeySfx(true),
    });
    const wav = parseWav(buf);
    assert.strictEqual(wav.numFrames, SFX_SAMPLE_RATE);
    for (let i = 0; i < wav.left.length; i++) {
      assert.strictEqual(wav.left[i], 0);
      assert.strictEqual(wav.right[i], 0);
    }
  });

  it("is deterministic across calls and varies subtly across event indices", () => {
    const evs: SfxEvent[] = [
      { at: 100, kind: "click" },
      { at: 300, kind: "click" },
    ];
    const a = synthesizeSfxWav(evs, 500, { clicks: resolveClickSfx(true) });
    const b = synthesizeSfxWav(evs, 500, { clicks: resolveClickSfx(true) });
    assert.ok(a.equals(b));

    const wav = parseWav(a);
    const s1 = wav.left.slice(
      Math.round(0.1 * SFX_SAMPLE_RATE),
      Math.round(0.116 * SFX_SAMPLE_RATE),
    );
    const s2 = wav.left.slice(
      Math.round(0.3 * SFX_SAMPLE_RATE),
      Math.round(0.316 * SFX_SAMPLE_RATE),
    );
    let diffs = 0;
    for (let i = 0; i < s1.length; i++) if (s1[i] !== s2[i]) diffs++;
    assert.ok(diffs > 100, "consecutive clicks should have subtle micro-variation");
  });

  it("renders Enter/Space/Backspace deeper than letter keys", () => {
    const opts = { keys: resolveKeySfx({ style: "soft", volume: 0.5 }) };
    const letter = parseWav(synthesizeSfxWav([{ at: 50, kind: "key", key: "a" }], 150, opts));
    const space = parseWav(synthesizeSfxWav([{ at: 50, kind: "key", key: " " }], 150, opts));
    const enter = parseWav(synthesizeSfxWav([{ at: 50, kind: "key", key: "Enter" }], 150, opts));
    const back = parseWav(synthesizeSfxWav([{ at: 50, kind: "key", key: "Backspace" }], 150, opts));
    const zLetter = zeroCrossings(letter.left, SFX_SAMPLE_RATE, 50, 70);
    const zSpace = zeroCrossings(space.left, SFX_SAMPLE_RATE, 50, 70);
    const zEnter = zeroCrossings(enter.left, SFX_SAMPLE_RATE, 50, 70);
    const zBack = zeroCrossings(back.left, SFX_SAMPLE_RATE, 50, 70);
    assert.ok(zSpace < zLetter, `expected space (${zSpace}) < letter (${zLetter})`);
    assert.ok(zEnter < zLetter, `expected enter (${zEnter}) < letter (${zLetter})`);
    assert.ok(zBack < zLetter, `expected backspace (${zBack}) < letter (${zLetter})`);
  });

  it("soft-limits overlapping loud bursts cleanly within [-1, 1] without clipping", () => {
    const burst: SfxEvent[] = Array.from({ length: 12 }, (_, i) => ({
      at: 100 + i * 0.2,
      kind: i % 2 === 0 ? "click" : "key",
      key: "Enter",
    }));
    const buf = synthesizeSfxWav(burst, 400, {
      clicks: { style: "crisp", volume: 1.5 },
      keys: { style: "mechanical", volume: 1.5 },
    });
    const wav = parseWav(buf);
    let maxAbs = 0;
    for (let i = 0; i < wav.left.length; i++) {
      const a = Math.abs(wav.left[i]);
      if (a > maxAbs) maxAbs = a;
      assert.strictEqual(wav.left[i], wav.right[i]);
    }
    assert.ok(maxAbs > 20_000, "overlapping burst should produce strong signal");
    assert.ok(maxAbs <= 32_767, "soft limiter must keep samples strictly within int16 bounds");
  });
});

describe("sfx timeline remapping", () => {
  it("maps events across intro offset, trims (dropping trimmed events), and lapses", () => {
    // 0-1000 real time, 1000-3000 trimmed out, 3000-7000 at 4x (plays in 1000 ms), 7000-8000 real time
    const ranges: KeptRange[] = [
      { srcStart: 0, srcEnd: 1000, outStart: 0, rate: 1 },
      { srcStart: 3000, srcEnd: 7000, outStart: 1000, rate: 4 },
      { srcStart: 7000, srcEnd: 8000, outStart: 2000, rate: 1 },
    ];
    const introMs = 1000;
    const outDuration = introMs + 3000;
    const cfg = resolveConfig({ audio: { clicks: true, keys: true } });

    const sfx = planSfxEvents(
      [
        { type: "mousedown", t: 400, x: 10, y: 10, button: "left" }, // -> intro + 400 = 1400
        { type: "mousedown", t: 1500, x: 10, y: 10, button: "left" }, // trimmed -> dropped
        { type: "key", t: 2500, key: "x" }, // trimmed -> dropped
        { type: "key", t: 5000, key: "a" }, // 4x lapse -> 1000 + 2000/4 = 1500 -> intro + 1500 = 2500
        { type: "key", t: 5200, key: "insertText" }, // instant insertText -> skipped
        { type: "mousedown", t: 7500, x: 10, y: 10, button: "left" }, // -> intro + 2500 = 3500
      ],
      ranges,
      introMs,
      outDuration,
      cfg,
    );

    assert.deepEqual(sfx, [
      { at: 1400, kind: "click" },
      { at: 2500, kind: "key", key: "a" },
      { at: 3500, kind: "click" },
    ]);

    // Verify peak energy in synthesized WAV lands at exact remapped output timestamps.
    const wav = parseWav(
      synthesizeSfxWav(sfx, outDuration, {
        clicks: resolveClickSfx(cfg.audio.clicks),
        keys: resolveKeySfx(cfg.audio.keys),
      }),
    );

    for (const ev of sfx) {
      const hit = peakAtMs(wav.left, SFX_SAMPLE_RATE, ev.at, ev.at + 20);
      assert.ok(hit.peak > 0.1, `expected energy at ${ev.at} ms, got ${hit.peak}`);
      assert.ok(
        Math.abs(hit.atMs - ev.at) < 6,
        `expected peak near ${ev.at} ms, got ${hit.atMs.toFixed(2)} ms`,
      );
    }
    // Intro card region should be silent.
    const introHit = peakAtMs(wav.left, SFX_SAMPLE_RATE, 0, introMs - 1);
    assert.strictEqual(introHit.peak, 0);
    // Gap between first click (1400 ms) and lapsed key (2500 ms) should be silent.
    const gapHit = peakAtMs(wav.left, SFX_SAMPLE_RATE, 1500, 2490);
    assert.strictEqual(gapHit.peak, 0);
  });

  it("rate-limits rapid time-lapse bursts to MIN_SFX_SPACING_MS per kind", () => {
    const ranges: KeptRange[] = [{ srcStart: 0, srcEnd: 10_000, outStart: 0, rate: 10 }];
    const cfg = resolveConfig({ audio: { clicks: true, keys: true } });
    // 20 keystrokes spaced 50 ms in source -> 5 ms apart at 10x speed.
    const events = Array.from({ length: 20 }, (_, i) => ({
      type: "key" as const,
      t: i * 50,
      key: "a",
    }));
    const sfx = planSfxEvents(events, ranges, 0, 1000, cfg);
    assert.ok(sfx.length > 0 && sfx.length < events.length);
    for (let i = 1; i < sfx.length; i++) {
      assert.ok(
        sfx[i].at - sfx[i - 1].at >= MIN_SFX_SPACING_MS,
        `gap ${sfx[i].at - sfx[i - 1].at} ms < ${MIN_SFX_SPACING_MS} ms`,
      );
    }
  });

  it("planRender populates plan.sfx only when enabled and respects idle trim, lapse, and intro card", () => {
    const cfgOff = resolveConfig({ output: { fps: 30 } });
    const m = manifest(
      [
        { type: "mouse", t: 0, x: 100, y: 100 },
        { type: "mousedown", t: 500, x: 100, y: 100, button: "left" },
        { type: "idle", t: 1500, end: 3000, reason: "wait", edit: "trim" },
        { type: "mousedown", t: 2000, x: 200, y: 200, button: "left" },
        { type: "idle", t: 3000, end: 5000, reason: "build", edit: 4 },
        { type: "key", t: 4000, key: "Enter" },
        { type: "mousedown", t: 5500, x: 300, y: 300, button: "left" },
      ],
      { duration: 6000 },
    );
    assert.isUndefined(planRender(m, cfgOff).sfx);

    const cfgOn = resolveConfig({
      output: { fps: 30 },
      idleTrim: { enabled: true, threshold: 500, keep: 0, protectCamera: false },
      zoom: { auto: false },
      cards: { intro: { title: "Demo", duration: 1000 } },
      audio: { clicks: true, keys: true },
    });
    const plan = planRender(m, cfgOn);
    // 0-1500 real time -> click@500 => 1500
    // 1500-3000 trimmed (keep: 0) -> click@2000 dropped
    // 3000-5000 at 4x (500 ms output) -> key@4000 => 1000 intro + 1500 + (4000-3000)/4 = 2750
    // 5000-6000 real time -> click@5500 => 1000 intro + 1500 + 500 + 500 = 3500
    assert.deepEqual(plan.sfx, [
      { at: 1500, kind: "click" },
      { at: 2750, kind: "key", key: "Enter" },
      { at: 3500, kind: "click" },
    ]);

    const tl = buildTimeline(m, cfgOn, []);
    assert.strictEqual(tl.outDuration, 3000);
  });
});

describe("sfx end-to-end render", () => {
  let root: string;
  const rendered: Record<
    "musicAndSfx" | "withSfx" | "gifSfx" | "silent",
    { dir: string; outFile: string; streams: string[]; logs: string[] }
  > = {} as never;

  function recording(name: string, seconds: number, audio?: Record<string, unknown>) {
    const dir = join(root, name);
    mkdirSync(join(dir, "frames"), { recursive: true });
    const m = manifest(
      [
        { type: "mouse", t: 0, x: 100, y: 100 },
        { type: "mousedown", t: 400, x: 100, y: 100, button: "left" },
        { type: "mouseup", t: 490, x: 100, y: 100, button: "left" },
        { type: "key", t: 800, key: "h" },
        { type: "key", t: 920, key: "i" },
        { type: "key", t: 1080, key: "Enter" },
        { type: "mouse", t: seconds * 1000, x: 400, y: 300 },
      ],
      {
        duration: seconds * 1000,
        config: {
          output: { width: 320, height: 180, fps: 30, workers: 2 },
          frame: { padding: 12, background: "#203040" },
          idleTrim: { enabled: false },
          ...(audio ? { audio } : {}),
        },
      },
    );
    const canvas = createCanvas(192, 108);
    const ctx = canvas.getContext("2d");
    const jpeg = (i: number) => {
      ctx.fillStyle = `hsl(${(i * 11) % 360}, 55%, 55%)`;
      ctx.fillRect(0, 0, 192, 108);
      return canvas.toBuffer("image/jpeg");
    };
    const files = Array.from({ length: 6 }, (_, i) => jpeg(i));
    m.frames.forEach((f, i) => writeFileSync(join(dir, "frames", f.file), files[i % files.length]));
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(m));
    return dir;
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "screenplay-sfx-"));
    const music = join(root, "bed.wav");
    execFileSync(resolveFfmpeg(), [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=220:duration=3",
      "-ac",
      "2",
      "-ar",
      "48000",
      music,
    ]);

    const run = async (
      name: string,
      seconds: number,
      audio?: Record<string, unknown>,
      outFileName?: string,
    ) => {
      const dir = recording(name, seconds, audio);
      const logs: string[] = [];
      const res = await Effect.runPromise(
        render({
          recordingDir: dir,
          ...(outFileName ? { outFile: join(dir, outFileName) } : {}),
          contactSheet: false,
          log: (m) => logs.push(m),
        }).pipe(Effect.provide(RenderLayer)),
      );
      return {
        dir,
        outFile: res.outFile,
        streams: outFileName ? [] : probeStreams(res.outFile),
        logs,
      };
    };

    rendered.musicAndSfx = await run("music-and-sfx", 1.5, {
      music,
      musicVolume: 0.2,
      clicks: { style: "crisp", volume: 0.4 },
      keys: { style: "mechanical", volume: 0.3 },
    });
    rendered.withSfx = await run("with-sfx", 1.5, { clicks: true, keys: true });
    rendered.gifSfx = await run("gif-sfx", 1.0, { clicks: true, keys: true }, "out.gif");
    rendered.silent = await run("silent", 1.5);
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("mixes SFX cleanly alongside background music", () => {
    const r = rendered.musicAndSfx;
    assert.ok(existsSync(r.outFile));
    assert.deepEqual(r.streams, ["video", "audio"]);
    assert.ok(r.logs.some((l) => /Mixed 2 audio tracks/.test(l)));
    assert.isFalse(existsSync(join(r.dir, ".segments")));
  });

  it("produces an MP4 with an audio track when clicks and keys are enabled", () => {
    const r = rendered.withSfx;
    assert.ok(existsSync(r.outFile));
    assert.include(r.streams, "video");
    assert.include(r.streams, "audio");
    assert.isFalse(existsSync(join(r.dir, ".segments")));
  });

  it("skips audio cleanly for GIF output even when clicks and keys are enabled", () => {
    const r = rendered.gifSfx;
    assert.ok(existsSync(r.outFile));
    assert.isFalse(existsSync(join(r.dir, ".segments")));
  });

  it("keeps MP4 silent (no audio track) when clicks and keys are unset", () => {
    const r = rendered.silent;
    assert.ok(existsSync(r.outFile));
    assert.deepEqual(r.streams, ["video"]);
  });
});
