/**
 * Promote saved preview `renderConfig` overrides (`frame`, `theme`, `captions`, `edits`) back into
 * the source `defineScenario({ ... })` config object in a `.ts` file.
 *
 * Uses a span-preserving JS/TS lexer and balanced object-literal parser (zero runtime dependency
 * on `typescript`) so unrelated keys, comments, blank lines, and formatting survive untouched.
 * Returns a unified diff preview by default; writes atomically only when `apply: true`.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Effect, Predicate } from "effect";
import { RenderError, ScenarioLoadError, messageOf } from "../errors.js";
import { decodeManifest } from "../schema/manifest.js";
import { readTake } from "../schema/take.js";
import type { UserScenarioConfig } from "../types.js";

const PROMOTABLE_KEYS = ["frame", "theme", "captions", "edits"] as const;
type PromotableKey = (typeof PROMOTABLE_KEYS)[number];

export interface PromoteEditsOptions {
  takeDir: string;
  scenarioFile: string;
  apply?: boolean;
}

export interface PromoteEditsResult {
  takeDir: string;
  file: string;
  changedKeys: string[];
  hasChanges: boolean;
  applied: boolean;
  original: string;
  patched: string;
  diff: string;
}

interface TextEdit {
  start: number;
  end: number;
  text: string;
}

interface PropEntry {
  key: string;
  keyStart: number;
  keyEnd: number;
  valStart: number;
  valEnd: number;
  entryStart: number;
  entryEnd: number;
  hasTrailingComma: boolean;
}

interface ObjectSpan {
  openBrace: number;
  closeBrace: number;
  props: PropEntry[];
}

// ---------------------------------------------------------------------------
// Span-preserving JS/TS scanner & object-literal parser
// ---------------------------------------------------------------------------

function skipWsAndComments(src: string, pos: number): number {
  const n = src.length;
  let i = pos;
  while (i < n) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      i = Math.min(n, i + 2);
      continue;
    }
    break;
  }
  return i;
}

function skipString(src: string, pos: number): number {
  const quote = src[pos];
  const n = src.length;
  let i = pos + 1;
  while (i < n) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (quote === "`" && ch === "$" && src[i + 1] === "{") {
      i = skipBalanced(src, i + 1, "{", "}");
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return n;
}

function skipBalanced(src: string, pos: number, open: string, close: string): number {
  const n = src.length;
  let depth = 0;
  let i = pos;
  while (i < n) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipString(src, i);
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      i = Math.min(n, i + 2);
      continue;
    }
    if (ch === open) {
      depth += 1;
    } else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return n;
}

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || ch === "_" || ch === "$";
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return isIdentStart(ch) || (c >= 48 && c <= 57);
}

function readIdent(src: string, pos: number): { name: string; end: number } | undefined {
  if (pos >= src.length || !isIdentStart(src[pos])) return undefined;
  let i = pos + 1;
  while (i < src.length && isIdentPart(src[i])) i += 1;
  return { name: src.slice(pos, i), end: i };
}

function parseObjectLiteral(src: string, openBrace: number): ObjectSpan | undefined {
  if (src[openBrace] !== "{") return undefined;
  const closeBrace = skipBalanced(src, openBrace, "{", "}") - 1;
  if (closeBrace < openBrace || src[closeBrace] !== "}") return undefined;

  const props: PropEntry[] = [];
  let i = skipWsAndComments(src, openBrace + 1);
  while (i < closeBrace) {
    // Skip spread entries (`...base`) safely without treating them as named keys.
    if (src.startsWith("...", i)) {
      let end = i + 3;
      while (end < closeBrace) {
        const ch = src[end];
        if (ch === "'" || ch === '"' || ch === "`") {
          end = skipString(src, end);
          continue;
        }
        if (ch === "{") {
          end = skipBalanced(src, end, "{", "}");
          continue;
        }
        if (ch === "[") {
          end = skipBalanced(src, end, "[", "]");
          continue;
        }
        if (ch === "(") {
          end = skipBalanced(src, end, "(", ")");
          continue;
        }
        if (ch === ",") {
          end += 1;
          break;
        }
        end += 1;
      }
      i = skipWsAndComments(src, end);
      continue;
    }

    const entryStart = i;
    let key: string;
    let keyStart = i;
    let keyEnd = i;
    if (src[i] === "'" || src[i] === '"') {
      const end = skipString(src, i);
      key = src.slice(i + 1, end - 1);
      keyEnd = end;
      i = skipWsAndComments(src, end);
    } else {
      const id = readIdent(src, i);
      if (!id) break;
      key = id.name;
      keyEnd = id.end;
      i = skipWsAndComments(src, id.end);
    }

    // Handle shorthand property `{ foo, }` or method syntax (`foo() {}`) gracefully.
    if (src[i] !== ":") {
      let end = i;
      if (src[i] === "(") {
        end = skipBalanced(src, i, "(", ")");
        end = skipWsAndComments(src, end);
        if (src[end] === "{") end = skipBalanced(src, end, "{", "}");
      }
      while (end < closeBrace && src[end] !== ",") end += 1;
      i = skipWsAndComments(src, end + (src[end] === "," ? 1 : 0));
      continue;
    }

    const valStart = skipWsAndComments(src, i + 1);
    let valEnd = valStart;
    while (valEnd < closeBrace) {
      const ch = src[valEnd];
      if (ch === "'" || ch === '"' || ch === "`") {
        valEnd = skipString(src, valEnd);
        continue;
      }
      if (ch === "/" && src[valEnd + 1] === "/") {
        valEnd += 2;
        while (valEnd < closeBrace && src[valEnd] !== "\n") valEnd += 1;
        continue;
      }
      if (ch === "/" && src[valEnd + 1] === "*") {
        valEnd += 2;
        while (valEnd < closeBrace && !(src[valEnd] === "*" && src[valEnd + 1] === "/"))
          valEnd += 1;
        valEnd = Math.min(closeBrace, valEnd + 2);
        continue;
      }
      if (ch === "{") {
        valEnd = skipBalanced(src, valEnd, "{", "}");
        continue;
      }
      if (ch === "[") {
        valEnd = skipBalanced(src, valEnd, "[", "]");
        continue;
      }
      if (ch === "(") {
        valEnd = skipBalanced(src, valEnd, "(", ")");
        continue;
      }
      if (ch === ",") break;
      valEnd += 1;
    }

    // Trim trailing whitespace/comments off valEnd so replacement preserves comments on the line.
    let trimmedEnd = valEnd;
    while (trimmedEnd > valStart) {
      const prev = src[trimmedEnd - 1];
      if (prev === " " || prev === "\t" || prev === "\r" || prev === "\n") {
        trimmedEnd -= 1;
      } else {
        break;
      }
    }

    const hasTrailingComma = valEnd < closeBrace && src[valEnd] === ",";
    const entryEnd = hasTrailingComma ? valEnd + 1 : valEnd;
    props.push({
      key,
      keyStart,
      keyEnd,
      valStart,
      valEnd: trimmedEnd,
      entryStart,
      entryEnd,
      hasTrailingComma,
    });
    i = skipWsAndComments(src, entryEnd);
  }

  return { openBrace, closeBrace, props };
}

/** Locate the config object literal passed as the first argument to `defineScenario({ ... })`. */
export function findDefineScenarioConfigSpan(src: string): ObjectSpan | undefined {
  const n = src.length;
  let i = 0;
  while (i < n) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipString(src, i);
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      i = Math.min(n, i + 2);
      continue;
    }
    if (isIdentStart(ch)) {
      const id = readIdent(src, i);
      if (id?.name === "defineScenario") {
        const afterName = skipWsAndComments(src, id.end);
        // Avoid matching member accesses like `obj.defineScenario(...)`.
        const prevIdx = i > 0 ? i - 1 : -1;
        const isMember = prevIdx >= 0 && src[prevIdx] === ".";
        if (!isMember && src[afterName] === "(") {
          const argStart = skipWsAndComments(src, afterName + 1);
          if (src[argStart] === "{") return parseObjectLiteral(src, argStart);
        }
      }
      i = id ? id.end : i + 1;
      continue;
    }
    i += 1;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Formatting & Minimal Merge Patching
// ---------------------------------------------------------------------------

function lineIndentAt(src: string, pos: number): string {
  let lineStart = pos;
  while (lineStart > 0 && src[lineStart - 1] !== "\n") lineStart -= 1;
  let i = lineStart;
  while (i < src.length && (src[i] === " " || src[i] === "\t")) i += 1;
  return src.slice(lineStart, i);
}

function childIndentOf(src: string, obj: ObjectSpan): string {
  if (obj.props.length > 0) return lineIndentAt(src, obj.props[0].entryStart);
  return `${lineIndentAt(src, obj.openBrace)}  `;
}

function formatKey(key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
}

function formatValue(val: unknown, indent: string, unit = "  "): string {
  if (val === null) return "null";
  if (typeof val === "string") return JSON.stringify(val);
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (Array.isArray(val)) {
    if (val.length === 0) return "[]";
    const inner = indent + unit;
    const allPrimitive = val.every(
      (item) =>
        item === null ||
        typeof item === "number" ||
        typeof item === "boolean" ||
        (typeof item === "string" && item.length <= 32),
    );
    if (allPrimitive && val.length <= 6) {
      return `[${val.map((item) => formatValue(item, inner, unit)).join(", ")}]`;
    }
    const items = val.map((item) => `${inner}${formatValue(item, inner, unit)},`).join("\n");
    return `[\n${items}\n${indent}]`;
  }
  if (Predicate.isObject(val)) {
    const entries = Object.entries(val).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return "{}";
    const inner = indent + unit;
    const allShort =
      entries.length <= 4 &&
      entries.every(
        ([, v]) =>
          v === null ||
          typeof v === "number" ||
          typeof v === "boolean" ||
          (typeof v === "string" && v.length <= 24),
      );
    if (allShort) {
      const flat = entries
        .map(([k, v]) => `${formatKey(k)}: ${formatValue(v, inner, unit)}`)
        .join(", ");
      if (flat.length <= 72) return `{ ${flat} }`;
    }
    const body = entries
      .map(([k, v]) => `${inner}${formatKey(k)}: ${formatValue(v, inner, unit)},`)
      .join("\n");
    return `{\n${body}\n${indent}}`;
  }
  return JSON.stringify(val);
}

/** Try evaluating a literal JS/TS value expression to JSON so unchanged values don't churn diffs. */
function tryParseLiteral(raw: string): { ok: true; value: unknown } | { ok: false } {
  const s = raw.trim();
  if (s === "true") return { ok: true, value: true };
  if (s === "false") return { ok: true, value: false };
  if (s === "null") return { ok: true, value: null };
  if (/^-?\d+(\.\d+)?$/.test(s)) return { ok: true, value: Number(s) };
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return { ok: true, value: JSON.parse(s) as unknown };
    } catch {
      return { ok: false };
    }
  }
  if (s.startsWith("'") && s.endsWith("'")) {
    const inner = s.slice(1, -1).replace(/\\'/g, "'").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    try {
      return { ok: true, value: JSON.parse(`"${inner}"`) as unknown };
    } catch {
      return { ok: false };
    }
  }
  return { ok: false };
}

function sameScalar(raw: string, next: unknown): boolean {
  const parsed = tryParseLiteral(raw);
  return parsed.ok && Object.is(parsed.value, next);
}

function sameJsonValue(raw: string, next: unknown): boolean {
  const parsed = tryParseLiteral(raw);
  if (parsed.ok) return JSON.stringify(parsed.value) === JSON.stringify(next);
  try {
    // Allow simple JSON arrays/objects with unquoted keys normalized only when strictly JSON.
    const asJson: unknown = JSON.parse(raw);
    return JSON.stringify(asJson) === JSON.stringify(next);
  } catch {
    // Source expression contains comments, trailing commas, or unquoted keys — compare conservatively.
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Predicate.isObject(value) && !Array.isArray(value);
}

function collectObjectMergeEdits(
  src: string,
  obj: ObjectSpan,
  updates: Record<string, unknown>,
  pathPrefix: string,
  edits: TextEdit[],
  changedKeys: string[],
): void {
  const isMultiline = src.slice(obj.openBrace, obj.closeBrace + 1).includes("\n");
  const childIndent = childIndentOf(src, obj);
  const closeIndent = lineIndentAt(src, obj.closeBrace);
  const additions: [string, unknown][] = [];

  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) continue;
    const fullPath = pathPrefix ? `${pathPrefix}.${key}` : key;
    const existing = obj.props.find((p) => p.key === key);
    if (!existing) {
      additions.push([key, value]);
      changedKeys.push(fullPath);
      continue;
    }

    const rawVal = src.slice(existing.valStart, existing.valEnd);
    if (isPlainRecord(value) && rawVal.startsWith("{")) {
      const nested = parseObjectLiteral(src, existing.valStart);
      if (nested) {
        collectObjectMergeEdits(src, nested, value, fullPath, edits, changedKeys);
        continue;
      }
    }

    if (Array.isArray(value)) {
      if (sameJsonValue(rawVal, value)) continue;
    } else if (sameScalar(rawVal, value)) {
      continue;
    }

    const propIndent = lineIndentAt(src, existing.entryStart);
    edits.push({
      start: existing.valStart,
      end: existing.valEnd,
      text: formatValue(value, propIndent),
    });
    changedKeys.push(fullPath);
  }

  if (additions.length === 0) return;

  if (!isMultiline) {
    const formatted = additions
      .map(([k, v]) => `${formatKey(k)}: ${formatValue(v, closeIndent)}`)
      .join(", ");
    if (obj.props.length === 0) {
      edits.push({ start: obj.openBrace + 1, end: obj.closeBrace, text: ` ${formatted} ` });
    } else {
      const last = obj.props[obj.props.length - 1];
      const prefix = last.hasTrailingComma ? " " : ", ";
      edits.push({ start: last.entryEnd, end: last.entryEnd, text: `${prefix}${formatted}` });
    }
    return;
  }

  const lines = additions
    .map(([k, v]) => `${childIndent}${formatKey(k)}: ${formatValue(v, childIndent)},`)
    .join("\n");

  if (obj.props.length === 0) {
    edits.push({
      start: obj.openBrace + 1,
      end: obj.closeBrace,
      text: `\n${lines}\n${closeIndent}`,
    });
    return;
  }

  const last = obj.props[obj.props.length - 1];
  if (!last.hasTrailingComma) {
    edits.push({ start: last.valEnd, end: last.valEnd, text: "," });
  }
  edits.push({
    start: obj.closeBrace,
    end: obj.closeBrace,
    text: `${src[obj.closeBrace - 1] === "\n" ? "" : "\n"}${lines}\n${closeIndent}`,
  });
}

function applyTextEdits(src: string, edits: TextEdit[]): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = src;
  for (const e of sorted) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Unified diff generator
// ---------------------------------------------------------------------------

/** Compute a clean unified diff with 3 lines of context between `original` and `patched`. */
export function buildUnifiedDiff(
  fileName: string,
  original: string,
  patched: string,
  context = 3,
): string {
  if (original === patched) return "";
  const a = original.replace(/\r\n/g, "\n").split("\n");
  const b = patched.replace(/\r\n/g, "\n").split("\n");
  const m = a.length;
  const n = b.length;

  // Trim shared prefix/suffix to keep diff fast and focused.
  let prefix = 0;
  while (prefix < m && prefix < n && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < m - prefix && suffix < n - prefix && a[m - 1 - suffix] === b[n - 1 - suffix]) {
    suffix += 1;
  }

  const aMid = a.slice(prefix, m - suffix);
  const bMid = b.slice(prefix, n - suffix);

  // Build LCS table on the changed middle region (bounded cleanly for typical scenario files).
  const lm = aMid.length;
  const ln = bMid.length;
  const ops: { kind: " " | "-" | "+"; line: string }[] = [];
  for (let i = 0; i < prefix; i += 1) ops.push({ kind: " ", line: a[i] });

  if (lm * ln <= 250_000) {
    const dp: Int32Array[] = Array.from({ length: lm + 1 }, () => new Int32Array(ln + 1));
    for (let i = lm - 1; i >= 0; i -= 1) {
      for (let j = ln - 1; j >= 0; j -= 1) {
        dp[i][j] =
          aMid[i] === bMid[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < lm && j < ln) {
      if (aMid[i] === bMid[j]) {
        ops.push({ kind: " ", line: aMid[i] });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ kind: "-", line: aMid[i] });
        i += 1;
      } else {
        ops.push({ kind: "+", line: bMid[j] });
        j += 1;
      }
    }
    while (i < lm) ops.push({ kind: "-", line: aMid[i++] });
    while (j < ln) ops.push({ kind: "+", line: bMid[j++] });
  } else {
    for (const line of aMid) ops.push({ kind: "-", line });
    for (const line of bMid) ops.push({ kind: "+", line });
  }

  for (let i = m - suffix; i < m; i += 1) ops.push({ kind: " ", line: a[i] });

  const changedIndices = ops
    .map((op, idx) => (op.kind === " " ? -1 : idx))
    .filter((idx) => idx >= 0);
  if (changedIndices.length === 0) return "";

  const hunks: string[] = [`--- a/${fileName}`, `+++ b/${fileName}`];
  let idx = 0;
  while (idx < changedIndices.length) {
    const start = Math.max(0, changedIndices[idx] - context);
    let end = Math.min(ops.length - 1, changedIndices[idx] + context);
    while (idx + 1 < changedIndices.length && changedIndices[idx + 1] - context <= end + 1) {
      idx += 1;
      end = Math.min(ops.length - 1, changedIndices[idx] + context);
    }

    let oldStart = 1;
    let newStart = 1;
    for (let k = 0; k < start; k += 1) {
      if (ops[k].kind !== "+") oldStart += 1;
      if (ops[k].kind !== "-") newStart += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let k = start; k <= end; k += 1) {
      const op = ops[k];
      if (op.kind !== "+") oldCount += 1;
      if (op.kind !== "-") newCount += 1;
      body.push(`${op.kind}${op.line}`);
    }
    hunks.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    hunks.push(...body);
    idx += 1;
  }
  return `${hunks.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Public API (Effect + Promise facade)
// ---------------------------------------------------------------------------

/** Pick only the promotable sections (`frame`, `theme`, `captions`, `edits`) from saved `renderConfig`. */
export function extractPromotableRenderConfig(
  renderConfig: UserScenarioConfig | undefined,
): Partial<Record<PromotableKey, unknown>> {
  if (!renderConfig) return {};
  const out: Partial<Record<PromotableKey, unknown>> = {};
  for (const key of PROMOTABLE_KEYS) {
    const val = renderConfig[key];
    if (val === undefined) continue;
    if (Array.isArray(val) || (Predicate.isObject(val) && Object.keys(val).length > 0)) {
      out[key] = val;
    }
  }
  return out;
}

/** Merge `updates` into `scenarioSource` around `defineScenario({ ... })`, preserving formatting/comments. */
export function patchScenarioSource(
  scenarioSource: string,
  fileName: string,
  updates: Partial<Record<PromotableKey, unknown>>,
): { patched: string; diff: string; changedKeys: string[] } | undefined {
  const span = findDefineScenarioConfigSpan(scenarioSource);
  if (!span) return undefined;

  const edits: TextEdit[] = [];
  const changedKeys: string[] = [];
  collectObjectMergeEdits(scenarioSource, span, updates, "", edits, changedKeys);
  if (edits.length === 0) {
    return { patched: scenarioSource, diff: "", changedKeys: [] };
  }
  const patched = applyTextEdits(scenarioSource, edits);
  const diff = buildUnifiedDiff(fileName, scenarioSource, patched);
  return { patched, diff, changedKeys };
}

const readSavedRenderConfig = Effect.fnUntraced(function* (takeDir: string) {
  const take = yield* readTake(takeDir);
  if (take) return take.renderConfig;
  const manifestPath = join(takeDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    return yield* new RenderError({
      recording: takeDir,
      message: `No manifest.json or take.json found in ${takeDir}.`,
    });
  }
  const raw = yield* Effect.try({
    try: (): unknown => JSON.parse(readFileSync(manifestPath, "utf8")),
    catch: (cause) =>
      new RenderError({
        recording: takeDir,
        message: `${manifestPath} is not valid JSON: ${messageOf(cause)}`,
        cause,
      }),
  });
  const manifest = yield* decodeManifest(raw, manifestPath);
  return manifest.renderConfig;
});

/** Effect program promoting saved `renderConfig` from `takeDir` into `scenarioFile`. */
export const promoteEdits = Effect.fn("promoteEdits")(function* (
  opts: PromoteEditsOptions,
): Effect.fn.Return<PromoteEditsResult, RenderError | ScenarioLoadError> {
  const takeDir = resolve(opts.takeDir);
  const file = resolve(opts.scenarioFile);
  if (!existsSync(file)) {
    return yield* new ScenarioLoadError({
      file,
      message: `Scenario file not found: ${file}`,
    });
  }

  const renderConfig = yield* readSavedRenderConfig(takeDir);
  const updates = extractPromotableRenderConfig(renderConfig);
  const original = yield* Effect.try({
    try: () => readFileSync(file, "utf8"),
    catch: (cause) =>
      new ScenarioLoadError({
        file,
        message: `Could not read scenario file ${file}: ${messageOf(cause)}`,
        cause,
      }),
  });

  if (Object.keys(updates).length === 0) {
    return {
      takeDir,
      file,
      changedKeys: [],
      hasChanges: false,
      applied: false,
      original,
      patched: original,
      diff: "",
    };
  }

  const merged = patchScenarioSource(original, basename(file), updates);
  if (!merged) {
    return yield* new ScenarioLoadError({
      file,
      message: `Could not find a defineScenario({ ... }) config object literal in ${file}.`,
    });
  }

  const hasChanges = merged.patched !== original;
  let applied = false;
  if (opts.apply && hasChanges) {
    yield* Effect.try({
      try: () => {
        const tmp = join(dirname(file), `.${basename(file)}.promote-${process.pid}.tmp`);
        writeFileSync(tmp, merged.patched, "utf8");
        renameSync(tmp, file);
      },
      catch: (cause) =>
        new ScenarioLoadError({
          file,
          message: `Could not write updated scenario file ${file}: ${messageOf(cause)}`,
          cause,
        }),
    });
    applied = true;
  }

  return {
    takeDir,
    file,
    changedKeys: merged.changedKeys,
    hasChanges,
    applied,
    original,
    patched: merged.patched,
    diff: merged.diff,
  };
});

/** Promise facade for promoting saved `renderConfig` overrides back into a `.ts` scenario file. */
export const promoteEditsToScenario = (opts: PromoteEditsOptions): Promise<PromoteEditsResult> =>
  Effect.runPromise(promoteEdits(opts));
