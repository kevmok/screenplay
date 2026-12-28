/**
 * Verified self-healing selector repair (`screenplay heal <scenario.ts> [--apply]`).
 *
 * `screenplay record` and CI remain strictly fail-closed (no silent runtime healing).
 * When a scenario breaks on a missing target, `heal` ranks live inventory candidates combined
 * with the previous take's `layout.jsonl` snapshot (role match, fuzzy name similarity, anchor
 * match, and box IoU), refuses unsafe repairs (login/404/error pages, low confidence, ambiguous
 * ties), produces a unified diff, and with `--apply` replays the patched scenario to verify
 * before leaving the edit on disk.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { Effect } from "effect";
import { StepError, TargetNotFound, type NearMissCandidate, type PageKind } from "../errors.js";
import { findIn, readLayoutLog, type LayoutElement, type LayoutLog } from "../layout-log.js";
import { collectLocalImportGraph, importScenario } from "../load-scenario.js";
import { nameSimilarity } from "../resolver.js";
import { latestTake } from "../runner/chapters.js";
import { dryRun } from "../runner/index.js";
import type { UserScenarioConfig } from "../types.js";

// ---------------------------------------------------------------------------
// Types & Constants
// ---------------------------------------------------------------------------

export const DEFAULT_MIN_CONFIDENCE = 0.62;
export const DEFAULT_MIN_MARGIN = 0.12;

export interface BrokenTarget {
  role?: string;
  name?: string;
  text?: string;
  near?: string;
  within?: string;
  nth?: number;
}

export interface HealBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RankedCandidate {
  candidate: NearMissCandidate;
  roleScore: number;
  nameScore: number;
  anchorScore: number;
  iouScore: number;
  confidence: number;
  suggestedTarget: { role: string; name: string; near?: string } | { text: string; near?: string };
}

export type SafetyDecision =
  | { safe: true; winner: RankedCandidate; margin: number }
  | { safe: false; reason: string; top?: RankedCandidate; margin?: number };

export interface HealPatch {
  file: string;
  original: string;
  patched: string;
  diff: string;
  line: number;
}

export type HealResult =
  | { status: "healthy"; message: string }
  | {
      status: "refused";
      reason: string;
      pageKind?: PageKind;
      url?: string;
      brokenTarget?: BrokenTarget;
      candidates: RankedCandidate[];
    }
  | {
      status: "proposed";
      patch: HealPatch;
      winner: RankedCandidate;
      candidates: RankedCandidate[];
      margin: number;
    }
  | {
      status: "applied";
      patch: HealPatch;
      winner: RankedCandidate;
      candidates: RankedCandidate[];
      margin: number;
    };

// ---------------------------------------------------------------------------
// Box IoU & Candidate Ranking (Pure, unit-testable)
// ---------------------------------------------------------------------------

export function boxIoU(a: HealBox, b: HealBox): number {
  const ax1 = a.x + a.width;
  const ay1 = a.y + a.height;
  const bx1 = b.x + b.width;
  const by1 = b.y + b.height;
  const ix0 = Math.max(a.x, b.x);
  const iy0 = Math.max(a.y, b.y);
  const ix1 = Math.min(ax1, bx1);
  const iy1 = Math.min(ay1, by1);
  const iw = Math.max(0, ix1 - ix0);
  const ih = Math.max(0, iy1 - iy0);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const areaA = Math.max(0, a.width) * Math.max(0, a.height);
  const areaB = Math.max(0, b.width) * Math.max(0, b.height);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}

const CLICK_ROLES = new Set(["button", "link", "tab", "menuitem", "switch", "checkbox", "radio"]);
const INPUT_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);

function roleScoreOf(wanted: string | undefined, actual: string): number {
  if (!wanted) return 0.5;
  const w = wanted.toLowerCase();
  const a = actual.toLowerCase();
  if (w === a) return 1;
  if (CLICK_ROLES.has(w) && CLICK_ROLES.has(a)) return 0.45;
  if (INPUT_ROLES.has(w) && INPUT_ROLES.has(a)) return 0.45;
  return 0;
}

function anchorScoreOf(target: BrokenTarget, candidate: NearMissCandidate): number {
  let score = 0;
  let checks = 0;
  if (target.within) {
    checks++;
    const reg = (candidate.region ?? "").toLowerCase();
    const want = target.within.toLowerCase().replace(/^[#.]/, "");
    if (reg && (reg.includes(want) || want.includes(reg))) score += 1;
  }
  if (target.near) {
    checks++;
    const candText =
      `${candidate.near ?? ""} ${candidate.region ?? ""} ${candidate.name}`.toLowerCase();
    if (candText.includes(target.near.toLowerCase())) score += 1;
  }
  return checks > 0 ? score / checks : 0.5;
}

/** Find the previous bounding box of the broken target from a take's `layout.jsonl`. */
export function findPreviousBox(log: LayoutLog | null, target: BrokenTarget): HealBox | null {
  if (!log || !target.role || !target.name) return null;
  for (let i = log.snapshots.length - 1; i >= 0; i--) {
    const found: LayoutElement | null = findIn(log.snapshots[i], {
      role: target.role,
      name: target.name,
      ...(target.nth !== undefined ? { nth: target.nth } : {}),
    });
    if (found) return found.ink ?? found.box;
  }
  return null;
}

/**
 * Rank live inventory candidates against the broken target and optional previous layout box.
 */
export function rankHealCandidates(
  target: BrokenTarget,
  candidates: readonly NearMissCandidate[],
  previousBox?: HealBox | null,
): RankedCandidate[] {
  const wantedName = target.name ?? target.text ?? "";
  const hasBox = Boolean(previousBox && previousBox.width > 0 && previousBox.height > 0);
  const wRole = hasBox ? 0.25 : 0.3;
  const wName = hasBox ? 0.45 : 0.55;
  const wAnchor = hasBox ? 0.1 : 0.15;
  const wIou = hasBox ? 0.2 : 0;

  return candidates
    .map((candidate) => {
      const roleScore = roleScoreOf(target.role, candidate.role);
      const nameScore = wantedName ? nameSimilarity(wantedName, candidate.name) : 0;
      const anchorScore = anchorScoreOf(target, candidate);
      const iouScore =
        hasBox && previousBox && candidate.width > 0 && candidate.height > 0
          ? boxIoU(previousBox, {
              x: candidate.x,
              y: candidate.y,
              width: candidate.width,
              height: candidate.height,
            })
          : 0;
      const confidence = Number(
        (roleScore * wRole + nameScore * wName + anchorScore * wAnchor + iouScore * wIou).toFixed(
          4,
        ),
      );
      const suggestedTarget =
        target.text !== undefined && !target.role
          ? { text: candidate.name, ...(candidate.near ? { near: candidate.near } : {}) }
          : {
              role: candidate.role,
              name: candidate.name,
              ...(candidate.near ? { near: candidate.near } : {}),
            };
      return {
        candidate,
        roleScore: Number(roleScore.toFixed(4)),
        nameScore: Number(nameScore.toFixed(4)),
        anchorScore: Number(anchorScore.toFixed(4)),
        iouScore: Number(iouScore.toFixed(4)),
        confidence,
        suggestedTarget,
      };
    })
    .sort((a, b) => b.confidence - a.confidence);
}

// ---------------------------------------------------------------------------
// Safety Guardrails
// ---------------------------------------------------------------------------

/**
 * Refuse unsafe auto-repairs: login/404/error pages, empty candidate sets, low-confidence
 * matches, and ambiguous near-ties.
 */
export function evaluateHealSafety(
  ranked: readonly RankedCandidate[],
  opts: {
    pageKind?: PageKind;
    url?: string;
    minConfidence?: number;
    minMargin?: number;
  } = {},
): SafetyDecision {
  const minConfidence = opts.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const minMargin = opts.minMargin ?? DEFAULT_MIN_MARGIN;

  if (opts.pageKind === "login") {
    return {
      safe: false,
      reason: `Refusing to heal on a login page${opts.url ? ` (${opts.url})` : ""}: authenticate the scenario instead of rewriting selectors.`,
    };
  }
  if (opts.pageKind === "not_found") {
    return {
      safe: false,
      reason: `Refusing to heal on a 404 / not-found page${opts.url ? ` (${opts.url})` : ""}: fix the URL or route data instead.`,
    };
  }
  if (opts.pageKind === "error") {
    return {
      safe: false,
      reason: `Refusing to heal on an error page${opts.url ? ` (${opts.url})` : ""}: fix the application error before repairing selectors.`,
    };
  }
  if (!ranked.length) {
    return { safe: false, reason: "No candidate elements were found on the page." };
  }
  const top = ranked[0];
  if (top.confidence < minConfidence) {
    return {
      safe: false,
      reason: `Best candidate ${top.candidate.role} ${JSON.stringify(top.candidate.name)} has confidence ${top.confidence.toFixed(2)}, below threshold ${minConfidence.toFixed(2)}.`,
      top,
    };
  }
  const second = ranked[1];
  const margin = second ? Number((top.confidence - second.confidence).toFixed(4)) : 1;
  if (second && margin < minMargin) {
    return {
      safe: false,
      reason: `Top candidates are still ambiguous (${top.candidate.role} ${JSON.stringify(top.candidate.name)} at ${top.confidence.toFixed(2)} vs ${second.candidate.role} ${JSON.stringify(second.candidate.name)} at ${second.confidence.toFixed(2)}, margin ${margin.toFixed(2)} < ${minMargin.toFixed(2)}).`,
      top,
      margin,
    };
  }
  return { safe: true, winner: top, margin };
}

// ---------------------------------------------------------------------------
// Source Patching & Unified Diff
// ---------------------------------------------------------------------------

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replace a broken `{ role, name }` or `{ text }` object literal in TypeScript source.
 * Returns null if no exact literal occurrence matches.
 */
export function patchTargetInSource(
  source: string,
  broken: BrokenTarget,
  replacement: { role: string; name: string; near?: string } | { text: string; near?: string },
): { patched: string; line: number } | null {
  let pattern: RegExp | null = null;
  if (broken.role !== undefined && broken.name !== undefined) {
    const r = escapeRe(broken.role);
    const n = escapeRe(broken.name);
    pattern = new RegExp(
      `\\{\\s*role\\s*:\\s*(?:"${r}"|'${r}')\\s*,\\s*name\\s*:\\s*(?:"${n}"|'${n}')([^}]*)\\}`,
    );
  } else if (broken.text !== undefined) {
    const t = escapeRe(broken.text);
    pattern = new RegExp(`\\{\\s*text\\s*:\\s*(?:"${t}"|'${t}')([^}]*)\\}`);
  }
  if (!pattern) return null;
  const match = pattern.exec(source);
  if (!match) return null;

  const extra = match[1]?.trim() ?? "";
  const formatted =
    "role" in replacement
      ? `{ role: ${JSON.stringify(replacement.role)}, name: ${JSON.stringify(replacement.name)}${
          extra
            ? `, ${extra.replace(/^,\s*/, "")}`
            : replacement.near
              ? `, near: ${JSON.stringify(replacement.near)}`
              : ""
        } }`
      : `{ text: ${JSON.stringify(replacement.text)}${
          extra
            ? `, ${extra.replace(/^,\s*/, "")}`
            : replacement.near
              ? `, near: ${JSON.stringify(replacement.near)}`
              : ""
        } }`;

  const patched =
    source.slice(0, match.index) + formatted + source.slice(match.index + match[0].length);
  const line = source.slice(0, match.index).split("\n").length;
  return { patched, line };
}

/** Build a clean unified diff showing only changed lines with `context` lines around them. */
export function createUnifiedDiff(
  filePath: string,
  original: string,
  patched: string,
  context = 3,
): string {
  const oldLines = original.split("\n");
  const newLines = patched.split("\n");
  let firstDiff = -1;
  const maxLen = Math.max(oldLines.length, newLines.length);
  for (let i = 0; i < maxLen; i++) {
    if (oldLines[i] !== newLines[i]) {
      firstDiff = i;
      break;
    }
  }
  if (firstDiff < 0) return "";
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd > firstDiff && newEnd > firstDiff && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd--;
    newEnd--;
  }
  const startOld = Math.max(0, firstDiff - context);
  const startNew = startOld;
  const endOld = Math.min(oldLines.length - 1, oldEnd + context);
  const endNew = Math.min(newLines.length - 1, newEnd + context);
  const countOld = endOld - startOld + 1;
  const countNew = endNew - startNew + 1;

  const out: string[] = [
    `--- a/${basename(filePath)}`,
    `+++ b/${basename(filePath)}`,
    `@@ -${startOld + 1},${countOld} +${startNew + 1},${countNew} @@`,
  ];
  for (let i = startOld; i < firstDiff; i++) out.push(` ${oldLines[i]}`);
  for (let i = firstDiff; i <= oldEnd; i++) out.push(`-${oldLines[i]}`);
  for (let i = firstDiff; i <= newEnd; i++) out.push(`+${newLines[i]}`);
  for (let i = oldEnd + 1; i <= endOld; i++) out.push(` ${oldLines[i]}`);
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Verified Self-Healing Workflow
// ---------------------------------------------------------------------------

export interface HealOptions {
  scenarioFile: string;
  apply?: boolean;
  takeDir?: string;
  minConfidence?: number;
  minMargin?: number;
  config?: UserScenarioConfig;
  session?: boolean;
  log?: (msg: string) => void;
}

/**
 * Diagnose a broken scenario target, rank candidates using live inventory + previous take
 * `layout.jsonl`, refuse unsafe repairs, generate a unified diff, and with `--apply` verify
 * the patched scenario replays cleanly before keeping the edit on disk.
 */
export const healScenario = Effect.fn("Authoring.healScenario")(function* (opts: HealOptions) {
  const log = opts.log ?? (() => {});
  const entry = resolve(opts.scenarioFile);
  const scenario = yield* importScenario(entry);
  const name = scenario.config.name ?? basename(entry).replace(/\.[^.]+$/, "");
  const previousTakeDir = opts.takeDir ? resolve(opts.takeDir) : latestTake(name);
  const layoutLog = previousTakeDir
    ? yield* readLayoutLog(previousTakeDir).pipe(
        Effect.catchTag("RenderError", () => Effect.succeed(null)),
      )
    : null;

  // Probe the scenario fail-closed using fast dry-run to capture the real TargetNotFound.
  const tempDir = mkdtempSync(join(tmpdir(), "screenplay-heal-"));
  const dryRes = yield* dryRun(scenario, {
    outDir: tempDir,
    fast: true,
    config: { ...opts.config, dryRun: { contactSheet: false } },
    session: opts.session,
    log,
  }).pipe(Effect.ensuring(Effect.sync(() => rmSync(tempDir, { recursive: true, force: true }))));
  const errorText = dryRes.error;

  if (!errorText) {
    return {
      status: "healthy",
      message: `${entry} replayed cleanly; no selector repair needed.`,
    } satisfies HealResult;
  }

  // Run the scenario in a dry Session to obtain the structured TargetNotFound cause directly.
  const failure = yield* captureTargetNotFound(entry, opts);
  if (!failure) {
    return {
      status: "refused",
      reason: `Scenario failed for a reason other than a missing target: ${errorText}`,
      candidates: [],
    } satisfies HealResult;
  }

  const brokenTarget: BrokenTarget = failure.target ?? {};
  const previousBox = findPreviousBox(layoutLog, brokenTarget);
  const ranked = rankHealCandidates(brokenTarget, failure.candidates ?? [], previousBox);
  const decision = evaluateHealSafety(ranked, {
    pageKind: failure.pageKind,
    url: failure.url,
    minConfidence: opts.minConfidence,
    minMargin: opts.minMargin,
  });

  if (!decision.safe) {
    return {
      status: "refused",
      reason: decision.reason,
      pageKind: failure.pageKind,
      url: failure.url,
      brokenTarget,
      candidates: ranked.slice(0, 5),
    } satisfies HealResult;
  }

  const graph = collectLocalImportGraph(entry);
  let patch: HealPatch | null = null;
  for (const file of graph.files) {
    if (!existsSync(file)) continue;
    const original = readFileSync(file, "utf8");
    const hit = patchTargetInSource(original, brokenTarget, decision.winner.suggestedTarget);
    if (hit) {
      patch = {
        file,
        original,
        patched: hit.patched,
        line: hit.line,
        diff: createUnifiedDiff(file, original, hit.patched),
      };
      break;
    }
  }

  if (!patch) {
    return {
      status: "refused",
      reason: `Could not locate target literal ${JSON.stringify(brokenTarget)} in ${entry} or its local imports.`,
      pageKind: failure.pageKind,
      url: failure.url,
      brokenTarget,
      candidates: ranked.slice(0, 5),
    } satisfies HealResult;
  }

  if (!opts.apply) {
    return {
      status: "proposed",
      patch,
      winner: decision.winner,
      candidates: ranked.slice(0, 5),
      margin: decision.margin,
    } satisfies HealResult;
  }

  // Write candidate patch, verify clean replay, and roll back on any failure or interruption.
  const targetPatch = patch;
  writeFileSync(targetPatch.file, targetPatch.patched);
  const verifyDir = mkdtempSync(join(tmpdir(), "screenplay-heal-verify-"));
  const verified = yield* importScenario(entry).pipe(
    Effect.flatMap((reloaded) =>
      dryRun(reloaded, {
        outDir: verifyDir,
        fast: true,
        config: { ...opts.config, dryRun: { contactSheet: false } },
        session: opts.session,
        log,
      }),
    ),
    Effect.tapError(() => Effect.sync(() => writeFileSync(targetPatch.file, targetPatch.original))),
    Effect.onInterrupt(() =>
      Effect.sync(() => writeFileSync(targetPatch.file, targetPatch.original)),
    ),
    Effect.ensuring(Effect.sync(() => rmSync(verifyDir, { recursive: true, force: true }))),
  );

  if (verified.error) {
    writeFileSync(targetPatch.file, targetPatch.original);
    return {
      status: "refused",
      reason: `Candidate repair failed verification replay and was rolled back: ${verified.error}`,
      pageKind: failure.pageKind,
      url: failure.url,
      brokenTarget,
      candidates: ranked.slice(0, 5),
    } satisfies HealResult;
  }

  return {
    status: "applied",
    patch: targetPatch,
    winner: decision.winner,
    candidates: ranked.slice(0, 5),
    margin: decision.margin,
  } satisfies HealResult;
});

/** Run the scenario in a temporary fast browser session to capture the raw `TargetNotFound` error. */
const captureTargetNotFound = Effect.fnUntraced(function* (entry: string, opts: HealOptions) {
  const { acquireBrowser } = yield* Effect.promise(() => import("../browser.js"));
  const { resolveConfig } = yield* Effect.promise(() => import("../config.js"));
  const { Session } = yield* Effect.promise(() => import("../runner/session.js"));
  const scenario = yield* importScenario(entry);
  const cfg = resolveConfig(scenario.config, opts.config ?? {});
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const open = yield* acquireBrowser(cfg.browser, cfg.viewport, opts.log ?? (() => {}));
      const page =
        open.page ??
        open.context.pages()[0] ??
        (yield* Effect.promise(() => open.context.newPage()));
      const start = Date.now();
      const session = new Session(page, cfg, () => Date.now() - start, {
        dry: true,
        fast: true,
      });
      const result = yield* Effect.tryPromise({
        try: () => scenario.run(session),
        catch: (cause) =>
          cause instanceof TargetNotFound
            ? cause
            : cause instanceof StepError && cause.cause instanceof TargetNotFound
              ? cause.cause
              : null,
      }).pipe(Effect.result);
      if (result._tag === "Success") return null;
      return result.failure;
    }),
  );
});
