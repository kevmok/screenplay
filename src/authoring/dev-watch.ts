/**
 * `screenplay dev <scenario.ts>`: watches a scenario and every local helper in its import graph.
 * Distinguishes pure look/config/edit changes (fast `.render-cache` re-render + `preview-sheet`
 * refresh with no recapture) from step changes (re-record from the earliest changed step or
 * checkpoint), and prints exact source line + nearby steps on failure.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Effect } from "effect";
import { previewSheet } from "../compositor/preview-sheet.js";
import { render } from "../compositor/render.js";
import { failureText, messageOf, type RenderError } from "../errors.js";
import { blankNonCode, collectLocalImportGraph, importScenario } from "../load-scenario.js";
import { latestTake } from "../runner/chapters.js";
import { defaultOutDir, record } from "../runner/index.js";
import type { UserScenarioConfig } from "../types.js";

// ---------------------------------------------------------------------------
// Pure Diff Classification (unit-testable without browsers or watchers)
// ---------------------------------------------------------------------------

export interface ExtractedStepLine {
  /** 1-based index among extracted `s.<method>(...)` statements (ignoring mark/checkpoint). */
  stepIndex: number;
  /** 1-based line number in the entry scenario file. */
  line: number;
  /** Method name called on `s`, e.g. `"click"`, `"type"`, `"checkpoint"`. */
  method: string;
  /** Normalized statement text for diffing. */
  code: string;
  /** Checkpoint name when `method === "checkpoint"`. */
  checkpointName?: string;
}

export interface ScenarioSnapshot {
  entry: string;
  files: string[];
  configHash: string;
  stepsHash: string;
  helperHashes: Record<string, string>;
  steps: ExtractedStepLine[];
  rawEntrySource: string;
}

export type ChangeClassification =
  | { kind: "none" }
  | { kind: "look"; reason: string }
  | {
      kind: "steps";
      earliestStepIndex: number;
      earliestLine: number;
      checkpointName?: string;
      reason: string;
    };

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/**
 * Extract the `defineScenario(<config>, <run>)` config object text and body text heuristically
 * from TypeScript source so look-only edits can be separated from step edits without executing
 * the file.
 */
export function splitConfigAndBody(src: string): { configText: string; bodyText: string } {
  const code = blankNonCode(src);
  const callIdx = code.search(/\bdefineScenario\s*\(/);
  if (callIdx < 0) return { configText: "", bodyText: src };
  const openParen = code.indexOf("(", callIdx);
  if (openParen < 0) return { configText: "", bodyText: src };
  let i = openParen + 1;
  while (i < code.length && /\s/.test(code[i])) i++;
  if (code[i] !== "{") {
    return { configText: "", bodyText: src.slice(openParen) };
  }
  let depth = 0;
  let endBrace = -1;
  for (let j = i; j < code.length; j++) {
    if (code[j] === "{") depth++;
    else if (code[j] === "}") {
      depth--;
      if (depth === 0) {
        endBrace = j;
        break;
      }
    }
  }
  if (endBrace < 0) return { configText: "", bodyText: src };
  return {
    configText: src.slice(i, endBrace + 1),
    bodyText: src.slice(endBrace + 1),
  };
}

/** Extract normalized `s.<method>(...)` statements with their 1-based line numbers. */
export function extractStepLines(src: string): ExtractedStepLine[] {
  const code = blankNonCode(src);
  const rawLines = src.split("\n");
  const codeLines = code.split("\n");
  const steps: ExtractedStepLine[] = [];
  let visibleIdx = 0;

  for (let i = 0; i < codeLines.length; i++) {
    const match = /\bs\.(\w+)\s*\(/.exec(codeLines[i]);
    if (!match) continue;
    const method = match[1];
    // Collect statement until semicolon or matching line end.
    let stmt = rawLines[i].trim();
    let j = i;
    while (
      !stmt.includes(";") &&
      j + 1 < rawLines.length &&
      !/\bs\.\w+\s*\(/.test(codeLines[j + 1])
    ) {
      j++;
      stmt += " " + rawLines[j].trim();
    }
    const normalized = stmt.replace(/\s+/g, " ").trim();
    let checkpointName: string | undefined;
    if (method === "checkpoint") {
      const cpMatch = /s\.checkpoint\s*\(\s*["'`]([^"'`]+)["'`]/.exec(normalized);
      checkpointName = cpMatch?.[1];
    }
    if (method !== "mark" && method !== "checkpoint") visibleIdx++;
    steps.push({
      stepIndex: visibleIdx,
      line: i + 1,
      method,
      code: normalized,
      ...(checkpointName ? { checkpointName } : {}),
    });
  }
  return steps;
}

/** Hash normalized config object text (falling back to comment-stripped whitespace-normalized text). */
function hashConfigText(configText: string): string {
  const stripped = configText
    .replace(/\/\/[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .trim();
  return sha256(stripped);
}

/**
 * Snapshot a scenario and its resolved local import graph. When `loadedConfig` is provided,
 * its canonical JSON hash is used for accurate look-change detection.
 */
export function snapshotScenarioFiles(
  entryFile: string,
  loadedConfig?: UserScenarioConfig,
): ScenarioSnapshot {
  const entry = resolve(entryFile);
  const graph = collectLocalImportGraph(entry);
  const rawEntrySource = existsSync(entry) ? readFileSync(entry, "utf8") : "";
  const { configText, bodyText } = splitConfigAndBody(rawEntrySource);
  const configHash = loadedConfig
    ? sha256(canonicalJson(loadedConfig))
    : hashConfigText(configText);
  const steps = extractStepLines(rawEntrySource);
  const normalizedBody = bodyText
    .replace(/\/\/[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .trim();
  const helperHashes: Record<string, string> = {};
  for (const file of graph.files) {
    if (file === entry) continue;
    helperHashes[file] = existsSync(file) ? sha256(readFileSync(file, "utf8")) : "missing";
  }
  return {
    entry,
    files: graph.files,
    configHash,
    stepsHash: sha256(normalizedBody),
    helperHashes,
    steps,
    rawEntrySource,
  };
}

/**
 * Compare two scenario snapshots to decide whether to skip, do a fast look-only re-render,
 * or re-record from the earliest changed step or checkpoint.
 */
export function classifyScenarioChange(
  prev: ScenarioSnapshot,
  next: ScenarioSnapshot,
): ChangeClassification {
  const helperChanged = Object.keys({ ...prev.helperHashes, ...next.helperHashes }).find(
    (f) => prev.helperHashes[f] !== next.helperHashes[f],
  );
  if (helperChanged) {
    return {
      kind: "steps",
      earliestStepIndex: 1,
      earliestLine: 1,
      reason: `imported helper changed: ${basename(helperChanged)}`,
    };
  }
  if (prev.stepsHash !== next.stepsHash) {
    const maxLen = Math.max(prev.steps.length, next.steps.length);
    let diffAt = 0;
    while (diffAt < maxLen) {
      const a = prev.steps[diffAt];
      const b = next.steps[diffAt];
      if (!a || !b || a.code !== b.code) break;
      diffAt++;
    }
    const changed = next.steps[diffAt] ?? prev.steps[diffAt];
    // Nearest checkpoint strictly before the first changed step gives the safest resume point.
    let priorCheckpoint: ExtractedStepLine | undefined;
    for (let i = Math.min(diffAt - 1, next.steps.length - 1); i >= 0; i--) {
      if (next.steps[i].method === "checkpoint" && next.steps[i].checkpointName) {
        priorCheckpoint = next.steps[i];
        break;
      }
    }
    return {
      kind: "steps",
      earliestStepIndex: priorCheckpoint?.stepIndex ?? changed?.stepIndex ?? 1,
      earliestLine: changed?.line ?? 1,
      ...(priorCheckpoint?.checkpointName
        ? { checkpointName: priorCheckpoint.checkpointName }
        : {}),
      reason: changed
        ? `step ${changed.stepIndex} (line ${changed.line}) changed: ${changed.code.slice(0, 72)}`
        : "scenario body changed",
    };
  }
  if (prev.configHash !== next.configHash) {
    return {
      kind: "look",
      reason: "only config/look/edits changed; re-rendering without recapture",
    };
  }
  return { kind: "none" };
}

// ---------------------------------------------------------------------------
// Failure Context Formatting
// ---------------------------------------------------------------------------

/**
 * Format a scenario failure with the exact source line and surrounding steps so the author
 * can fix it immediately during `screenplay dev`.
 */
export function formatFailureContext(error: unknown, entryFile: string): string {
  const base = failureText(error);
  const absEntry = resolve(entryFile);
  const text = `${base}\n${messageOf(error)}`;
  const lineMatch =
    new RegExp(`${absEntry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(\\d+)`).exec(text) ??
    /line (\d+):/.exec(text);
  if (!lineMatch || !existsSync(absEntry)) return base;
  const lineNo = Number(lineMatch[1]);
  if (!Number.isSafeInteger(lineNo) || lineNo < 1) return base;
  const lines = readFileSync(absEntry, "utf8").split("\n");
  const start = Math.max(1, lineNo - 2);
  const end = Math.min(lines.length, lineNo + 2);
  const snippet: string[] = [`\nSource (${absEntry}:${lineNo}):`];
  for (let i = start; i <= end; i++) {
    const marker = i === lineNo ? ">" : " ";
    snippet.push(`  ${marker} ${String(i).padStart(4)} | ${lines[i - 1] ?? ""}`);
  }
  const steps = extractStepLines(lines.join("\n"));
  const nearby = steps.filter((s) => Math.abs(s.line - lineNo) <= 5).slice(0, 5);
  if (nearby.length) {
    snippet.push("Nearby steps:");
    for (const s of nearby) {
      snippet.push(`    step ${s.stepIndex} (line ${s.line}): ${s.code.slice(0, 80)}`);
    }
  }
  return `${base}\n${snippet.join("\n")}`;
}

// ---------------------------------------------------------------------------
// Watch Loop
// ---------------------------------------------------------------------------

export interface DevWatchOptions {
  scenarioFile: string;
  outDir?: string;
  config?: UserScenarioConfig;
  draft?: boolean;
  noRender?: boolean;
  session?: boolean;
  log?: (msg: string) => void;
  /** Optional AbortSignal to stop the watch loop cleanly (useful for tests/programmatic use). */
  signal?: AbortSignal;
}

/**
 * Watch a scenario and all its local imports. On save:
 * - pure look/config/edit changes run a fast cached re-render + `preview-sheet` refresh
 * - step changes re-record starting from the earliest changed step or checkpoint
 */
export const devWatch = Effect.fn("Authoring.devWatch")(function* (opts: DevWatchOptions) {
  const log = opts.log ?? ((m: string) => console.error(m));
  const entry = resolve(opts.scenarioFile);
  let snapshot = snapshotScenarioFiles(entry);
  let takeDir = opts.outDir
    ? resolve(opts.outDir)
    : (() => {
        const name = basename(entry).replace(/\.[^.]+$/, "");
        return latestTake(name) ?? resolve(defaultOutDir(entry, name));
      })();

  const rerenderFast = (configOverrides?: UserScenarioConfig) =>
    Effect.gen(function* () {
      if (opts.noRender || !existsSync(join(takeDir, "manifest.json"))) return;
      log(`Fast re-rendering -> ${takeDir}`);
      yield* render({
        recordingDir: takeDir,
        config: configOverrides,
        draft: opts.draft,
        contactSheet: false,
        log,
      });
      yield* previewSheet({
        recordingDir: takeDir,
        config: configOverrides,
      }).pipe(
        Effect.catchTag("RenderError", (e: RenderError) =>
          Effect.sync(() => void log(`Preview sheet failed: ${e.message}`)),
        ),
      );
      log(`Preview sheet refreshed -> ${join(takeDir, "preview-sheet.jpg")}`);
    });

  const runRecapture = (fromStep?: string | number) =>
    Effect.gen(function* () {
      const scenario = yield* importScenario(entry);
      const nextSnap = snapshotScenarioFiles(entry, scenario.config);
      log(
        fromStep !== undefined
          ? `Re-recording from ${typeof fromStep === "number" ? `step ${fromStep}` : `checkpoint "${fromStep}"`} -> ${takeDir}`
          : `Recording -> ${takeDir}`,
      );
      const rec = yield* record(scenario, {
        outDir: takeDir,
        config: opts.config,
        log,
        session: opts.session,
        scenarioFile: entry,
        ...(fromStep !== undefined ? { fromStep } : {}),
      });
      takeDir = rec.outDir;
      snapshot = nextSnap;
      yield* rerenderFast(opts.config);
    });

  // Initial pass
  yield* runRecapture().pipe(
    Effect.catch((e) => Effect.sync(() => void log(formatFailureContext(e, entry)))),
  );

  // Set up watcher loop inside its own scope so cleanup always runs and Scope doesn't leak.
  yield* Effect.scoped(
    Effect.gen(function* () {
      const watchers = new Map<string, FSWatcher>();
      let running = false;
      let queued = false;
      let debounceTimer: NodeJS.Timeout | undefined;
      let stopped = false;

      let onStop!: () => void;
      const done = new Promise<void>((resolveDone) => {
        onStop = resolveDone;
      });

      const syncWatchers = (files: readonly string[]) => {
        const wanted = new Set(files);
        for (const [f, w] of watchers) {
          if (!wanted.has(f)) {
            w.close();
            watchers.delete(f);
          }
        }
        for (const f of wanted) {
          if (watchers.has(f) || !existsSync(f)) continue;
          try {
            const w = watch(f, () => scheduleRebuild());
            watchers.set(f, w);
          } catch {
            // Ignore transient atomic-save rename races; the next sync attaches to the file.
          }
        }
      };

      const services = yield* Effect.context<Effect.Services<ReturnType<typeof rerenderFast>>>();

      const handleSave = () =>
        Effect.gen(function* () {
          if (stopped) return;
          const loaded = yield* importScenario(entry).pipe(Effect.result);
          if (loaded._tag === "Failure") {
            log(formatFailureContext(loaded.failure, entry));
            return;
          }
          const next = snapshotScenarioFiles(entry, loaded.success.config);
          syncWatchers(next.files);
          const diff = classifyScenarioChange(snapshot, next);
          if (diff.kind === "none") {
            snapshot = next;
            return;
          }
          if (diff.kind === "look") {
            log(diff.reason);
            const merged = { ...loaded.success.config, ...opts.config };
            yield* rerenderFast(merged).pipe(
              Effect.catch((e) => Effect.sync(() => void log(formatFailureContext(e, entry)))),
            );
            snapshot = next;
            return;
          }
          log(diff.reason);
          const resumeAt =
            diff.checkpointName ??
            (diff.earliestStepIndex > 1 ? diff.earliestStepIndex : undefined);
          yield* runRecapture(resumeAt).pipe(
            Effect.catch((e) => Effect.sync(() => void log(formatFailureContext(e, entry)))),
          );
        });

      const scheduleRebuild = () => {
        if (stopped) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          if (running) {
            queued = true;
            return;
          }
          running = true;
          void Effect.runPromiseWith(services)(handleSave()).finally(() => {
            running = false;
            if (queued && !stopped) {
              queued = false;
              scheduleRebuild();
            }
          });
        }, 120);
      };

      const cleanup = () => {
        stopped = true;
        if (debounceTimer) clearTimeout(debounceTimer);
        for (const w of watchers.values()) w.close();
        watchers.clear();
        onStop();
      };

      syncWatchers(snapshot.files);
      log(
        `Watching ${snapshot.files.length} file${snapshot.files.length === 1 ? "" : "s"} for changes (Ctrl-C to stop).`,
      );
      opts.signal?.addEventListener("abort", cleanup, { once: true });

      yield* Effect.addFinalizer(() => Effect.sync(cleanup));
      yield* Effect.promise(() => done);
    }),
  );
});
