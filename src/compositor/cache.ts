/**
 * Content-addressed incremental render cache stored in `<take>/.render-cache/`.
 *
 * Caches:
 * - Complex Chromium-rendered CSS backgrounds (`bg-<sha256>.png`)
 * - Silent per-chapter MP4 segments for cut-transition chaptered takes (`seg-<sha256>.mp4`)
 * - Silent ~2 s GOP-chunk MP4 segments for single-take MP4 renders >= 6 s (`seg-<sha256>.mp4`)
 * - Complete rendered MP4 files keyed by full-take + audio hash (`full-<sha256>.mp4`)
 *
 * Disabled when `SCREENPLAY_RENDER_CACHE=0` or during drafts (`draft: true`).
 * Writes are atomic (`.part` + `rename`) and pruned LRU to stay under `maxBytes` (default 256 MiB).
 */
import { createHash } from "node:crypto";
import {
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Effect } from "effect";
import { Ffmpeg } from "../ffmpeg.js";
import type { ScenarioConfig } from "../types.js";
import type { CompositorSetup, FrameInstruction } from "./draw.js";
import type { BackgroundSpec } from "./native-worker.js";

export const RENDERER_CACHE_VERSION = "v1";
export const DEFAULT_MAX_CACHE_BYTES = 256 * 1024 * 1024;
export const CHUNK_CACHE_MIN_SECONDS = 6;
export const CHUNK_SECONDS = 2;

export function isRenderCacheEnabled(draft = false): boolean {
  if (draft) return false;
  return process.env.SCREENPLAY_RENDER_CACHE !== "0";
}

export function renderCacheDir(takeDir: string): string {
  return join(resolve(takeDir), ".render-cache");
}

function sha256Hex(parts: ReadonlyArray<string>): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part);
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** Deterministic stat fingerprint for a file path (`size:mtimeMs`, or `missing`). */
export function fingerprintPath(filePath: string): string {
  const st = statSync(filePath, { throwIfNoEntry: false });
  if (!st) return `${filePath}:missing`;
  return `${filePath}:${st.size}:${Math.trunc(st.mtimeMs)}`;
}

/** Deterministic stat fingerprint for all frame files referenced by `instructions`. */
export function fingerprintFrames(
  framesDir: string,
  instructions: ReadonlyArray<FrameInstruction>,
): string {
  const seen = new Set<string>();
  const record = (file: string | undefined, abs = false) => {
    if (!file) return;
    seen.add(abs ? file : join(framesDir, file));
  };
  for (const instruction of instructions) {
    const f = instruction as FrameInstruction & { pipVideo?: string };
    record(f.file);
    record(f.pipFile, true);
    record(f.pipVideo, true);
    if (f.fade) {
      const from = f.fade.from as FrameInstruction & { pipVideo?: string };
      record(from.file);
      record(from.pipFile, true);
      record(from.pipVideo, true);
    }
  }
  const sorted = [...seen].sort();
  return sha256Hex(sorted.map(fingerprintPath));
}

export function backgroundCachePath(
  takeDir: string,
  css: string,
  width: number,
  height: number,
): string {
  const key = sha256Hex([RENDERER_CACHE_VERSION, "bg", String(width), String(height), css]);
  return join(renderCacheDir(takeDir), `bg-${key}.png`);
}

export function backgroundKey(background: BackgroundSpec): string {
  if ("css" in background) return `css:${background.css}`;
  return `img:${background.fit}:${fingerprintPath(background.image)}`;
}

export function outputCodecKey(
  cfg: ScenarioConfig,
  renderer: "blood" | "native",
  gpuBinary?: string | null,
): string {
  const { width, height, fps, format, codec, crf, encoder, lossless, motionBlur } = cfg.output;
  return JSON.stringify({
    v: RENDERER_CACHE_VERSION,
    renderer,
    gpu: renderer === "blood" && gpuBinary ? fingerprintPath(gpuBinary) : null,
    width,
    height,
    fps,
    format,
    codec,
    crf,
    encoder,
    lossless,
    motionBlur,
  });
}

function logoKey(setup: CompositorSetup): string | null {
  return setup.logo ? `${JSON.stringify(setup.logo)}:${fingerprintPath(setup.logo.path)}` : null;
}

export function segmentCacheKey(input: {
  setup: CompositorSetup;
  instructions: ReadonlyArray<FrameInstruction>;
  framesDir: string;
  background: BackgroundSpec;
  codecKey: string;
}): string {
  return sha256Hex([
    RENDERER_CACHE_VERSION,
    "seg",
    input.codecKey,
    backgroundKey(input.background),
    JSON.stringify({ ...input.setup, logo: logoKey(input.setup) }),
    JSON.stringify(input.instructions),
    fingerprintFrames(input.framesDir, input.instructions),
  ]);
}

export function segmentCachePath(takeDir: string, key: string): string {
  return join(renderCacheDir(takeDir), `seg-${key}.mp4`);
}

export function fullTakeCachePath(
  takeDir: string,
  segmentKey: string,
  audioFingerprint: string,
): string {
  const key = sha256Hex([RENDERER_CACHE_VERSION, "full", segmentKey, audioFingerprint]);
  return join(renderCacheDir(takeDir), `full-${key}.mp4`);
}

/** Touch a cache file's mtime so LRU eviction keeps recently used entries. */
export function touchCacheFile(filePath: string): void {
  try {
    const now = new Date();
    utimesSync(filePath, now, now);
  } catch {
    // Non-fatal if the entry was pruned concurrently.
  }
}

/** Copy with APFS clonefile (CoW) when supported, falling back to a regular copy. */
function cloneOrCopy(src: string, dest: string): void {
  try {
    copyFileSync(src, dest, constants.COPYFILE_FICLONE);
  } catch {
    copyFileSync(src, dest);
  }
}

/** Atomically write bytes/text to `dest` via a `.part` sibling and `rename`. */
export function writeAtomicFile(dest: string, data: Buffer | string): void {
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.part`;
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, dest);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Atomically populate a cache entry from `srcPath` (hardlink preferred, CoW copy fallback). */
export function storeCacheFile(dest: string, srcPath: string): void {
  if (!existsSync(srcPath)) return;
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.part`;
  try {
    try {
      linkSync(srcPath, tmp);
    } catch {
      cloneOrCopy(srcPath, tmp);
    }
    renameSync(tmp, dest);
    touchCacheFile(dest);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Restore a cached entry to `destPath` using CoW copy so later edits never mutate the cache. */
export function restoreCacheFile(cachePath: string, destPath: string): boolean {
  if (!existsSync(cachePath)) return false;
  mkdirSync(dirname(destPath), { recursive: true });
  const tmp = `${destPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.part`;
  try {
    cloneOrCopy(cachePath, tmp);
    renameSync(tmp, destPath);
    touchCacheFile(cachePath);
    return true;
  } catch {
    rmSync(tmp, { force: true });
    return false;
  }
}

/** Evict oldest cache entries until total size is at most `maxBytes`. Also removes stale `.part` files. */
export function pruneRenderCache(
  cacheDir: string,
  maxBytes: number = DEFAULT_MAX_CACHE_BYTES,
): { removed: number; remainingBytes: number } {
  if (!existsSync(cacheDir)) return { removed: 0, remainingBytes: 0 };
  const now = Date.now();
  const entries: { path: string; size: number; mtimeMs: number }[] = [];
  let removed = 0;
  for (const name of readdirSync(cacheDir)) {
    const path = join(cacheDir, name);
    const st = statSync(path, { throwIfNoEntry: false });
    if (!st || !st.isFile()) continue;
    if (name.endsWith(".part")) {
      if (now - st.mtimeMs > 60_000) {
        rmSync(path, { force: true });
        removed++;
      }
      continue;
    }
    entries.push({ path, size: st.size, mtimeMs: st.mtimeMs });
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let remainingBytes = 0;
  for (const entry of entries) {
    if (remainingBytes + entry.size <= maxBytes) {
      remainingBytes += entry.size;
    } else {
      rmSync(entry.path, { force: true });
      removed++;
    }
  }
  return { removed, remainingBytes };
}

export interface FrameChunk {
  index: number;
  startFrame: number;
  endFrame: number;
  instructions: FrameInstruction[];
}

/**
 * Partition single-take instructions into ~`chunkSeconds` chunks for incremental MP4 caching.
 * Merges a tiny trailing sliver (< half a chunk) into the previous chunk.
 */
export function partitionChunks(
  instructions: ReadonlyArray<FrameInstruction>,
  fps: number,
  chunkSeconds: number = CHUNK_SECONDS,
): FrameChunk[] {
  const chunkFrames = Math.max(1, Math.round(fps * chunkSeconds));
  const chunks: FrameChunk[] = [];
  for (let start = 0; start < instructions.length; start += chunkFrames) {
    const end = Math.min(instructions.length, start + chunkFrames);
    if (chunks.length > 0 && end - start < chunkFrames / 2 && end === instructions.length) {
      const prev = chunks[chunks.length - 1];
      prev.endFrame = end;
      prev.instructions = instructions.slice(prev.startFrame, end);
    } else {
      chunks.push({
        index: chunks.length,
        startFrame: start,
        endFrame: end,
        instructions: instructions.slice(start, end),
      });
    }
  }
  return chunks;
}

/**
 * Stream-copy concatenate MP4 segments in order, optionally muxing a pre-mixed audio file
 * in the exact same FFmpeg pass.
 */
export const concatMp4Segments = Effect.fnUntraced(function* (opts: {
  segments: ReadonlyArray<string>;
  outFile: string;
  segDir: string;
  audioFile?: string;
  durationSec?: number;
  fastStart?: boolean;
}) {
  const { segments, outFile, segDir, audioFile, durationSec, fastStart = true } = opts;
  mkdirSync(segDir, { recursive: true });
  mkdirSync(dirname(outFile), { recursive: true });
  const listFile = join(segDir, `concat-${process.pid}-${Date.now()}.txt`);
  const escape = (p: string) => resolve(p).replace(/'/g, "'\\''");
  writeFileSync(listFile, segments.map((s) => `file '${escape(s)}'`).join("\n") + "\n");
  try {
    const args: string[] = ["-f", "concat", "-safe", "0", "-i", listFile];
    if (audioFile) {
      args.push(
        "-i",
        audioFile,
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
      );
      if (durationSec !== undefined) args.push("-t", durationSec.toFixed(3));
    } else {
      args.push("-c", "copy");
    }
    if (fastStart) args.push("-movflags", "+faststart");
    args.push(outFile);
    yield* (yield* Ffmpeg).run(args);
  } finally {
    rmSync(listFile, { force: true });
  }
});
