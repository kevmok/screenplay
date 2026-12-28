/**
 * Step checkpoints and prefix cache under `<take>/.capture-cache/`.
 *
 * A scenario can mark stable restore points with `s.checkpoint("logged-in", { restore })`, and
 * every visible step also tracks an implicit 1-based step index. `record --from-step <name|index>`
 * restores a matching checkpoint (prefix step hash + URL + storageState + optional `restore` hook)
 * or fast-replays the prefix off-camera without pacing sleeps, then records and stitches the suffix.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Option, Schema } from "effect";
import { writeAtomicFile } from "../compositor/cache.js";
import { FrameIndexEntry, RecordedEvent } from "../schema/manifest.js";
import type { FrameIndexEntry as FrameEntry, RecordedEvent as RecEvent } from "../types.js";

export const CHECKPOINT_CACHE_DIR = ".capture-cache";
export const CHECKPOINT_INDEX_FILE = "checkpoints.json";
export const CHECKPOINT_VERSION = 1;

export const CheckpointOverlaySnapshot = Schema.Struct({
  cursor: Schema.Struct({ x: Schema.Finite, y: Schema.Finite }),
  manualZoomActive: Schema.Boolean,
  recordingState: Schema.Literals(["idle", "recording", "paused", "stopped"]),
  lastUrl: Schema.String,
  stepIndex: Schema.Finite,
});
export type CheckpointOverlaySnapshot = typeof CheckpointOverlaySnapshot.Type;

export const CheckpointEntry = Schema.Struct({
  name: Schema.String,
  stepIndex: Schema.Finite,
  prefixHash: Schema.String,
  url: Schema.String,
  storageStateFile: Schema.String,
  storageStateHash: Schema.String,
  timeMs: Schema.Finite,
  frameIndex: Schema.Finite,
  eventIndex: Schema.Finite,
  overlay: CheckpointOverlaySnapshot,
  createdAt: Schema.String,
  note: Schema.optional(Schema.String),
});
export type CheckpointEntry = typeof CheckpointEntry.Type;

export const CheckpointStore = Schema.Struct({
  version: Schema.Literal(CHECKPOINT_VERSION),
  entries: Schema.mutable(Schema.Array(CheckpointEntry)),
});
export type CheckpointStore = typeof CheckpointStore.Type;

export const PrefixSnapshotData = Schema.Struct({
  version: Schema.Literal(CHECKPOINT_VERSION),
  checkpointName: Schema.String,
  stepIndex: Schema.Finite,
  timeMs: Schema.Finite,
  frames: Schema.mutable(Schema.Array(FrameIndexEntry)),
  events: Schema.mutable(Schema.Array(RecordedEvent)),
});
export type PrefixSnapshotData = typeof PrefixSnapshotData.Type;

const decodeStoreOption = Schema.decodeUnknownOption(Schema.fromJsonString(CheckpointStore));
const decodePrefixOption = Schema.decodeUnknownOption(Schema.fromJsonString(PrefixSnapshotData));

export function checkpointCacheDir(takeDir: string): string {
  return join(resolve(takeDir), CHECKPOINT_CACHE_DIR);
}

export function checkpointIndexPath(takeDir: string): string {
  return join(checkpointCacheDir(takeDir), CHECKPOINT_INDEX_FILE);
}

export function sanitizeCheckpointKey(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const digest = createHash("sha256").update(name).digest("hex").slice(0, 8);
  return `${cleaned || "step"}-${digest}`;
}

export interface PrefixStepRecord {
  name: string;
  detail?: string;
}

/** Deterministic SHA-256 hash of the steps executed up to and including a checkpoint. */
export function hashPrefixSteps(steps: readonly PrefixStepRecord[]): string {
  const hash = createHash("sha256");
  hash.update(`cp-v${CHECKPOINT_VERSION}\0`);
  for (const s of steps) {
    hash.update(s.name);
    hash.update("\0");
    hash.update(s.detail ?? "");
    hash.update("\n");
  }
  return hash.digest("hex");
}

/** Deterministic SHA-256 hash of a Playwright `storageState` object. */
export function hashStorageState(state: unknown): string {
  return createHash("sha256").update(canonicalJson(state)).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** Read the checkpoint store for a take directory. Returns an empty store if absent or corrupt. */
export function readCheckpointStore(takeDir: string): CheckpointStore {
  const path = checkpointIndexPath(takeDir);
  if (!existsSync(path)) return { version: CHECKPOINT_VERSION, entries: [] };
  try {
    const raw = readFileSync(path, "utf8");
    const decoded = decodeStoreOption(raw);
    if (Option.isSome(decoded)) return decoded.value;
    return { version: CHECKPOINT_VERSION, entries: [] };
  } catch {
    // Missing or unreadable cache metadata degrades cleanly to a fresh run/replay.
    return { version: CHECKPOINT_VERSION, entries: [] };
  }
}

/** Persist a checkpoint entry and its associated `storageState` atomically. */
export function writeCheckpointEntry(
  takeDir: string,
  entry: CheckpointEntry,
  storageState?: unknown,
): void {
  const dir = checkpointCacheDir(takeDir);
  mkdirSync(dir, { recursive: true });
  if (storageState !== undefined) {
    writeAtomicFile(join(dir, entry.storageStateFile), JSON.stringify(storageState));
  }
  const store = readCheckpointStore(takeDir);
  const existing = store.entries.findIndex(
    (e) => e.name === entry.name || (e.stepIndex === entry.stepIndex && e.name === entry.name),
  );
  if (existing >= 0) store.entries[existing] = entry;
  else store.entries.push(entry);
  store.entries.sort((a, b) => a.stepIndex - b.stepIndex || a.timeMs - b.timeMs);
  writeAtomicFile(checkpointIndexPath(takeDir), JSON.stringify(store, null, 2));
}

/** Save the prefix frames and events captured up to a checkpoint so `--from-step` can stitch them. */
export function savePrefixSnapshot(
  takeDir: string,
  framesDir: string,
  checkpoint: CheckpointEntry,
  frames: readonly FrameEntry[],
  events: readonly RecEvent[],
): void {
  const dir = checkpointCacheDir(takeDir);
  const key = sanitizeCheckpointKey(checkpoint.name);
  const savedFramesDir = join(dir, `frames-${key}`);
  rmSync(savedFramesDir, { recursive: true, force: true });
  mkdirSync(savedFramesDir, { recursive: true });
  const kept: FrameEntry[] = [];
  for (const frame of frames) {
    if (frame.t > checkpoint.timeMs) continue;
    const src = join(framesDir, frame.file);
    if (!existsSync(src)) continue;
    const destName = `pre-${frame.file}`;
    copyFileSync(src, join(savedFramesDir, destName));
    kept.push({ ...frame, file: destName });
  }
  const data: PrefixSnapshotData = {
    version: CHECKPOINT_VERSION,
    checkpointName: checkpoint.name,
    stepIndex: checkpoint.stepIndex,
    timeMs: checkpoint.timeMs,
    frames: kept,
    events: events.filter((e) => e.t <= checkpoint.timeMs) as PrefixSnapshotData["events"],
  };
  writeAtomicFile(join(dir, `prefix-${key}.json`), JSON.stringify(data));
}

/** Load a saved prefix snapshot and copy its frames into `targetFramesDir`. */
export function loadPrefixSnapshot(
  takeDir: string,
  checkpoint: CheckpointEntry,
  targetFramesDir?: string,
): PrefixSnapshotData | null {
  const dir = checkpointCacheDir(takeDir);
  const key = sanitizeCheckpointKey(checkpoint.name);
  const file = join(dir, `prefix-${key}.json`);
  if (!existsSync(file)) return null;
  try {
    const decoded = decodePrefixOption(readFileSync(file, "utf8"));
    if (Option.isNone(decoded)) return null;
    const snap = decoded.value;
    if (targetFramesDir) {
      const savedFramesDir = join(dir, `frames-${key}`);
      mkdirSync(targetFramesDir, { recursive: true });
      for (const frame of snap.frames) {
        const src = join(savedFramesDir, frame.file);
        if (existsSync(src)) copyFileSync(src, join(targetFramesDir, frame.file));
      }
    }
    return snap;
  } catch {
    // Missing or unreadable prefix snapshot forces fast-replay fallback.
    return null;
  }
}

/** Match a `--from-step <name|index>` selector against the saved checkpoints. */
export function findCheckpoint(
  store: CheckpointStore,
  target: string | number,
): CheckpointEntry | undefined {
  if (typeof target === "number") {
    return store.entries.find((e) => e.stepIndex === target);
  }
  const trimmed = target.trim();
  const byName = store.entries.find((e) => e.name === trimmed);
  if (byName) return byName;
  if (/^\d+$/.test(trimmed)) {
    const idx = Number(trimmed);
    return store.entries.find((e) => e.stepIndex === idx);
  }
  return undefined;
}

/** Check whether a saved checkpoint can be safely restored instead of replaying the prefix. */
export function canRestoreCheckpoint(
  entry: CheckpointEntry,
  opts: {
    storeDir: string;
    expectedPrefixHash?: string;
    expectedUrl?: string;
    expectedStorageStateHash?: string;
  },
): { ok: true } | { ok: false; reason: string } {
  const statePath = join(opts.storeDir, entry.storageStateFile);
  if (!existsSync(statePath)) {
    return { ok: false, reason: `saved storageState ${entry.storageStateFile} is missing` };
  }
  if (opts.expectedPrefixHash && entry.prefixHash !== opts.expectedPrefixHash) {
    return { ok: false, reason: "prefix steps changed since the checkpoint was saved" };
  }
  if (opts.expectedUrl && normalizeUrl(entry.url) !== normalizeUrl(opts.expectedUrl)) {
    return { ok: false, reason: `URL changed (${entry.url} -> ${opts.expectedUrl})` };
  }
  if (opts.expectedStorageStateHash && entry.storageStateHash !== opts.expectedStorageStateHash) {
    return { ok: false, reason: "storageState differs from the saved checkpoint" };
  }
  return { ok: true };
}

function normalizeUrl(url: string): string {
  return url.split("#")[0].replace(/\/$/, "");
}

/** Read a saved checkpoint storageState JSON file if present and valid JSON. */
export function readCheckpointStorageState(takeDir: string, entry: CheckpointEntry): unknown {
  const path = join(checkpointCacheDir(takeDir), entry.storageStateFile);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return null;
  }
}

/**
 * Check whether a step matches a `--from-step` target (either checkpoint name or 1-based index).
 */
export function matchesFromStep(
  target: string | number,
  stepIndex: number,
  checkpointName?: string,
): boolean {
  if (typeof target === "number") return stepIndex === target;
  const trimmed = target.trim();
  if (checkpointName && checkpointName === trimmed) return true;
  if (/^\d+$/.test(trimmed)) return stepIndex === Number(trimmed);
  return false;
}

/**
 * Stitch a cached prefix's frames and events with a freshly recorded suffix so timestamps
 * advance monotonically from the checkpoint boundary.
 */
export function stitchCaptureState(
  prefix: { frames: readonly FrameEntry[]; events: readonly RecEvent[]; timeMs: number },
  suffix: { frames: readonly FrameEntry[]; events: readonly RecEvent[]; duration: number },
): { frames: FrameEntry[]; events: RecEvent[]; duration: number } {
  const offset = Math.max(0, prefix.timeMs);
  const frames: FrameEntry[] = [
    ...prefix.frames.map((f) => ({ ...f })),
    ...suffix.frames.map((f) => ({ ...f, t: f.t + offset })),
  ].sort((a, b) => a.t - b.t || a.file.localeCompare(b.file));
  const events: RecEvent[] = [
    ...prefix.events.map((e) => ({ ...e })),
    ...suffix.events.map((e) => ({ ...e, t: e.t + offset })),
  ].sort((a, b) => a.t - b.t);
  return {
    frames,
    events,
    duration: offset + Math.max(0, suffix.duration),
  };
}
