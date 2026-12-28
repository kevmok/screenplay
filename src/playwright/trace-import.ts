/**
 * Playwright `trace.zip` to screenplay `defineScenario` TypeScript compiler.
 *
 * Parses ZIP central-directory entries directly with `node:zlib` (no browser, no external `unzip`
 * binary), decodes NDJSON `.trace` / `.stacks` entries with Effect `Schema`, strips retried or
 * noisy non-user calls, converts Playwright selectors into screenplay `{ role, name }` / `{ text }`
 * targets, infers `startRecording()` placement after auth/setup steps, and emits clean TypeScript.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import { Option, Predicate, Schema } from "effect";
import { RenderError } from "../errors.js";
import { packageImport } from "../package-import.js";

// ---------------------------------------------------------------------------
// Trace schemas
// ---------------------------------------------------------------------------

const TraceEntry = Schema.Struct({
  type: Schema.String,
  callId: Schema.optional(Schema.String),
  apiName: Schema.optional(Schema.String),
  class: Schema.optional(Schema.String),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  startTime: Schema.optional(Schema.Finite),
  endTime: Schema.optional(Schema.Finite),
  wallTime: Schema.optional(Schema.Finite),
  error: Schema.optional(Schema.Unknown),
  title: Schema.optional(Schema.String),
});
type TraceEntry = typeof TraceEntry.Type;

const StacksEntry = Schema.Struct({
  callId: Schema.optional(Schema.String),
  stack: Schema.optional(
    Schema.Array(
      Schema.Struct({
        file: Schema.String,
        line: Schema.Finite,
        column: Schema.optional(Schema.Finite),
        function: Schema.optional(Schema.String),
      }),
    ),
  ),
});

const decodeTraceEntry = Schema.decodeUnknownOption(TraceEntry);
const decodeStacksEntry = Schema.decodeUnknownOption(StacksEntry);

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type CompiledTarget =
  | { kind: "css"; selector: string }
  | { kind: "role"; role: string; name: string; exact?: boolean; nth?: number }
  | { kind: "text"; text: string; exact?: boolean; nth?: number }
  | { kind: "label"; label: string; role?: string; nth?: number };

export type TraceActionKind =
  | "goto"
  | "click"
  | "dblclick"
  | "fill"
  | "type"
  | "press"
  | "hover"
  | "check"
  | "uncheck"
  | "selectOption";

export interface TraceAction {
  kind: TraceActionKind;
  callId?: string;
  startTime: number;
  endTime?: number;
  url?: string;
  rawSelector?: string;
  target?: CompiledTarget;
  value?: string;
  key?: string;
  source?: string;
}

export interface TraceImportOptions {
  /** Scenario name written into `defineScenario({ name })`. */
  name?: string;
  /** Output file path (used to compute the `screenplay-video` or local `src/index.js` import). */
  outFile?: string;
  /** Override import specifier in the generated TypeScript file. */
  importFrom?: string;
  /** Include commented slots for captions and callouts. Default true. */
  captionSlots?: boolean;
  /** Hold duration (ms) inserted after navigations. Default 800. */
  navHoldMs?: number;
}

export interface TraceImportResult {
  code: string;
  scenarioName: string;
  actions: TraceAction[];
  startRecordingAtIndex: number;
  droppedRetries: number;
  sourceFiles: string[];
}

export interface TraceArchive {
  files: string[];
  traceEntries: TraceEntry[];
  stacksByCallId: Map<string, string>;
}

// ---------------------------------------------------------------------------
// Minimal pure-Node ZIP reader (stored method 0 + deflate method 8)
// ---------------------------------------------------------------------------

const EOCD_SIGNATURE = 0x06054b50;
const CEN_SIGNATURE = 0x02014b50;
const LOC_SIGNATURE = 0x04034b50;

/** Read all entries from a ZIP buffer without spawning `unzip`. */
export function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  // Locate the End of Central Directory record (may have a trailing comment up to 65535 bytes).
  const minOffset = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new RenderError({
      message: "Invalid Playwright trace archive: could not find ZIP end-of-central-directory.",
    });
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let offset = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== CEN_SIGNATURE) {
      throw new RenderError({
        message: "Invalid Playwright trace archive: corrupt ZIP central directory entry.",
      });
    }
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const fileNameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + fileNameLen).toString("utf8");
    offset += 46 + fileNameLen + extraLen + commentLen;

    // Skip directory entries.
    if (name.endsWith("/")) continue;

    if (
      localHeaderOffset + 30 > buf.length ||
      buf.readUInt32LE(localHeaderOffset) !== LOC_SIGNATURE
    ) {
      throw new RenderError({
        message: `Invalid Playwright trace archive: corrupt local header for ${name}.`,
      });
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compressedSize);

    if (method === 0) {
      entries.set(name, Buffer.from(raw));
    } else if (method === 8) {
      entries.set(name, inflateRawSync(raw));
    } else {
      throw new RenderError({
        message: `Unsupported ZIP compression method (${method}) for ${name} in trace archive.`,
      });
    }
  }

  return entries;
}

function parseJsonLine(line: string): unknown {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    // Skip truncated NDJSON lines that Playwright occasionally leaves at end-of-trace.
    return undefined;
  }
}

/** Read and decode `.trace` and `.stacks` NDJSON files from a Playwright `trace.zip`. */
export function readTraceZip(input: string | Buffer): TraceArchive {
  const buffer = typeof input === "string" ? readFileSync(input) : input;
  const entries = readZipEntries(buffer);
  const files = [...entries.keys()].sort();
  const traceEntries: TraceEntry[] = [];
  const stacksByCallId = new Map<string, string>();

  for (const file of files) {
    const data = entries.get(file)!;
    const text = data.toString("utf8");
    if (file.endsWith(".trace")) {
      for (const line of text.split(/\r?\n/)) {
        const parsed = parseJsonLine(line);
        if (parsed === undefined) continue;
        const decoded = decodeTraceEntry(parsed);
        if (Option.isSome(decoded)) traceEntries.push(decoded.value);
      }
    } else if (file.endsWith(".stacks")) {
      for (const line of text.split(/\r?\n/)) {
        const parsed = parseJsonLine(line);
        if (parsed === undefined) continue;
        const decoded = decodeStacksEntry(parsed);
        if (Option.isSome(decoded) && decoded.value.callId && decoded.value.stack?.length) {
          const top =
            decoded.value.stack.find((f) => !f.file.includes("node_modules")) ??
            decoded.value.stack[0];
          if (top) stacksByCallId.set(decoded.value.callId, `${basename(top.file)}:${top.line}`);
        }
      }
    }
  }

  return { files, traceEntries, stacksByCallId };
}

// ---------------------------------------------------------------------------
// Selector conversion
// ---------------------------------------------------------------------------

/** Unquote a JS/Playwright string literal inside a selector engine expression. */
function unquote(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s
      .slice(1, -1)
      .replace(/\\(["'\\])/g, "$1")
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t");
  }
  return s;
}

function inferredRoleForAction(kind?: TraceActionKind): string | undefined {
  if (kind === "fill" || kind === "type") return "textbox";
  if (kind === "check" || kind === "uncheck") return "checkbox";
  if (kind === "selectOption") return "combobox";
  return undefined;
}

/**
 * Convert a Playwright internal/locator selector string into a screenplay-friendly target.
 * Handles `internal:role=...`, `internal:text=...`, `internal:label=...`, `internal:testid=...`,
 * `internal:attr=...`, `role=...`, `text=...`, `data-testid=...`, and `>> nth=<k>` chains.
 */
export function convertSelector(raw: string, actionKind?: TraceActionKind): CompiledTarget {
  const parts = raw
    .split(/\s*>>\s*/)
    .map((p) => p.trim())
    .filter(Boolean);

  let nth: number | undefined;
  const meaningful: string[] = [];
  for (const part of parts) {
    const nthMatch = /^nth=(-?\d+)$/.exec(part);
    if (nthMatch) {
      const idx = Number(nthMatch[1]);
      if (idx >= 0) nth = idx + 1;
      continue;
    }
    meaningful.push(part);
  }

  // Pick the most specific terminal selector chunk.
  const leaf = meaningful.at(-1) ?? raw.trim();

  // internal:role=button[name="Create project"i] or role=button[name="Submit"s]
  const roleMatch =
    /^(?:internal:)?role=([a-z-]+)(?:\[name=("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\]\s]+)\s*([is])?\])?$/i.exec(
      leaf,
    );
  if (roleMatch) {
    const role = roleMatch[1]!.toLowerCase();
    const rawName = roleMatch[2];
    const flag = roleMatch[3]?.toLowerCase();
    if (rawName) {
      return {
        kind: "role",
        role,
        name: unquote(rawName),
        ...(flag === "s" ? { exact: true } : {}),
        ...(nth !== undefined ? { nth } : {}),
      };
    }
    return { kind: "css", selector: `[role=${JSON.stringify(role)}]` };
  }

  // internal:text="Get started"i or text="Get started" or text=Get started
  const textMatch = /^(?:internal:)?text=("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|.+?)([is])?$/i.exec(
    leaf,
  );
  if (textMatch) {
    const val = textMatch[1]!;
    const quoted = val.startsWith('"') || val.startsWith("'");
    const flag = textMatch[2]?.toLowerCase();
    const text = quoted ? unquote(val) : leaf.replace(/^(?:internal:)?text=/i, "").trim();
    return {
      kind: "text",
      text,
      ...(quoted && flag === "s" ? { exact: true } : {}),
      ...(nth !== undefined ? { nth } : {}),
    };
  }

  // internal:label="Email"i or label="Email"
  const labelMatch = /^(?:internal:)?label=("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|.+?)([is])?$/i.exec(
    leaf,
  );
  if (labelMatch) {
    const val = labelMatch[1]!;
    const quoted = val.startsWith('"') || val.startsWith("'");
    const label = quoted ? unquote(val) : leaf.replace(/^(?:internal:)?label=/i, "").trim();
    const role = inferredRoleForAction(actionKind);
    return {
      kind: "label",
      label,
      ...(role ? { role } : {}),
      ...(nth !== undefined ? { nth } : {}),
    };
  }

  // internal:testid=[data-testid="submit"s]
  const testIdInternal =
    /^internal:testid=\[([a-z0-9_-]+)=("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\s*[is]?\]$/i.exec(leaf);
  if (testIdInternal) {
    const attr = testIdInternal[1]!;
    const val = unquote(testIdInternal[2]!);
    return { kind: "css", selector: `[${attr}=${JSON.stringify(val)}]` };
  }

  // internal:attr=[aria-label="Close"i] or internal:attr=[placeholder="Search"i]
  const attrInternal =
    /^internal:attr=\[([a-z0-9_-]+)=("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')\s*[is]?\]$/i.exec(leaf);
  if (attrInternal) {
    const attr = attrInternal[1]!;
    const val = unquote(attrInternal[2]!);
    if (attr === "aria-label") {
      const role = inferredRoleForAction(actionKind);
      if (role) {
        return {
          kind: "role",
          role,
          name: val,
          ...(nth !== undefined ? { nth } : {}),
        };
      }
    }
    return { kind: "css", selector: `[${attr}=${JSON.stringify(val)}]` };
  }

  // data-testid=submit
  const testIdShort = /^(?:data-testid|testid)=("?(?:\\.|[^"\\])*"?)$/i.exec(leaf);
  if (testIdShort) {
    return { kind: "css", selector: `[data-testid=${JSON.stringify(unquote(testIdShort[1]!))}]` };
  }

  // internal:has-text="Save"
  const hasTextMatch = /^internal:has-text=("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|.+)$/i.exec(leaf);
  if (hasTextMatch) {
    const txt = unquote(hasTextMatch[1]!);
    return {
      kind: "text",
      text: txt,
      ...(nth !== undefined ? { nth } : {}),
    };
  }

  // Simple CSS chain fallback: keep plain CSS or rejoin meaningful chunks.
  const css = meaningful.join(" >> ");
  return { kind: "css", selector: css };
}

/** Format a {@link CompiledTarget} as idiomatic TypeScript for a screenplay scenario call. */
export function formatTarget(target: CompiledTarget): string {
  if (target.kind === "role") {
    const fields = [`role: ${JSON.stringify(target.role)}`, `name: ${JSON.stringify(target.name)}`];
    if (target.exact) fields.push("exact: true");
    if (target.nth !== undefined) fields.push(`nth: ${target.nth}`);
    return `{ ${fields.join(", ")} }`;
  }
  if (target.kind === "text") {
    const fields = [`text: ${JSON.stringify(target.text)}`];
    if (target.exact) fields.push("exact: true");
    if (target.nth !== undefined) fields.push(`nth: ${target.nth}`);
    return `{ ${fields.join(", ")} }`;
  }
  if (target.kind === "label") {
    if (target.role) {
      const fields = [
        `role: ${JSON.stringify(target.role)}`,
        `name: ${JSON.stringify(target.label)}`,
      ];
      if (target.nth !== undefined) fields.push(`nth: ${target.nth}`);
      return `{ ${fields.join(", ")} }`;
    }
    return JSON.stringify(`label=${target.label}`);
  }
  return JSON.stringify(target.selector);
}

// ---------------------------------------------------------------------------
// Action extraction & retry deduplication
// ---------------------------------------------------------------------------

const ACTION_METHODS: Record<string, TraceActionKind> = {
  goto: "goto",
  click: "click",
  dblclick: "dblclick",
  fill: "fill",
  type: "type",
  press: "press",
  hover: "hover",
  check: "check",
  uncheck: "uncheck",
  selectOption: "selectOption",
};

function stringParam(params: Record<string, unknown> | undefined, key: string): string | undefined {
  const val = params?.[key];
  return Predicate.isString(val) ? val : undefined;
}

function selectOptionValue(params: Record<string, unknown> | undefined): string | undefined {
  const opts = params?.options;
  if (!Array.isArray(opts) || !opts.length) {
    const direct = params?.values;
    if (typeof direct === "string") return direct;
    return undefined;
  }
  const first = opts[0];
  if (typeof first === "string") return first;
  if (Predicate.isObject(first)) {
    if (typeof first.label === "string") return first.label;
    if (typeof first.value === "string") return first.value;
    if (typeof first.index === "number") return String(first.index);
  }
  return undefined;
}

function actionKindOf(entry: TraceEntry): TraceActionKind | undefined {
  const api = entry.apiName?.toLowerCase() ?? "";
  const method = entry.method ?? "";
  // Drop assertions, waits, queries, routing, screenshots, and lifecycle noise.
  if (
    api.startsWith("expect") ||
    api.startsWith("route") ||
    api.includes("waitfor") ||
    api.includes("screenshot") ||
    api.includes("evaluate") ||
    api.includes("newcontext") ||
    api.includes("newpage") ||
    api.includes("close")
  ) {
    return undefined;
  }
  if (method in ACTION_METHODS) return ACTION_METHODS[method];
  const tail = api.split(".").at(-1);
  if (tail && tail in ACTION_METHODS) return ACTION_METHODS[tail];
  return undefined;
}

function isSameAction(a: TraceAction, b: TraceAction): boolean {
  return (
    a.kind === b.kind &&
    a.url === b.url &&
    a.rawSelector === b.rawSelector &&
    a.value === b.value &&
    a.key === b.key
  );
}

/**
 * Extract normalized user actions from Playwright trace events, dropping failed attempts and
 * noisy consecutive retry duplicates.
 */
export function parseTraceActions(
  entries: ReadonlyArray<TraceEntry>,
  stacksByCallId: ReadonlyMap<string, string> = new Map(),
): { actions: TraceAction[]; droppedRetries: number } {
  const afterByCall = new Map<string, TraceEntry>();
  for (const ev of entries) {
    if (ev.type === "after" && ev.callId) afterByCall.set(ev.callId, ev);
  }

  const rawActions: TraceAction[] = [];
  let droppedRetries = 0;

  for (const ev of entries) {
    if (ev.type !== "before" && ev.type !== "action") continue;
    const after = ev.callId ? afterByCall.get(ev.callId) : undefined;
    if (after?.error !== undefined) {
      droppedRetries++;
      continue;
    }

    const kind = actionKindOf(ev);
    if (!kind) continue;

    const params = ev.params;
    const startTime = ev.startTime ?? ev.wallTime ?? 0;
    const endTime = after?.endTime ?? ev.endTime;
    const source = ev.callId ? stacksByCallId.get(ev.callId) : undefined;

    if (kind === "goto") {
      const url = stringParam(params, "url");
      if (!url || url === "about:blank") continue;
      rawActions.push({ kind, callId: ev.callId, startTime, endTime, url, source });
      continue;
    }

    const rawSelector = stringParam(params, "selector");
    const isKeyboardOnly = !rawSelector && (kind === "press" || kind === "type");
    if (!rawSelector && !isKeyboardOnly) continue;

    const target = rawSelector ? convertSelector(rawSelector, kind) : undefined;
    const value =
      kind === "fill" || kind === "type"
        ? (stringParam(params, "value") ?? stringParam(params, "text"))
        : kind === "selectOption"
          ? selectOptionValue(params)
          : undefined;
    const key = kind === "press" ? stringParam(params, "key") : undefined;

    if (kind === "press" && !key) continue;
    if ((kind === "fill" || kind === "type") && value === undefined) continue;

    rawActions.push({
      kind,
      callId: ev.callId,
      startTime,
      endTime,
      rawSelector,
      target,
      value,
      key,
      source,
    });
  }

  // Collapse consecutive duplicate retry actions within a short retry window (2s) or identical goto.
  const actions: TraceAction[] = [];
  for (const action of rawActions) {
    const prev = actions.at(-1);
    if (prev && isSameAction(prev, action)) {
      const dt = Math.abs(action.startTime - prev.startTime);
      if (action.kind === "goto" || dt <= 2_000) {
        droppedRetries++;
        continue;
      }
    }
    actions.push(action);
  }

  return { actions, droppedRetries };
}

// ---------------------------------------------------------------------------
// Auth/setup detection & code emission
// ---------------------------------------------------------------------------

const AUTH_URL = /\/(login|log-in|signin|sign-in|auth|oauth|sso|setup|seed)(\/|$|\?|#)/i;
const AUTH_SUBMIT = /(sign\s*in|log\s*in|continue|submit|authenticate)/i;
const PASSWORD_HINT = /(password|passwd|passcode)/i;

/**
 * Infer where `await s.startRecording()` belongs:
 * - After an initial auth/login sequence when detected (login URL, password fill, submit).
 * - Otherwise right after the opening `goto` navigation so blank-tab boot stays off camera.
 */
export function inferStartRecordingIndex(actions: ReadonlyArray<TraceAction>): number {
  if (actions.length === 0) return 0;

  let sawAuth = false;
  let lastAuthIndex = -1;

  for (let i = 0; i < actions.length; i++) {
    const a = actions[i]!;
    const selectorText = a.rawSelector ?? "";
    if (a.kind === "goto" && a.url && AUTH_URL.test(a.url)) {
      sawAuth = true;
      lastAuthIndex = i;
      continue;
    }
    if (sawAuth) {
      if (a.kind === "goto" && a.url && !AUTH_URL.test(a.url)) {
        // Post-auth redirect / navigation to the app starts the demo.
        return i + 1;
      }
      if (a.kind === "fill" || a.kind === "type") {
        lastAuthIndex = i;
        continue;
      }
      if (
        (a.kind === "click" && AUTH_SUBMIT.test(selectorText)) ||
        (a.kind === "press" && a.key === "Enter")
      ) {
        return i + 1;
      }
      if (i > lastAuthIndex + 1) break;
    } else if ((a.kind === "fill" || a.kind === "type") && PASSWORD_HINT.test(selectorText)) {
      sawAuth = true;
      lastAuthIndex = i;
    }
  }

  // No auth flow detected: place startRecording after the first navigation.
  if (actions[0]?.kind === "goto") return 1;
  return 0;
}

function emitAction(action: TraceAction, navHoldMs: number): string[] {
  const lines: string[] = [];
  const srcNote = action.source ? ` // from ${action.source}` : "";
  switch (action.kind) {
    case "goto":
      lines.push(`await s.goto(${JSON.stringify(action.url!)});${srcNote}`);
      if (navHoldMs > 0) lines.push(`await s.wait(${navHoldMs});`);
      break;
    case "click":
      lines.push(`await s.click(${formatTarget(action.target!)});${srcNote}`);
      break;
    case "dblclick":
      lines.push(`await s.dblclick(${formatTarget(action.target!)});${srcNote}`);
      break;
    case "fill":
      lines.push(
        `await s.setValue(${formatTarget(action.target!)}, ${JSON.stringify(action.value!)});${srcNote}`,
      );
      break;
    case "type":
      lines.push(
        `await s.type(${action.target ? formatTarget(action.target) : "null"}, ${JSON.stringify(action.value!)});${srcNote}`,
      );
      break;
    case "press":
      lines.push(`await s.press(${JSON.stringify(action.key!)});${srcNote}`);
      break;
    case "hover":
      lines.push(`await s.hover(${formatTarget(action.target!)});${srcNote}`);
      break;
    case "check":
    case "uncheck":
      lines.push(`await s.click(${formatTarget(action.target!)});${srcNote}`);
      break;
    case "selectOption":
      lines.push(
        `await s.select(${formatTarget(action.target!)}, ${JSON.stringify(action.value ?? "")});${srcNote}`,
      );
      break;
  }
  return lines;
}

function slugName(input: string): string {
  const stem = basename(input)
    .replace(/\.zip$/i, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return stem || "imported-trace";
}

/**
 * Compile a Playwright `trace.zip` archive (file path or `Buffer`) into clean, idiomatic
 * `defineScenario` TypeScript code.
 */
export function compileTraceToScenario(
  input: string | Buffer,
  opts: TraceImportOptions = {},
): TraceImportResult {
  const archive = readTraceZip(input);
  const { actions, droppedRetries } = parseTraceActions(
    archive.traceEntries,
    archive.stacksByCallId,
  );
  const startRecordingAtIndex = inferStartRecordingIndex(actions);
  const scenarioName =
    opts.name ?? (typeof input === "string" ? slugName(input) : "imported-trace");
  const importFrom =
    opts.importFrom ?? (opts.outFile ? packageImport(opts.outFile) : "screenplay-video");
  const captionSlots = opts.captionSlots ?? true;
  const navHoldMs = opts.navHoldMs ?? 800;

  const bodyLines: string[] = [];
  if (startRecordingAtIndex === 0) {
    bodyLines.push("await s.startRecording();");
    if (captionSlots) bodyLines.push('// await s.caption("Opening the workflow");');
  }

  for (let i = 0; i < actions.length; i++) {
    if (i === startRecordingAtIndex && i > 0) {
      bodyLines.push("");
      bodyLines.push("// Setup / auth steps above stay off camera.");
      bodyLines.push("await s.startRecording();");
      if (captionSlots) bodyLines.push('// await s.caption("Step 1: Describe this moment");');
    }

    const action = actions[i]!;
    for (const line of emitAction(action, navHoldMs)) {
      bodyLines.push(line);
    }

    if (
      captionSlots &&
      i >= startRecordingAtIndex &&
      action.kind === "click" &&
      i < actions.length - 1
    ) {
      bodyLines.push(`// await s.callout(${formatTarget(action.target!)}, "Highlight this step");`);
    }
  }

  if (captionSlots && actions.length > 0) {
    bodyLines.push('// await s.caption("Done!");');
  }
  bodyLines.push("await s.stopRecording();");

  const indent = bodyLines.map((line) => (line ? `    ${line}` : "")).join("\n");
  const code = `import { defineScenario } from ${JSON.stringify(importFrom)};

export default defineScenario(
  {
    name: ${JSON.stringify(scenarioName)},
    viewport: { width: 1920, height: 1080, deviceScaleFactor: 2 },
    output: { width: 1920, height: 1080, fps: 60 },
  },
  async (s) => {
${indent}
  },
);
`;

  return {
    code,
    scenarioName,
    actions,
    startRecordingAtIndex,
    droppedRetries,
    sourceFiles: archive.files,
  };
}

/** CLI helper: read `tracePath`, compile it, and write the scenario file to `outPath`. */
export function importTraceFile(
  tracePath: string,
  outPath: string,
  opts: Omit<TraceImportOptions, "outFile"> = {},
): TraceImportResult {
  const absTrace = resolve(tracePath);
  if (!existsSync(absTrace)) {
    throw new RenderError({ message: `Trace archive not found: ${absTrace}.` });
  }
  const absOut = resolve(outPath);
  const result = compileTraceToScenario(absTrace, { ...opts, outFile: absOut });
  mkdirSync(dirname(absOut), { recursive: true });
  writeFileSync(absOut, result.code, "utf8");
  return result;
}
