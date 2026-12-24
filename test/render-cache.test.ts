import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  statSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createCanvas, Image } from "@napi-rs/canvas";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  backgroundCachePath,
  backgroundKey,
  outputCodecKey,
  segmentCacheKey,
  touchCacheFile,
  isRenderCacheEnabled,
  partitionChunks,
  pruneRenderCache,
  renderCacheDir,
  restoreCacheFile,
  storeCacheFile,
  writeAtomicFile,
} from "../src/compositor/cache.js";
import type { FrameInstruction } from "../src/compositor/draw.js";
import { planRender, renderRecording } from "../src/compositor/render.js";
import { resolveGpuBinary } from "../src/gpu-binary.js";
import type { TakeManifest } from "../src/schema/take.js";
import { manifest } from "./helpers.js";

const hasFfprobe = (() => {
  try {
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

interface ProbeInfo {
  format: { duration: string };
  streams: Array<{
    codec_type: string;
    codec_name: string;
    width?: number;
    height?: number;
    r_frame_rate?: string;
    duration?: string;
    sample_rate?: string;
    channels?: number;
  }>;
}

function ffprobe(file: string): ProbeInfo {
  return JSON.parse(
    execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], {
      encoding: "utf8",
    }),
  ) as ProbeInfo;
}

function checkPacketPts(file: string): { count: number; monotonic: boolean } {
  const out = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "packet=dts_time",
      "-of",
      "csv=p=0",
      file,
    ],
    { encoding: "utf8" },
  );
  const dts = out.trim().split("\n").filter(Boolean).map(Number);
  let monotonic = true;
  for (let i = 1; i < dts.length; i++) {
    if (dts[i] < dts[i - 1]) {
      monotonic = false;
      break;
    }
  }
  return { count: dts.length, monotonic };
}

function makeJpeg(width: number, height: number, color: string): Buffer {
  const c = createCanvas(width, height);
  const ctx = c.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(20, 20, 60, 30);
  return c.toBuffer("image/jpeg");
}

const root = mkdtempSync(join(tmpdir(), "screenplay-render-cache-"));

afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("render cache primitives", () => {
  it("respects SCREENPLAY_RENDER_CACHE=0 and draft=true", () => {
    vi.stubEnv("SCREENPLAY_RENDER_CACHE", "");
    expect(isRenderCacheEnabled(false)).toBe(true);
    expect(isRenderCacheEnabled(true)).toBe(false);
    vi.stubEnv("SCREENPLAY_RENDER_CACHE", "0");
    expect(isRenderCacheEnabled(false)).toBe(false);
  });

  it("writes and restores atomically without mutating cached entries", () => {
    const dir = join(root, "atomic");
    const src = join(dir, "src.mp4");
    const cached = join(dir, "cache", "seg-abc.mp4");
    const dst = join(dir, "out.mp4");
    writeAtomicFile(src, "original-bytes");
    storeCacheFile(cached, src);
    writeFileSync(src, "changed after storage");
    expect(restoreCacheFile(cached, dst)).toBe(true);
    expect(readFileSync(dst, "utf8")).toBe("original-bytes");
    // Mutating the restored file must not corrupt the cached entry.
    writeFileSync(dst, "modified");
    expect(readFileSync(cached, "utf8")).toBe("original-bytes");
    // No leftover .part files.
    expect(readdirSync(join(dir, "cache")).some((f) => f.endsWith(".part"))).toBe(false);
  });

  it("prunes oldest entries LRU and removes stale .part files", () => {
    const cacheDir = join(root, "prune");
    mkdirSync(cacheDir, { recursive: true });
    const oldFile = join(cacheDir, "seg-old.mp4");
    const midFile = join(cacheDir, "seg-mid.mp4");
    const newFile = join(cacheDir, "seg-new.mp4");
    const stalePart = join(cacheDir, "seg-tmp.part");
    writeFileSync(oldFile, Buffer.alloc(100));
    writeFileSync(midFile, Buffer.alloc(100));
    writeFileSync(newFile, Buffer.alloc(100));
    writeFileSync(stalePart, Buffer.alloc(50));
    const now = Date.now() / 1000;
    utimesSync(oldFile, now - 300, now - 300);
    utimesSync(midFile, now - 200, now - 200);
    utimesSync(newFile, now - 10, now - 10);
    utimesSync(stalePart, now - 120, now - 120);

    const res = pruneRenderCache(cacheDir, 220);
    expect(res.removed).toBe(2);
    expect(res.remainingBytes).toBe(200);
    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(stalePart)).toBe(false);
    expect(existsSync(midFile)).toBe(true);
    expect(existsSync(newFile)).toBe(true);
  });

  it("partitions single-take instructions into ~2s chunks and merges tiny trailing slivers", () => {
    const makeFrame = (i: number): FrameInstruction => ({
      file: `f${i}.jpg`,
      cam: { px: 0, py: 0, scale: 1 },
      cursor: null,
      ripples: [],
      uiScale: 1,
      hud: null,
    });
    const frames65 = Array.from({ length: 65 }, (_, i) => makeFrame(i));
    const chunks = partitionChunks(frames65, 10, 2);
    // 20, 20, 25 (5-frame sliver merged into chunk 2)
    expect(chunks.map((c) => c.instructions.length)).toEqual([20, 20, 25]);
    expect(chunks.at(-1)?.endFrame).toBe(65);
  });
});

describe("single-take GOP chunk cache", () => {
  const take = join(root, "single-take");
  const gpu = resolveGpuBinary();
  const useRenderer = "path" in gpu ? "blood-only" : "skia";
  const logs1: string[] = [];
  const logs2: string[] = [];
  const logs3: string[] = [];
  const out1 = join(take, "out1.mp4");
  const out2 = join(take, "out2.mp4");
  const out3 = join(take, "out3.mp4");
  let coldDurationMs = 0;
  let segsAfterCold: string[] = [];
  let probe3: ProbeInfo | undefined;
  let pts3: { count: number; monotonic: boolean } | undefined;
  let bypassCacheExists = false;

  beforeAll(async () => {
    mkdirSync(join(take, "frames"), { recursive: true });
    const m = manifest([], {
      duration: 6500,
      config: {
        viewport: { width: 320, height: 180 },
        frame: { padding: 0, borderRadius: 0, shadow: false, background: "#14213d" },
        output: { width: 320, height: 180, fps: 10, encoder: "auto", crf: 20 },
      },
    });
    m.frames = [{ t: 0, file: "still.jpg" }];
    writeFileSync(join(take, "frames", "still.jpg"), makeJpeg(320, 180, "#14213d"));
    writeFileSync(join(take, "manifest.json"), JSON.stringify(m));

    vi.stubEnv("SCREENPLAY_RENDERER", useRenderer);
    vi.stubEnv("SCREENPLAY_RENDER_CACHE", "");
    const r1 = await renderRecording({
      recordingDir: take,
      outFile: out1,
      contactSheet: false,
      log: (msg) => logs1.push(msg),
    });
    coldDurationMs = r1.durationMs;
    const cacheDir = renderCacheDir(take);
    segsAfterCold = existsSync(cacheDir)
      ? readdirSync(cacheDir).filter((f) => f.startsWith("seg-"))
      : [];

    await renderRecording({
      recordingDir: take,
      outFile: out2,
      contactSheet: false,
      log: (msg) => logs2.push(msg),
    });

    await renderRecording({
      recordingDir: take,
      outFile: out3,
      contactSheet: false,
      config: { edits: [{ caption: "Only chunk 2 changed", at: 4.2, hold: 0.6 }] },
      log: (msg) => logs3.push(msg),
    });

    if (hasFfprobe) {
      probe3 = ffprobe(out3);
      pts3 = checkPacketPts(out3);
    }

    const fresh = join(root, "no-cache");
    mkdirSync(join(fresh, "frames"), { recursive: true });
    const mf = manifest([], {
      duration: 6500,
      config: {
        viewport: { width: 320, height: 180 },
        frame: { padding: 0, borderRadius: 0, shadow: false, background: "#203040" },
        output: { width: 320, height: 180, fps: 10, encoder: "x264", crf: 24 },
      },
    });
    mf.frames = [{ t: 0, file: "still.jpg" }];
    writeFileSync(join(fresh, "frames", "still.jpg"), makeJpeg(320, 180, "#203040"));
    writeFileSync(join(fresh, "manifest.json"), JSON.stringify(mf));

    vi.stubEnv("SCREENPLAY_RENDER_CACHE", "0");
    vi.stubEnv("SCREENPLAY_RENDERER", "skia");
    await renderRecording({
      recordingDir: fresh,
      outFile: join(fresh, "out.mp4"),
      contactSheet: false,
    });
    bypassCacheExists = existsSync(renderCacheDir(fresh));
    vi.unstubAllEnvs();
  }, 60_000);

  it("populates chunk cache on cold render, hits full cache on repeat, and re-renders only dirty chunks on caption edit", () => {
    expect(existsSync(out1)).toBe(true);
    expect(logs1.some((l) => l.includes("0/3 segments hit, rendered 3"))).toBe(true);
    expect(segsAfterCold.length).toBeGreaterThanOrEqual(2);
    expect(logs2.some((l) => l.includes("Cache HIT (full)"))).toBe(true);
    expect(logs3.some((l) => l.includes("2/3 segments hit, rendered 1"))).toBe(true);
  });

  it.skipIf(!hasFfprobe)("produces a valid MP4 with exact duration and monotonic DTS", () => {
    const video = probe3!.streams.find((s) => s.codec_type === "video");
    expect(video?.codec_name).toBe("h264");
    expect(video?.width).toBe(320);
    expect(video?.height).toBe(180);
    expect(Number(probe3!.format.duration)).toBeCloseTo(coldDurationMs / 1000, 1);
    // VideoToolbox emits VFR packets for collapsed static holds (1+ packet per chunk), Skia emits CFR.
    expect(pts3!.count).toBeGreaterThanOrEqual(3);
    expect(pts3!.monotonic).toBe(true);
  });

  it("bypasses cache completely when SCREENPLAY_RENDER_CACHE=0", () => {
    expect(bypassCacheExists).toBe(false);
  });
});

describe("per-chapter incremental render cache (transition=cut)", () => {
  const take = join(root, "chaptered-take");
  const gpu = resolveGpuBinary();
  const useRenderer = "path" in gpu ? "blood-only" : "skia";
  const logs1: string[] = [];
  const logs2: string[] = [];
  let dur1 = 0;
  let dur2 = 0;
  let probe2: ProbeInfo | undefined;
  let pts2: { count: number; monotonic: boolean } | undefined;

  beforeAll(async () => {
    mkdirSync(join(take, "ch1", "frames"), { recursive: true });
    mkdirSync(join(take, "ch2", "frames"), { recursive: true });
    const cfg = {
      viewport: { width: 320, height: 180 },
      frame: { padding: 0, borderRadius: 0, shadow: false, background: "#111827" },
      output: { width: 320, height: 180, fps: 10, encoder: "auto" as const, crf: 22 },
      chapters: { transition: "cut" as const },
    };
    const m1 = manifest([], { duration: 1500, config: cfg });
    m1.frames = [{ t: 0, file: "a.jpg" }];
    const m2 = manifest([], { duration: 1500, config: cfg });
    m2.frames = [{ t: 0, file: "b.jpg" }];
    writeFileSync(join(take, "ch1", "frames", "a.jpg"), makeJpeg(320, 180, "#1d4ed8"));
    writeFileSync(join(take, "ch1", "manifest.json"), JSON.stringify(m1));
    writeFileSync(join(take, "ch2", "frames", "b.jpg"), makeJpeg(320, 180, "#047857"));
    writeFileSync(join(take, "ch2", "manifest.json"), JSON.stringify(m2));
    const takeJson: TakeManifest = {
      version: 1,
      name: "cached-chapters",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      config: cfg,
      chapters: [
        { name: "Intro", setup: false, status: "recorded", dir: "ch1" },
        { name: "Demo", setup: false, status: "recorded", dir: "ch2" },
      ],
    };
    writeFileSync(join(take, "take.json"), JSON.stringify(takeJson, null, 2));

    vi.stubEnv("SCREENPLAY_RENDERER", useRenderer);
    vi.stubEnv("SCREENPLAY_RENDER_CACHE", "");
    const r1 = await renderRecording({
      recordingDir: take,
      outFile: join(take, "chapters-1.mp4"),
      contactSheet: false,
      log: (m) => logs1.push(m),
    });
    dur1 = r1.durationMs;

    const r2 = await renderRecording({
      recordingDir: take,
      outFile: join(take, "chapters-2.mp4"),
      contactSheet: false,
      config: {
        edits: [{ chapter: 2, caption: "Updated demo chapter", at: 0.2, hold: 0.8 }],
      },
      log: (m) => logs2.push(m),
    });
    dur2 = r2.durationMs;
    if (hasFfprobe) {
      probe2 = ffprobe(r2.outFile);
      pts2 = checkPacketPts(r2.outFile);
    }
    vi.unstubAllEnvs();
  }, 60_000);

  it("caches each chapter independently and only re-renders the dirty chapter", () => {
    expect(logs1.some((l) => l.includes("0/2 segments hit, rendered 2"))).toBe(true);
    expect(logs2.some((l) => l.includes("1/2 segments hit, rendered 1"))).toBe(true);
    expect(dur2).toBeCloseTo(dur1, 0);
  });

  it.skipIf(!hasFfprobe)("produces a valid concatenated chapter MP4 with monotonic DTS", () => {
    expect(Number(probe2!.format.duration)).toBeCloseTo(3.0, 1);
    expect(pts2!.monotonic).toBe(true);
  });
});

describe("background cache path stability", () => {
  it("produces deterministic keys per CSS, width, and height", () => {
    const a = backgroundCachePath(root, "conic-gradient(red, blue)", 1280, 720);
    const b = backgroundCachePath(root, "conic-gradient(red, blue)", 1280, 720);
    const c = backgroundCachePath(root, "conic-gradient(red, blue)", 1920, 1080);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toContain(".render-cache/bg-");
  });
});

it("invalidates drawings on same-size, same-mtime asset replacements, including fonts and source frames", () => {
  const dir = join(root, "assets");
  const files = ["theme.ttf", "logo.png", "bg.png", "pip.mp4", "still.jpg", "gpu"].map((f) =>
    join(dir, f),
  );
  const [font, logo, bg, pipVideo, frame, gpu] = files;
  const write = (file: string, bytes: string) => {
    writeAtomicFile(file, bytes);
    utimesSync(file, 100, 100);
  };
  for (const file of files) write(file, "aaa");
  const m = manifest([], { config: { theme: { font } } });
  const { setup, instructions } = planRender(m, m.config);
  setup.logo = { path: logo, x: 0, y: 0, w: 1, h: 1, opacity: 1 };
  const key = () => {
    const memo = new Map<string, string>();
    const codecKey = outputCodecKey(m.config, "blood", gpu, memo);
    const input = {
      setup,
      instructions: [{ ...instructions[0], file: "still.jpg", pipVideo }],
      framesDir: dir,
      background: { image: bg },
      codecKey,
      memo,
    };
    const hash = segmentCacheKey(input);
    expect(memo.has(frame)).toBe(true);
    expect(segmentCacheKey(input)).toBe(hash);
    return hash;
  };
  const original = key();
  for (const file of files) {
    write(file, "bbb");
    expect(key(), file).not.toBe(original);
    write(file, "aaa");
  }
});

it("uses the CSS and geometry hash across background LRU touches", () => {
  const image = backgroundCachePath(root, "conic-gradient(red, blue)", 320, 180);
  writeAtomicFile(image, "raster");
  utimesSync(image, 100, 100);
  const key = backgroundKey({ image });
  touchCacheFile(image);
  expect(backgroundKey({ image })).toBe(key);
  expect(key).toBe(`raster:${image.split("bg-").at(-1)!.slice(0, -4)}`);
});

it.each(["skia", "blood-only"])(
  "isolates %s output and restores only matching full and partial sheets",
  async (renderer) => {
    vi.stubEnv("SCREENPLAY_RENDERER", renderer);
    vi.stubEnv("SCREENPLAY_RENDER_CACHE", "");
    if (renderer === "blood-only")
      vi.stubEnv("SCREENPLAY_GPU_BINARY", resolve("test/fixtures/fake-screenplay-gpu.mjs"));
    const dir = join(root, `masks-${renderer}`);
    const m = manifest(
      [
        { type: "redact", id: "r", t: 0, target: ".account", style: "solid" },
        { type: "track", id: "r", t: 0, rects: [{ x: 0, y: 0, width: 320, height: 180 }] },
        { type: "unredact", id: "r", t: 1800 },
      ],
      {
        duration: 6500,
        config: {
          viewport: { width: 320, height: 180 },
          output: { width: 320, height: 180, fps: 10 },
          frame: { padding: 0, shadow: false, borderRadius: 0 },
        },
      },
    );
    m.frames = [
      { file: "still.jpg", t: 0 },
      { file: "other.jpg", t: 2000 },
    ];
    writeAtomicFile(join(dir, "frames", "other.jpg"), makeJpeg(320, 180, "#555555"));
    writeAtomicFile(join(dir, "frames", "still.jpg"), makeJpeg(320, 180, "#000000"));
    writeAtomicFile(join(dir, "manifest.json"), JSON.stringify(m));
    const logs: string[] = [];
    const run = (reveal = false) =>
      renderRecording({
        recordingDir: dir,
        config: reveal ? { redact: false } : {},
        log: (line) => logs.push(line),
      });
    const { outFile, contactSheet } = await run();
    const sheet = contactSheet!;
    const cache = renderCacheDir(dir);
    const entries = (prefix: string) =>
      readdirSync(cache)
        .filter((f) => f.startsWith(prefix))
        .map((f) => join(cache, f));
    const cached = entries("full-")[0];
    const redactedVideo = readFileSync(outFile);
    const redactedSheet = readFileSync(sheet);
    const sheetEntry = entries("sheet-")[0];
    expect(statSync(outFile).ino).not.toBe(statSync(cached).ino);
    expect(statSync(sheet).ino).not.toBe(statSync(sheetEntry).ino);
    const oldInode = join(dir, "old.mp4");
    linkSync(outFile, oldInode);
    await run(true);
    expect(
      logs.some((l) => l.includes("2/3 segments hit")),
      logs.join("\n"),
    ).toBe(true);
    expect(statSync(outFile).ino).not.toBe(statSync(oldInode).ino);
    expect(readFileSync(oldInode).equals(redactedVideo)).toBe(true);
    expect(readFileSync(cached).equals(redactedVideo)).toBe(true);
    const exposed = readFileSync(sheet);
    expect(exposed.equals(redactedSheet)).toBe(false);
    // The white mark on the first frame is averaged into the dark page by the mask.
    const mark = (bytes: Buffer) => {
      const img = new Image();
      img.src = bytes;
      const ctx = createCanvas(1, 1).getContext("2d");
      ctx.drawImage(img, -80, -60);
      return ctx.getImageData(0, 0, 1, 1).data[0];
    };
    expect(mark(redactedSheet)).toBeLessThan(60);
    expect(mark(exposed)).toBeGreaterThan(220);
    const img = new Image();
    img.src = exposed;
    expect([img.width, img.height]).toEqual([1980, 942]);
    await run();
    expect(logs.some((l) => l.includes("Cache HIT (full)"))).toBe(true);
    expect(readFileSync(sheet).equals(redactedSheet)).toBe(true);
    expect(readFileSync(outFile).equals(redactedVideo)).toBe(true);
    rmSync(sheetEntry);
    writeFileSync(sheet, exposed);
    await run();
    expect(existsSync(sheetEntry)).toBe(true);
    expect(mark(readFileSync(sheet))).toBeLessThan(60);
    expect(readdirSync(dir).some((f) => f.startsWith(".out-") || f.endsWith(".part"))).toBe(false);
  },
);
