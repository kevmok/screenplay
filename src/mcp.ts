/**
 * `screenplay mcp`: a local MCP server over stdio. It launches Chrome itself (through the same
 * session process the CLI uses), so an agent can rehearse, export, dry-run and record a
 * scenario without touching the shell.
 *
 * It is code first. The agent drives the page, reads it and edits the journal with one
 * `screenplay_run` script per turn, and the reply shows what each step changed and ends with the
 * numbered view and its screenshot. A few tools stay for what a script should not do: start a
 * session, stop it, and the long runs that return images. `--tools all` adds the classic
 * per-step tools, for a host that runs code mode itself and would only wrap it twice.
 *
 * The protocol is Effect's McpServer. Tools are added raw rather than as a Toolkit, because a
 * Toolkit's failures carry text only, and a failed step's screenshot is the most useful part of
 * its reply. Every tool runs in this process: rehearsal tools talk to the session daemon, and
 * dry-run and record drive the browser themselves. The server runs inside the CLI's `runMain`,
 * so a signal, or the client closing stdin, interrupts a take in progress, and the take's
 * finalizer saves what was captured.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { Writable } from "node:stream";
import { NodeSink, NodeStdio } from "@effect/platform-node";
import {
  Cause,
  Fiber,
  Predicate,
  Queue,
  Context,
  Effect,
  Layer,
  Logger,
  PlatformError,
  Schema,
  SchemaParser,
  SchemaTransformation,
  Result,
  Stdio,
} from "effect";
import type * as Worker from "effect/workers/Worker";
import type { ChildProcessSpawner } from "effect/process";
import { McpProtocol, McpSchema, McpServer, Tool as AiTool } from "effect/ai";
import {
  clearSession,
  clearScriptState,
  readScriptState,
  writeScriptState,
  currentSession,
  ensureSessionInfo,
  isSessionAlive,
  sessionCommand,
  stopDaemon,
  type CommandReply,
} from "./runner/session-store.js";
import { outputSchema, type StudioReport } from "./mcp-reports.js";
import { failureFrame, takeTemplate, TakeResources } from "./mcp-resources.js";
import type { Edit, UserScenarioConfig } from "./types.js";
import { deepMerge, resolveConfig, viewports, withLogoFrom, withThemeFontFrom } from "./config.js";
import {
  OutputSpec,
  PresetName,
  decodeUserConfig,
  UserScenarioConfig as Look,
} from "./schema/config.js";
import { presetNames, presets } from "./presets.js";
import type { Ffmpeg } from "./ffmpeg.js";
import {
  ConfigError,
  RenderError,
  StepError,
  UsageError,
  failureText,
  messageOf,
} from "./errors.js";
import { packageRoot } from "./paths.js";
import { describeIssue } from "./schema/issue.js";
import { exportRequest } from "./package-import.js";
import { apiInterface } from "./code-mode/api.js";
import {
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  REPLY_CAP,
  Rehearsal,
  lookReport,
  runBudget,
  runCode,
  type RunReport,
} from "./code-mode/run.js";

const PackageJson = Schema.Struct({ name: Schema.String, version: Schema.String });
const pkg = Schema.decodeUnknownSync(PackageJson)(
  JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")),
);

// stdout is the protocol channel. Anything else goes to stderr.
const log = (s: string) => process.stderr.write(`${s}\n`);

/** Who else hears what reaches stdout other than the protocol: the jobs running (see jobLog). */
const strayOutput = new Set<(text: string) => void>();

type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: Uint8Array; mimeType: string };
interface ToolResult {
  content: Content[];
  /** The reply in fields, for a tool that declares an outputSchema. */
  structuredContent?: (RunReport & { resources?: string[] }) | StudioReport;
  isError?: boolean;
}

/** Which tools the server lists: code mode's nine (rehearsal + studio), or with them the classic per-step tools. */
export type ToolSet = "code" | "all";

export const INSTRUCTIONS = `screenplay records Screen Studio style videos of web apps. You rehearse in a live browser, capture a fast first cut on its own clock (so your latency never shows), and then slow down and edit the take in post without re-recording.

FAST FIRST CUT → SLOW DOWN & EDIT LOOP
1. screenplay_run with no code shows the page: every element on screen numbered and grouped by region (header, nav, sidebar, main, dialog), with what the markup says it does (→ link destination, "opens menu", [on]/[selected]/[= value], [icon trash-2]), plus a screenshot with the same numbers drawn on it. The browser starts on the first call. For a logged-in app call screenplay_start {scenario:"<file with explore.setup>"} first; it logs in once. Pass screenshot:false on screenplay_run whenever you only need the text diff or returned elements.
2. Act with a script: screenplay_run {code:'await s.goto("https://acme.dev"); await s.click("12");'}. Each await s.<verb> is one journaled step. The reply lists what each step changed (+ new elements, numbered; - removed; ~ state changes; alerts, dialogs, page errors !), what the script printed and returned, and ends with the page again. Look, then write the next script; send as many steps as you are sure of. When the target depends on what the page shows (the row whose status is Failed), let the script pick it with s.find or s.findAll and pass the element to the step. It is journaled by role and name, never by number.
3. await s.mark("start") where the video begins (and s.mark("setup") before it for unrecorded preparation). Steps that return to an earlier state are left out automatically as detours. Use journal.entries() / journal.drop / keep / setup to tidy up.
4. Capture fast in 1 pass: capture.pacing defaults to "fast" (synthetic cursor moves, fast typing, quiet-detect waits; independent s.chapters([...]) run in parallel). Call screenplay_record {fromSession:true, file:"demo.ts", draft:true} (or omit file, or journal.export("demo.ts", {verify:false}) + screenplay_record) to export without a redundant full verify replay and record immediately on the warm session browser. Use render:false to capture raw frames + steps.jpg only when you want to edit immediately before encoding video.
5. Slow down and polish in post — NEVER re-record for framing, overlays, pacing cuts, or format changes:
   - screenplay_preview_sheet {dir, config?} draws a 9-tile visual QA sheet in ~60-150ms with zero video encoding (test looks and edits unsaved!).
   - screenplay_edits {dir, add/replace/removeIndices/clear} lists or saves render-time edits to zooms, captions, spotlights, callouts, AND timing edits (cut, freeze, speed) to the take, validating and returning an instant preview sheet.
   - screenplay_frame {dir, at} inspects an exact timestamp with a CSS pixel grid, overlay boxes, and every named element on screen.
   - screenplay_render {dir, preset/outputs/out/config/draft} renders the final MP4/WebM/GIF/WebP outputs and keyframe sheet once the look and edits are settled.
   screenplay_dry_run is only worth it when a take is expensive to repeat. A scenario with s.chapter() records each chapter as a take of its own: a failed chapter keeps the others, and the error gives the screenplay_record {file, chapter} call that records it again.

TARGETS: a number from the last view ("12"), plain words ("new project"), role:name ("button:Create"), text=..., css=..., "x,y", or an element from s.find. A control literally named with digits: "button:2".
Zooms are camera moves only: s.zoom(7), s.zoomOut(). Overlays are drawn in post too: s.spotlight(7) dims everything else until s.spotlightOff(); s.callout(7, "Your balance") points at an element with a label until s.calloutOff(); s.caption("Deploys in seconds") puts text over the video.
A slow step goes inside await s.lapse(8, async () => { … }), a time-lapse, or s.trim(async () => { … }), cut short; the export writes the same wrapper. s.select and s.upload work a select and a file input.
REDACT any real customer data on screen: s.redact("css=.customer-name") or s.redact("text=Acme Corp") hides every match in the video, the sheets and the screenshots, following it as it moves, until s.unredact().
state keeps JSON data in the workspace across runs and server restarts, until screenplay_stop. Nothing hangs: every call gives up with an error instead.`;

/** The instructions for a host that drives the classic per-step tools. */
export const CLASSIC_INSTRUCTIONS = `screenplay records Screen Studio style videos of web apps. You rehearse in a live browser, capture a fast first cut on its own clock (so your latency never shows), and then slow down and edit the take in post without re-recording.

FAST FIRST CUT → SLOW DOWN & EDIT LOOP
1. screenplay_do {verb:"goto", target:"<url>"} starts Chrome on the first call. For a logged-in app call screenplay_start {scenario:"<file with explore.setup>"} first; it logs in once. Pass screenshot:false on screenplay_do, screenplay_look, or screenplay_run whenever you only need the text diff/elements.
2. Every screenplay_do and screenplay_look reply shows the page: every element on screen numbered and grouped by region (header, nav, sidebar, main, dialog), with what the markup says it does (→ link destination, "opens menu", [on]/[selected]/[= value], [icon trash-2]), plus a screenshot with the same numbers drawn on it. Look once, then act by number: screenplay_do {verb:"click", target:"12"}.
3. After a step the reply shows what changed: + new elements (numbered), - removed, ~ state changes, alerts, dialogs, page errors (!). A new page or dialog shows the whole numbered view again.
4. screenplay_mark {name:"start"} where the video begins (and optionally {name:"setup"} before it for unrecorded preparation). Steps that return to an earlier state are left out automatically as detours; screenplay_journal shows and overrides that.
5. Capture fast in 1 pass: capture.pacing defaults to "fast" (independent s.chapters([...]) run in parallel). Call screenplay_record {fromSession:true, file:"demo.ts", draft:true} (or screenplay_export {file:"demo.ts", verify:false} + screenplay_record) to avoid a redundant full verify replay and record immediately on the warm session browser. Use render:false to capture raw frames + steps.jpg only.
6. Slow down and polish in post without re-recording:
   - screenplay_preview_sheet {dir, config?} renders a 9-tile visual QA sheet in ~60-150ms with zero video encoding.
   - screenplay_edits {dir, add/replace/removeIndices/clear} lists or saves zooms, captions, spotlights, callouts, and timing edits (cut, freeze, speed) and returns an instant preview sheet.
   - screenplay_frame {dir, at} inspects an exact timestamp with CSS pixel grid, overlay boxes, and named elements.
   - screenplay_render {dir, preset/outputs/out/config/draft} renders final MP4/WebM/GIF/WebP outputs and keyframe sheet.
   screenplay_dry_run is only worth it when a take is expensive to repeat.

SEVERAL STEPS AT ONCE: once you know the next steps' targets (from a view you have seen, or plain words you are sure of), send them as one screenplay_run script: await s.type("project name", "acme"); await s.click("create project"); await s.waitFor("Created"). Each s call is the same journaled step as screenplay_do; the reply lists what each changed and ends with the page. Use screenplay_do for a single step, or when you need to see the page before choosing the next target. When the target depends on what the page shows (the row whose status is Failed, each tab in turn), let the script pick it with s.find or s.findAll and pass the element to the step: await s.click(await s.find("button", "Retry", { within: row })). It is journaled by role and name, never by number.

TARGETS: a number from the last view ("12"), plain words ("new project"), role:name ("button:Create"), text=..., css=..., or "x,y". A control literally named with digits: "button:2".
Zooms are camera moves only: screenplay_do {verb:"zoom", target:"7"} / {verb:"zoom-out"}. Overlays are drawn in post too: {verb:"spotlight", target:"7"} dims everything else until {verb:"spotlight-off"}; {verb:"callout", target:"7", text:"Your balance"} points at an element with a label until {verb:"callout-off"}; {verb:"caption", target:"Deploys in seconds"} puts text over the video.
REDACT any real customer data on screen: {verb:"redact", target:"css=.customer-name"} or target:"text=Acme Corp" hides every match in the video, the sheets and the screenshots, following it as it moves, until {verb:"unredact"}.
Nothing hangs: every call gives up with an error instead.`;

const TARGET_HELP =
  'What to act on. A number from the last view ("12"), plain words ("new project"), role:name ("button:Create"), text=…, css=…, or "x,y". For goto: the URL. press: the key ("Enter", "Control+K"). scroll: pixels ("600"). wait: milliseconds. wait-for: text to wait for. wait-url: a URL regex. caption: the caption text (omit to clear). say: the words the voiceover speaks, with no caption. sound: a sound file path. lapse: how many times faster, such as "8". redact: what to hide; css=… or text=… hides every match. unredact, callout-off: omit to end every one. menu, in an app\'s session: the item\'s labels, "File > Save", from the open context menu or else the app menu. right-click: in an app, the reply lists the native menu it opened.';

const VERBS = [
  "goto",
  "click",
  "type",
  "press",
  "hover",
  "scroll",
  "scroll-to",
  "wait-for",
  "wait-url",
  "wait",
  "zoom",
  "zoom-out",
  "spotlight",
  "spotlight-off",
  "caption",
  "say",
  "sound",
  "dblclick",
  "drag",
  "select",
  "upload",
  "lapse",
  "trim",
  "end",
  "redact",
  "unredact",
  "callout",
  "callout-off",
  "right-click",
  "menu",
  "set-value",
  "select-all",
  "set-range",
  "increment",
  "decrement",
] as const;

const RUN_DESCRIPTION = `Drive the live browser with a script, for every page interaction: the body of an async function, in JavaScript or TypeScript. With no code, only the numbered view of the page and its screenshot.

- Each \`await s.<verb>(...)\` is one journaled step. journal calls are not steps.
- A failed step throws; try/catch works. An uncaught failure stops the script: the reply names its line, and the steps before it stay journaled.
- What the script returns comes back as JSON, with what it printed, each step and what it changed, then the view and its screenshot (screenshot:false leaves it out).
- The reply is cut past ${REPLY_CAP / 1000}k characters: filter in the script.
- The run gives up once the script has run for timeout ms (default ${DEFAULT_TIMEOUT_MS}). It runs in a thread of its own, not a sandbox.

${apiInterface()}

// Click Retry in the row whose status is Failed
const row = await s.find("row", /failed/i);
if (!row) return (await s.findAll("row")).map((r) => r.name);
await s.click(await s.find("button", "Retry", { within: row }));

// Wait for a status, and return what changed
const before = (await s.findAll("row")).map((r) => r.name);
for (let i = 0; i < 20 && !(await s.find("status", "passed")); i++) await sleep(500);
return (await s.findAll("row")).map((r) => r.name).filter((n) => !before.includes(n));

// Leave out a step, then export; screenplay_record takes the file
const off = (await journal.entries()).filter((e) => e.code.includes("Settings"));
await journal.drop(off.map((e) => e.id));
return journal.export("demo.ts");`;

/** The reply in fields, as screenplay_run declares it: the type of RunReport in run.ts. */
const RUN_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    steps: {
      type: "array",
      items: {
        type: "object",
        properties: {
          n: { type: "integer" },
          id: { type: "integer" },
          call: { type: "string" },
          line: { type: "integer" },
          ok: { type: "boolean" },
          changed: { type: "array", items: { type: "string" } },
        },
        required: ["n", "call", "ok", "changed"],
      },
    },
    output: { type: "array", items: { type: "string" } },
    returned: {},
    error: {
      type: "object",
      properties: { line: { type: "integer" }, message: { type: "string" } },
      required: ["message"],
    },
    view: {
      type: "object",
      properties: { url: { type: "string" }, title: { type: "string" } },
      required: ["url", "title"],
    },
    truncated: { type: "boolean" },
    resources: { type: "array", items: { type: "string" } },
  },
  required: ["ok", "steps", "output"],
} as const;

/** An optional key. */
const opt = Schema.optional;
/** Text, or a number a model sent for it: 12 for "12". */
const Text = Schema.Union([
  Schema.String,
  Schema.Finite.pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transform({ decode: String, encode: Number }),
    ),
  ),
]).annotate({ expected: "string" });
/**
 * A number, or the numeric string a model sent for it: "2" for 2. A string that does not read as a
 * number is refused rather than passed on as NaN: "NaN", "Infinity", and "", which Number reads as 0.
 */
const Num = Schema.Union([
  Schema.Finite,
  Schema.String.check(
    Schema.isPattern(/^\s*[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?\s*$/i, { expected: "number" }),
  ).pipe(Schema.decodeTo(Schema.Finite, SchemaTransformation.numberFromString)),
]).annotate({ expected: "number" });
/** A wait. A negative one, like NaN, would give up before it started. */
const Millis = Num.check(Schema.isGreaterThanOrEqualTo(0, { expected: "0 or more milliseconds" }));
/** Which of several equally good matches: 1 is the best one. */
const Nth = Num.check(
  Schema.isInt({ expected: "a whole number" }),
  Schema.isGreaterThanOrEqualTo(1, { expected: "1 or more" }),
);
/** Optional UserScenarioConfig override: JSON string or plain object. */
const ConfigArg = Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.Unknown)]);
/** Seconds into a take: 4.2, "4.2", or "4.2s". */
const FrameSeconds = Schema.Union([
  Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0, { expected: "0 or more seconds" })),
  Schema.String.check(
    Schema.isPattern(/^\s*\d+(\.\d+)?\s*s?\s*$/i, {
      expected: 'seconds, such as 4.2 or "4.2s"',
    }),
  ).pipe(
    Schema.decodeTo(
      Schema.Finite,
      SchemaTransformation.transform({
        decode: (s) => Number(s.replace(/s\s*$/i, "").trim()),
        encode: (n) => `${n}s`,
      }),
    ),
  ),
]).annotate({ expected: 'seconds, such as 4.2 or "4.2s"' });

const inlineImages = {
  type: "boolean",
  description:
    "Include image bytes (default true). Set false to fetch images later with resources/read using the returned resources URIs.",
};
const inspect = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const interact = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};
const modify = { ...interact, openWorldHint: false };

// Each tool's inputSchema, as the client sees it, next to the schema its arguments are decoded
// with. Unknown keys are ignored, as they always were. Code mode's nine (rehearsal + studio) come
// first; the classic per-step tools after them are listed only with `--tools all`.
export const TOOLS = [
  {
    name: "screenplay_run",
    annotations: interact,
    description: RUN_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        inlineImages,
        code: { type: "string", description: "The script. Omit it to only look." },
        timeout: {
          type: "integer",
          minimum: 1,
          maximum: MAX_TIMEOUT_MS,
          description: "Milliseconds the script may run, counted from when it starts",
        },
        screenshot: { type: "boolean", description: "Include the screenshot (default true)" },
      },
    },
    outputSchema: RUN_OUTPUT_SCHEMA,
    input: Schema.Struct({
      inlineImages: opt(Schema.Boolean),
      code: opt(Schema.String),
      screenshot: opt(Schema.Boolean),
      timeout: opt(Schema.Finite),
    }),
  },
  {
    name: "screenplay_dry_run",
    annotations: interact,
    outputSchema: outputSchema("dry_run"),
    description:
      "Run a scenario at recording pace without capturing, and return the contact sheet of every step. A dry run that passes is a recording that will pass. screenplay_record reviews a take the same way, so use this only when a take is expensive to repeat.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        fast: {
          type: "boolean",
          description: "Skip pacing. Quicker, but not the run the recording will be",
        },
        scale: {
          type: "number",
          description: "Screenshot scale for the sheet, e.g. 0.35 (cheaper to look at)",
        },
      },
      required: ["file"],
    },
    input: Schema.Struct({ file: Text, fast: opt(Schema.Boolean), scale: opt(Num) }),
  },
  {
    name: "screenplay_record",
    annotations: interact,
    outputSchema: outputSchema("record"),
    description:
      "Record a scenario (or export and record the active session in 1 pass with fromSession:true), optionally render the video or a fast draft, and review the take. Returns the take folder, video path, warnings, step sheet, and keyframe sheet.",
    inputSchema: {
      type: "object",
      properties: {
        inlineImages,
        file: {
          type: "string",
          description:
            "Scenario file to record (or target path to write when fromSession:true; defaults to a fresh .screenplay/session-<id>.ts)",
        },
        fromSession: {
          type: "boolean",
          description:
            "Export the active session journal with verify:false and immediately record on the warm session browser in 1 pass (no redundant verify replay)",
        },
        render: {
          type: "boolean",
          description:
            "Render after capture (default true). false: capture raw take + steps.jpg only, then inspect/edit with screenplay_preview_sheet, screenplay_edits, and screenplay_render",
        },
        presets: {
          type: "array",
          items: { type: "string", enum: presetNames },
          description: `Also write one file per preset, named <take>/<preset>.<format>: ${presetNames.map((n) => `${n}, ${presets[n].description}`).join("; ")}`,
        },
        chapter: {
          anyOf: [
            { type: "string" },
            { type: "number" },
            { type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }] } },
          ],
          description:
            "In a scenario with chapters: record only this chapter (a name or a number from 1), or these, and keep the take's others",
        },
        from: {
          anyOf: [{ type: "string" }, { type: "number" }],
          description: "In a scenario with chapters: record this chapter and every one after it",
        },
        take: {
          type: "string",
          description:
            "The take folder chapter and from record into. Default the newest take of the scenario in recordings/",
        },
        draft: {
          type: "boolean",
          description:
            "Render a quick ~650ms half-res draft MP4 instead of full 1080p60: <take>/draft.mp4, at most 30 fps, no motion blur. Takes no presets. Render with screenplay_render without draft for the final video",
        },
      },
    },
    input: Schema.Struct({
      inlineImages: opt(Schema.Boolean),
      file: opt(Text),
      fromSession: opt(Schema.Boolean),
      render: opt(Schema.Boolean),
      presets: opt(Schema.Array(PresetName)),
      chapter: opt(Schema.Union([Text, Schema.Array(Text)])),
      from: opt(Text),
      take: opt(Text),
      draft: opt(Schema.Boolean),
    }),
  },
  {
    name: "screenplay_preview_sheet",
    annotations: inspect,
    outputSchema: outputSchema("preview_sheet"),
    description:
      "Render a labelled multi-frame visual QA JPEG sheet of a take in ~60-150ms with zero video encoding. Accepts optional unsaved config overrides (look, zooms, overlays, cut/freeze/speed edits) to iterate rapidly before running screenplay_render.",
    inputSchema: {
      type: "object",
      properties: {
        dir: {
          type: "string",
          description: "Take folder path containing manifest.json or take.json",
        },
        config: {
          anyOf: [{ type: "string" }, { type: "object" }],
          description: "Optional unsaved UserScenarioConfig overrides (JSON string or object)",
        },
        count: {
          type: "integer",
          minimum: 1,
          maximum: 16,
          description: "Number of frames to sample across the take (default 9, max 16)",
        },
        timestamps: {
          type: "array",
          items: { type: "number" },
          description: "Exact video timestamps in seconds (1 to 16) instead of automatic sampling",
        },
        width: {
          type: "integer",
          minimum: 1,
          maximum: 2048,
          description: "Width of each tile in pixels (default 480, max 2048)",
        },
        columns: {
          type: "integer",
          minimum: 1,
          description: "Number of tiles per row",
        },
        grid: {
          type: "boolean",
          description: "Overlay a rule-of-thirds composition grid on each tile",
        },
      },
      required: ["dir"],
    },
    input: Schema.Struct({
      dir: Text,
      config: opt(ConfigArg),
      count: opt(Nth),
      timestamps: opt(Schema.Array(Num)),
      width: opt(Nth),
      columns: opt(Nth),
      grid: opt(Schema.Boolean),
    }),
  },
  {
    name: "screenplay_edits",
    annotations: modify,
    outputSchema: outputSchema("edits"),
    description:
      "Inspect, add, replace, remove, or clear render-time edits saved on a take (zooms, captions, spotlights, callouts, plus timing edits: cut, freeze, speed). Validates with the config schema and take timeline before saving to manifest.json (or take.json), and returns an instant ~60ms preview sheet when mutating.",
    inputSchema: {
      type: "object",
      properties: {
        inlineImages,
        dir: {
          type: "string",
          description: "Take folder path containing manifest.json or take.json",
        },
        add: {
          type: "array",
          items: { type: "object" },
          description:
            "Edit objects to append (zoom, caption, spotlight, callout, cut, freeze, speed)",
        },
        replace: {
          type: "array",
          items: { type: "object" },
          description: "Edit objects to replace all saved edits on the take",
        },
        removeIndices: {
          type: "array",
          items: { type: "integer", minimum: 1 },
          description: "1-based indices into saved renderConfig.edits to remove",
        },
        clear: {
          type: "boolean",
          description: "Clear all saved edits on the take",
        },
        preview: {
          type: "boolean",
          description:
            "Render and return an instant preview sheet JPEG (default true when mutating, false when listing)",
        },
      },
      required: ["dir"],
    },
    input: Schema.Struct({
      inlineImages: opt(Schema.Boolean),
      dir: Text,
      add: opt(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
      replace: opt(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
      removeIndices: opt(Schema.Array(Nth)),
      clear: opt(Schema.Boolean),
      preview: opt(Schema.Boolean),
    }),
  },
  {
    name: "screenplay_frame",
    annotations: inspect,
    outputSchema: outputSchema("frame"),
    description:
      "Inspect one exact timestamp of a captured take as the page was captured, with optional CSS pixel grid, camera/spotlight/callout/cursor boxes, and the list of named elements and active overlays at that moment. Useful for aiming zooms, callouts, redaction boxes, and temporal cuts.",
    inputSchema: {
      type: "object",
      properties: {
        dir: {
          type: "string",
          description: "Take folder path containing manifest.json or take.json",
        },
        at: {
          anyOf: [{ type: "number" }, { type: "string" }],
          description: 'Timestamp in seconds into the video, e.g. 4.2 or "4.2s"',
        },
        config: {
          anyOf: [{ type: "string" }, { type: "object" }],
          description: "Optional unsaved UserScenarioConfig override (JSON string or object)",
        },
        grid: {
          type: "boolean",
          description: "Draw the 50px CSS pixel coordinate grid on the image (default true)",
        },
        boxes: {
          type: "boolean",
          description:
            "Draw camera, spotlight, callout, and cursor overlay boxes on the image (default true)",
        },
        chapter: {
          anyOf: [{ type: "string" }, { type: "number" }],
          description:
            "For a chaptered take, the chapter name or 1-based number that `at` counts from",
        },
      },
      required: ["dir", "at"],
    },
    input: Schema.Struct({
      dir: Text,
      at: FrameSeconds,
      config: opt(ConfigArg),
      grid: opt(Schema.Boolean),
      boxes: opt(Schema.Boolean),
      chapter: opt(Text),
    }),
  },
  {
    name: "screenplay_render",
    annotations: modify,
    outputSchema: outputSchema("render"),
    description:
      "Render (or re-render) a captured take into final MP4/WebM/GIF/WebP video(s), subtitles, or a fast draft without re-recording. Returns output file paths, duration, render time, warnings, active zooms/captions/spotlights/callouts/temporal edits, and the keyframe sheet JPEG.",
    inputSchema: {
      type: "object",
      properties: {
        inlineImages,
        dir: {
          type: "string",
          description: "Take folder path containing manifest.json or take.json",
        },
        out: {
          type: "string",
          description:
            "Output file path (.mp4, .webm, .gif, .webp, .vtt, or .srt); extension selects format",
        },
        preset: {
          type: "string",
          enum: presetNames,
          description: `Built-in preset: ${presetNames.map((n) => `${n} (${presets[n].description})`).join("; ")}`,
        },
        outputs: {
          type: "array",
          items: {
            type: "object",
            properties: {
              preset: { type: "string", enum: presetNames },
              file: { type: "string" },
            },
          },
          description: "Write multiple outputs in one render, each with optional preset and file",
        },
        draft: {
          type: "boolean",
          description:
            "Render a fast half-res draft MP4 (<=30 fps, no motion blur, does not save look unless saveLook:true)",
        },
        config: {
          anyOf: [{ type: "string" }, { type: "object" }],
          description: "Optional UserScenarioConfig overrides (JSON string or object)",
        },
        contactSheet: {
          type: "boolean",
          description: "Generate and return the keyframe contact sheet JPEG (default true)",
        },
        saveLook: {
          type: "boolean",
          description:
            "Save config overrides to the take's renderConfig (default true for full renders, false for drafts)",
        },
      },
      required: ["dir"],
    },
    input: Schema.Struct({
      inlineImages: opt(Schema.Boolean),
      dir: Text,
      out: opt(Text),
      preset: opt(PresetName),
      outputs: opt(Schema.Array(OutputSpec)),
      draft: opt(Schema.Boolean),
      config: opt(ConfigArg),
      contactSheet: opt(Schema.Boolean),
      saveLook: opt(Schema.Boolean),
    }),
  },
  {
    name: "screenplay_start",
    annotations: interact,
    description:
      "Start (or restart) the session. Optional for web: the first step or look starts one on its own. Use it to log in through a scenario's explore.setup, to open a start URL, to watch the browser (headed), or to rehearse an Electron app (launched hidden) or native desktop app (attached in the background via app path, macOS bundleId, or running app name).",
    inputSchema: {
      type: "object",
      properties: {
        app: {
          type: "string",
          description:
            "A desktop app to rehearse instead of a web page: an Electron .app/.exe (launched hidden), or a native app's .app/.exe, macOS bundleId (e.g. com.apple.TextEdit), or running app name",
        },
        appArgs: {
          type: "array",
          items: { type: "string" },
          description: "Arguments for an Electron app, such as a folder to open",
        },
        driver: {
          type: "string",
          enum: ["auto", "electron", "native"],
          description: 'With app: "auto" (default), "electron", or "native"',
        },
        cua: {
          type: "boolean",
          description:
            "With a native macOS app, opt in to Cua Driver routes for menu items disabled in the background (default false)",
        },
        scenario: {
          type: "string",
          description:
            "Scenario file whose config and explore.setup (login) the session should use",
        },
        url: { type: "string", description: "Page to open once the session is up" },
        headed: { type: "boolean", description: "Show the browser window (needs a display)" },
        viewport: {
          type: "string",
          description: "Browser size, e.g. 1920x1080, or phone or tablet for a mobile, touch page",
        },
      },
    },
    input: Schema.Struct({
      scenario: opt(Text),
      url: opt(Text),
      headed: opt(Schema.Boolean),
      viewport: opt(Text),
      app: opt(Text),
      appArgs: opt(Schema.Array(Text)),
      driver: opt(Schema.Literals(["auto", "electron", "native"])),
      cua: opt(Schema.Boolean),
    }),
  },
  {
    name: "screenplay_stop",
    annotations: { ...modify, idempotentHint: true },
    outputSchema: outputSchema("stop"),
    description: "Close the browser session.",
    inputSchema: { type: "object", properties: {} },
    input: Schema.Struct({}),
  },
  {
    name: "screenplay_do",
    annotations: interact,
    description:
      "Take one step in the live browser, journal it as a scenario line, and see the result: what changed, and the numbered view with its screenshot.",
    inputSchema: {
      type: "object",
      properties: {
        verb: { type: "string", enum: VERBS },
        target: { type: "string", description: TARGET_HELP },
        text: {
          type: "string",
          description:
            "type: the text to type. Omit target to type into the focused element. drag: where to drop. select: the option's value or label, or label=…, value=…, index=N. upload: the file's path. callout: the label.",
        },
        nth: {
          type: "number",
          description: "Pick the n-th of several equally good plain-word matches",
        },
        role: { type: "string", description: "Only consider elements with this ARIA role" },
        timeout: {
          type: "number",
          description: "wait-for / wait-url: milliseconds to wait (default 30000)",
        },
        gone: { type: "boolean", description: "wait-for: wait until the text disappears" },
        screenshot: {
          type: "boolean",
          description: "Include the numbered screenshot (default true)",
        },
      },
      required: ["verb"],
    },
    input: Schema.Struct({
      verb: Schema.Literals(VERBS),
      target: opt(Schema.NullOr(Text)),
      text: opt(Text),
      nth: opt(Nth),
      role: opt(Text),
      timeout: opt(Millis),
      gone: opt(Schema.Boolean),
      screenshot: opt(Schema.Boolean),
    }),
  },
  {
    name: "screenplay_look",
    annotations: { ...inspect, openWorldHint: true },
    description:
      "Show the current page: every on-screen element numbered and grouped by region, what each does, and a screenshot with the same numbers. Off-screen content is summarised as its headings.",
    inputSchema: {
      type: "object",
      properties: {
        filter: {
          type: "string",
          description: "Only elements whose name contains this text (searches off-screen too)",
        },
        role: { type: "string", description: "Only this ARIA role" },
        all: { type: "boolean", description: "List off-screen elements too" },
        screenshot: {
          type: "boolean",
          description: "Include the numbered screenshot (default true)",
        },
      },
    },
    input: Schema.Struct({
      filter: opt(Text),
      role: opt(Text),
      all: opt(Schema.Boolean),
      screenshot: opt(Schema.Boolean),
    }),
  },
  {
    name: "screenplay_mark",
    annotations: { ...modify, destructiveHint: false },
    description:
      'Mark a point in the journal. "start": the recording begins here; steps before it were looking around. "setup": unrecorded preparation begins (before "start"). Any other name is a labelled beat.',
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    input: Schema.Struct({ name: Text }),
  },
  {
    name: "screenplay_journal",
    annotations: modify,
    description:
      "Show every step taken and where it lands in the export (explore, setup, record, detour, drop, failed), or override: drop/keep/setup step ids, or clear.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["drop", "keep", "setup", "clear"] },
        ids: {
          type: "array",
          items: { type: "number" },
          description: "Step ids (the #N in each step's first line)",
        },
      },
    },
    input: Schema.Struct({
      action: opt(Schema.Literals(["drop", "keep", "setup", "clear"])),
      ids: opt(Schema.Array(Num)),
    }),
  },
  {
    name: "screenplay_export",
    annotations: interact,
    description:
      "Replay the kept steps in a fresh tab to prove the path, then write them as a scenario file. Into an existing file, only the marked steps block is replaced.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "Scenario file to write, e.g. demo.ts" },
        name: { type: "string", description: "Scenario name (defaults to the file name)" },
        from: {
          type: "string",
          description:
            "Inherit config and login from this scenario (defaults to the one the session started with)",
        },
        verify: { type: "boolean", description: "Replay before writing (default true)" },
        force: { type: "boolean", description: "Overwrite the whole file" },
      },
      required: ["file"],
    },
    input: Schema.Struct({
      file: Text,
      name: opt(Text),
      from: opt(Text),
      verify: opt(Schema.Boolean),
      force: opt(Schema.Boolean),
    }),
  },
] as const;

type Tool = (typeof TOOLS)[number];

/** The per-step tools, for a host that scripts MCP itself. A script does all of it through `s` and `journal`. */
const CLASSIC: ReadonlySet<Tool["name"]> = new Set([
  "screenplay_do",
  "screenplay_look",
  "screenplay_mark",
  "screenplay_journal",
  "screenplay_export",
]);

/** The tools a server with this set lists. */
export const toolsFor = (set: ToolSet): ReadonlyArray<Tool> =>
  TOOLS.filter((t) => set === "all" || !CLASSIC.has(t.name));

/** The tools as `tools/list` shows them. */
export const toolDefinitions = (set: ToolSet) =>
  toolsFor(set).map(({ input: _input, ...tool }) => tool);
type Args<N extends Tool["name"]> = Extract<Tool, { name: N }>["input"]["Type"];

/** Sessions this server started, so it can close them when the client goes away. */
let startedPid: number | undefined;

const session = Effect.fnUntraced(function* (
  opts: { scenario?: string; url?: string; config?: UserScenarioConfig } = {},
) {
  const before = yield* currentSession();
  const info = yield* ensureSessionInfo({ ...opts, log });
  if (info.pid !== before?.pid) startedPid = info.pid;
  return info;
});

const stopSession = Effect.gen(function* () {
  const info = yield* currentSession();
  if (!info) return false;
  yield* stopDaemon(info.pid, info.controlPort);
  clearSession();
  if (info.pid === startedPid) startedPid = undefined;
  return true;
});

function image(file: string | undefined): Content[] {
  if (!file || !existsSync(file)) return [];
  const mimeType = file.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg";
  return [{ type: "image", data: readFileSync(file), mimeType }];
}

const parseConfigArg = Effect.fnUntraced(function* (
  input: string | Record<string, unknown> | undefined,
  source: string,
): Effect.fn.Return<UserScenarioConfig | undefined, ConfigError> {
  if (input === undefined) return undefined;
  const parsed =
    typeof input === "string"
      ? yield* Effect.try({
          try: (): unknown => JSON.parse(input),
          catch: (e) =>
            new ConfigError({ message: `${source} is not valid JSON: ${messageOf(e)}.` }),
        })
      : input;
  return yield* decodeUserConfig(parsed, source);
});

const readRawManifest = Schema.decodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const saveSingleLook = (manifestPath: string, look: UserScenarioConfig) =>
  Effect.gen(function* () {
    const { decodeManifest } = yield* Effect.promise(() => import("./schema/manifest.js"));
    const { renderConfig: _old, ...raw } = yield* Effect.try({
      try: () => readRawManifest(readFileSync(manifestPath, "utf8")),
      catch: (cause) =>
        new RenderError({
          message: `${manifestPath} is not valid JSON: ${messageOf(cause)}`,
          recording: dirname(manifestPath),
          cause,
        }),
    });
    yield* decodeManifest(raw, manifestPath);
    const { version, createdAt, config, ...rest } = raw;
    const next = Object.keys(look).length
      ? { version, createdAt, config, renderConfig: look, ...rest }
      : raw;
    writeFileSync(`${manifestPath}.tmp`, JSON.stringify(next, null, 2));
    renameSync(`${manifestPath}.tmp`, manifestPath);
  });

const readSavedLook = (lookFile: string): UserScenarioConfig | undefined => {
  if (!existsSync(lookFile)) return undefined;
  return Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ renderConfig: opt(Look) })))(
    readFileSync(lookFile, "utf8"),
  ).renderConfig;
};

/** A daemon reply as tool content: the text, then the numbered screenshot. */
function reply(r: CommandReply, withShot = true): ToolResult {
  // The image travels in the reply, so its path is noise; the page size it shows is not.
  const lines = withShot
    ? r.lines.map((l) =>
        l.startsWith("view: ") ? l.replace(/^view: \S+ \(/, "screenshot below (") : l,
      )
    : r.lines;
  return {
    content: [
      { type: "text", text: lines.filter(Boolean).join("\n") },
      ...(withShot ? image(r.view) : []),
    ],
    isError: !r.ok,
  };
}

const tail = (s: string, n = 30) => s.trim().split("\n").slice(-n).join("\n");

/** Warnings go in the result only when there are some, as the CLI prints them. */
const warn = (w: string[]) => (w.length ? { warnings: w } : {});

/**
 * A long job's log: written to stderr as it runs, where the client keeps the server's log, and
 * kept for the reply, whose text ends with it. A render's progress counts up on one line; the
 * reply keeps where it ended.
 *
 * `capture` keeps what the scenario prints to stdout as well, line by line among the job's own
 * lines, as a terminal would show them: an agent that adds a console.log to its scenario reads it
 * in the reply. The server's stderr has it too (see ProtocolStdio).
 */
function jobLog(notify?: (message: string) => void) {
  const take: {
    dir?: string;
    sourceFrame?: string;
    config?: UserScenarioConfig;
    rendering?: boolean;
  } = {};
  let step = 0;
  let percent = -1;
  const onFailureFrame = (file: string) => {
    take.sourceFrame = file;
  };
  const onStep = (name: string) => notify?.(`Step ${++step}: ${name}`);
  const lines: string[] = [];
  const say = (s: string) => {
    lines.push(s);
    log(s);
    notify?.(s);
  };
  const progress = (done: number, total: number) => {
    if (total <= 0) return;
    const now = Math.floor((100 * done) / total);
    if (now <= percent) return;
    percent = now;
    notify?.(`Rendering frame ${done}/${total}`);
    if (done === total) lines.push(`  frame ${done}/${total}`);
  };
  let open = "";
  // A line rewritten with \r, as progress is, is kept as it ended.
  const keep = (line: string) => lines.push(line.split("\r").pop()!);
  const printed = (text: string) => {
    const parts = (open + text).split("\n");
    open = parts.pop()!;
    parts.forEach(keep);
  };
  const capture = <A, E, R>(job: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => strayOutput.add(printed)),
      () => job,
      () =>
        Effect.sync(() => {
          strayOutput.delete(printed);
          if (open) keep(open);
        }),
    );
  return { lines, say, progress, capture, onStep, onFailureFrame, take };
}

/** The scenario file, and the runner. Loaded by the tools that run a scenario: they bring in Playwright and tsx. */
const scenarioAt = (file: string) =>
  Effect.gen(function* () {
    const [{ importScenario }, runner] = yield* Effect.promise(() =>
      Promise.all([import("./load-scenario.js"), import("./runner/index.js")]),
    );
    const path = resolve(file);
    const scenario = yield* importScenario(path);
    return { runner, path, scenario };
  });

/** What a tool does with its arguments. A failure is the tool's error result, with its message. */
type Handler<N extends Tool["name"]> = (
  a: Args<N>,
  resources: TakeResources,
  job: ReturnType<typeof jobLog>,
) => Effect.Effect<
  ToolResult,
  Error,
  Ffmpeg | Worker.WorkerPlatform | ChildProcessSpawner.ChildProcessSpawner
>;

const handlers: { [N in Tool["name"]]: Handler<N> } = {
  screenplay_start: (a) =>
    Effect.gen(function* () {
      yield* stopSession;
      const config: UserScenarioConfig = {};
      if (a.headed) config.browser = { headless: false };
      if (a.viewport) {
        const named = Object.hasOwn(viewports, a.viewport)
          ? viewports[a.viewport as keyof typeof viewports]
          : undefined;
        const [width, height] = a.viewport.split("x").map(Number);
        config.viewport = named ? { ...named } : { width, height };
      }
      if (a.app) {
        const { appConfigFromArg } = yield* Effect.promise(() => import("./native/driver.js"));
        config.app = appConfigFromArg(a.app, {
          driver: a.driver,
          cua: a.cua,
          args: a.appArgs,
        });
      }
      const info = yield* session({
        scenario: a.scenario ? resolve(a.scenario) : undefined,
        url: a.url,
        config,
      });
      const r = yield* sessionCommand(info, (daemon) => daemon.Look({}));
      // A scenario may only set the browser up, so a login is mentioned only when one failed.
      const head = `Session started${info.app ? ` on ${info.app.name}, hidden` : ""}${a.scenario ? ` with ${a.scenario}` : ""}${info.setupError ? `. Login setup FAILED: ${info.setupError}` : ""}.`;
      const out = reply(r);
      out.content[0] = {
        type: "text",
        text: `${head}\n${(out.content[0] as { text: string }).text}`,
      };
      if (info.setupError) out.isError = true;
      return out;
    }),
  screenplay_look: (a) =>
    Effect.gen(function* () {
      const info = yield* session();
      return reply(
        yield* sessionCommand(info, (daemon) =>
          daemon.Look({ filter: a.filter, role: a.role, all: a.all, view: a.screenshot }),
        ),
        a.screenshot !== false,
      );
    }),
  screenplay_do: (a) =>
    Effect.gen(function* () {
      const verb = a.verb;
      const args: string[] = [];
      if (a.target !== undefined && a.target !== null && a.target !== "") args.push(a.target);
      if (verb === "type" || verb === "callout") {
        if (a.text === undefined)
          return {
            content: [{ type: "text", text: `${verb} needs text.` }],
            isError: true,
          } satisfies ToolResult;
        args.push(a.text);
      }
      // The second end of a drag, a select's option, an upload's file, or a native set-value/set-range value.
      if (
        (verb === "drag" ||
          verb === "select" ||
          verb === "upload" ||
          verb === "set-value" ||
          verb === "set-range") &&
        a.text !== undefined
      )
        args.push(verb === "upload" ? resolve(a.text) : a.text);
      const isWait = verb === "wait-for" || verb === "wait-url";
      const info = yield* session();
      const r = yield* sessionCommand(info, (daemon) =>
        daemon.Do({
          verb,
          args,
          role: a.role,
          nth: a.nth,
          gone: a.gone,
          timeout: isWait ? (a.timeout ?? 30000) : undefined,
          view: a.screenshot,
        }),
      );
      return reply(r, a.screenshot !== false);
    }),
  screenplay_run: (a, resources) =>
    Effect.gen(function* () {
      const timeoutMs = yield* runBudget(a.timeout, "timeout");
      const info = yield* session();
      const result = (r: CommandReply, report: RunReport): ToolResult => {
        const inline = a.screenshot !== false && a.inlineImages !== false;
        return {
          ...reply(r, inline),
          structuredContent:
            r.view && a.screenshot !== false
              ? { ...report, resources: resources.view(r.view) }
              : report,
        };
      };
      // No code: only the view, as screenplay_look shows it.
      if (!a.code?.trim()) {
        const r = yield* sessionCommand(info, (daemon) => daemon.Look({ view: a.screenshot }));
        return result(r, lookReport(r));
      }
      const ran = yield* runCode(a.code, {
        timeoutMs,
        state: readScriptState(),
        screenshot: a.screenshot,
      }).pipe(Effect.provide(Rehearsal.layer(info)));
      const saved = yield* Effect.try({
        try: () => writeScriptState(ran.state),
        catch: (cause) => new ConfigError({ message: `State was not saved: ${messageOf(cause)}` }),
      }).pipe(Effect.result);
      if (Result.isFailure(saved)) {
        // The steps already ran. Don't invite the client to repeat them on a storage failure.
        const note = saved.failure.message;
        ran.lines.push(note);
        return result(ran, { ...ran.report, output: [...ran.report.output, note] });
      }
      return result(ran, ran.report);
    }),
  screenplay_mark: (a) =>
    Effect.gen(function* () {
      const info = yield* session();
      return reply(
        yield* sessionCommand(info, (daemon) => daemon.Do({ verb: "mark", args: [a.name] })),
        false,
      );
    }),
  screenplay_journal: (a) =>
    Effect.gen(function* () {
      const info = yield* session();
      return reply(
        yield* sessionCommand(info, (daemon) =>
          daemon.Journal({ action: a.action, ids: a.ids ?? [] }),
        ),
        false,
      );
    }),
  screenplay_export: (a) =>
    Effect.gen(function* () {
      const info = yield* session();
      const r = yield* sessionCommand(info, (daemon) => daemon.Export(exportRequest(a)));
      // The CLI's next-step hint, in tool terms.
      r.lines = r.lines.map((l) =>
        l.startsWith("Next: screenplay record")
          ? `Next: screenplay_record {file: ${JSON.stringify(a.file)}}, then read its warnings and step sheet.`
          : l,
      );
      return reply(r, false);
    }),
  screenplay_dry_run: (a, resources, job) =>
    Effect.gen(function* () {
      const ran = yield* Effect.gen(function* () {
        const { runner, path, scenario } = yield* scenarioAt(a.file);
        const config: UserScenarioConfig = { dryRun: a.scale ? { scale: a.scale } : {} };
        return yield* runner.dryRun(scenario, {
          outDir: runner.defaultOutDir(path, scenario.config.name),
          config,
          log: job.say,
          fast: a.fast || undefined,
        });
      }).pipe(job.capture, Effect.result);
      // A run that could not start or finish says why under what it logged.
      if (Result.isFailure(ran))
        return text(
          `✗ dry-run did not finish\n${tail([...job.lines, failureText(ran.failure)].join("\n"), 40)}`,
        );
      const res = ran.success;
      const sheet = res.contactSheet;
      const summary = `${res.error ? `✗ failed: ${res.error}` : `✓ ${res.steps.length} steps ran`}\n${tail(job.lines.join("\n"), 40)}\ncontact sheet: ${sheet ?? "none"}`;
      return {
        structuredContent: {
          ...res,
          ok: !res.error,
          error: res.error ? { message: res.error } : undefined,
          resources: resources.publish(res.outDir, res.warnings, [sheet]),
        },
        content: [{ type: "text", text: summary }, ...image(sheet)],
        isError: !!res.error,
      } satisfies ToolResult;
    }),
  screenplay_record: (a, resources, job) =>
    Effect.gen(function* () {
      // Said before the take, not after it.
      if (!a.file && !a.fromSession)
        return text(
          "✗ screenplay_record needs file, or fromSession: true to export and record the active session.",
        );
      if (a.draft && a.presets?.length)
        return text(
          "✗ A draft is one file, so it takes no presets. Record with presets and without draft.",
        );
      const result = yield* Effect.gen(function* () {
        const scenarioFile = a.file ?? `.screenplay/session-${randomUUID()}.ts`;
        if (a.fromSession) {
          const info = yield* session();
          const exp = yield* sessionCommand(info, (daemon) =>
            daemon.Export(
              exportRequest({
                file: scenarioFile,
                verify: false,
              }),
            ),
          );
          if (!exp.ok)
            return yield* new UsageError({
              message: exp.lines.filter(Boolean).join("\n") || "Session export failed.",
            });
          for (const line of exp.lines) if (line) job.say(line);
        }
        const { runner, path, scenario } = yield* scenarioAt(scenarioFile);
        const only =
          a.chapter === undefined ? [] : typeof a.chapter === "string" ? [a.chapter] : a.chapter;
        const chapters = only.length || a.from !== undefined ? { only, from: a.from } : undefined;
        const { latestTake } = yield* Effect.promise(() => import("./runner/chapters.js"));
        const name = scenario.config.name ?? path.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "");
        const outDir =
          a.take ??
          (chapters ? latestTake(name) : runner.defaultOutDir(path, scenario.config.name));
        if (!outDir)
          return yield* new UsageError({
            message: `chapter and from record into a take recorded in chapters, and recordings/ has none of "${name}". Record every chapter first, or name the take.`,
          });
        // The command that records chapters again, in this tool's terms.
        const rerecord = (which: { chapters: number[] } | { from: number }) =>
          `screenplay_record {file: ${JSON.stringify(scenarioFile)}, ${"from" in which ? `from: ${which.from}` : `chapter: [${which.chapters.join(", ")}]`}, take: ${JSON.stringify(outDir)}}`;
        job.take.dir = resolve(outDir);
        const rec = yield* runner.record(scenario, {
          outDir,
          onStep: job.onStep,
          log: job.say,
          chapters,
          scenarioFile,
          rerecord,
        });
        const sheets = rec.chapters?.map((c) => ({
          chapter: c.chapter,
          name: c.name,
          steps: c.stepSheet,
          frames: c.frames,
        }));
        const exported = a.fromSession ? { scenarioFile: path } : {};
        if (a.render === false) {
          return sheets
            ? {
                ...exported,
                outDir: rec.outDir,
                take: rec.manifestPath,
                chapters: sheets,
                sheets: sheets.flatMap((c) => (c.steps ? [c.steps] : [])),
                ...warn(rec.warnings),
              }
            : {
                ...exported,
                outDir: rec.outDir,
                manifest: rec.manifestPath,
                steps: rec.stepSheet,
                frames: rec.manifest.frames.length,
                ...warn(rec.warnings),
              };
        }
        const { render } = yield* Effect.promise(() => import("./compositor/render.js"));
        const extra = (a.presets ?? []).map((preset) => ({ preset }));
        job.take.rendering = true;
        const res = yield* render({
          recordingDir: rec.outDir,
          outputs: extra.length ? [...(scenario.config.outputs ?? [{}]), ...extra] : undefined,
          draft: a.draft || undefined,
          contactSheet: true,
          log: job.say,
          onProgress: job.progress,
          onFailureFrame: job.onFailureFrame,
        });
        const files =
          res.outputs.length > 1
            ? {
                outputs: res.outputs.map((o) => ({
                  video: o.file,
                  keyframes: o.contactSheet,
                  preset: o.preset,
                  size: `${o.width}x${o.height}`,
                  fps: o.fps,
                  bytes: o.bytes,
                })),
              }
            : {};
        const zooms = {
          ...(res.temporal?.length ? { temporal: res.temporal } : {}),
          ...(res.zooms.length ? { zooms: res.zooms } : {}),
          ...(res.captions.length ? { captions: res.captions } : {}),
          ...(res.spotlights.length ? { spotlights: res.spotlights } : {}),
          ...(res.callouts.length ? { callouts: res.callouts } : {}),
          ...(res.timeline.length ? { timeline: res.timeline } : {}),
        };
        // A take in chapters: where each starts in the video, its step sheet if recorded this time, and the YouTube list.
        const listed = res.chapters && {
          chapters: res.chapters.map((c) => ({
            ...c,
            ...sheets?.find((r) => r.chapter === c.chapter),
          })),
          youtube: res.youtube,
        };
        const shown = sheets
          ? { sheets: sheets.flatMap((c) => (c.steps ? [c.steps] : [])) }
          : { steps: rec.stepSheet };
        const subtitles = res.subtitles.length ? { subtitles: res.subtitles } : {};
        return {
          ...exported,
          outDir: rec.outDir,
          video: res.outFile,
          ...shown,
          keyframes: res.contactSheet,
          durationMs: res.durationMs,
          ...files,
          ...subtitles,
          ...listed,
          ...zooms,
          ...warn([...rec.warnings, ...res.warnings]),
        };
      }).pipe(job.capture);
      const sheets =
        "sheets" in result ? (result.sheets ?? []) : ["steps" in result ? result.steps : undefined];
      const which =
        "sheets" in result
          ? "the step sheet of each chapter recorded (up to 4), each tile numbered chapter.step"
          : "the step sheet (one labelled frame per step)";
      const keyframes = "keyframes" in result ? result.keyframes : undefined;
      const sheetsByOutput =
        "outputs" in result ? (result.outputs?.map((o) => o.keyframes) ?? []) : [];
      const summary = `${JSON.stringify(result, null, 2)}\n${tail(job.lines.join("\n"), 12)}\n${a.inlineImages === false ? "Available via resources/read" : "Images"}: ${which}${keyframes ? ", then the keyframe sheet of the finished video" : ""}.`;
      return {
        structuredContent: {
          ok: true,
          ...result,
          resources: resources.publish(result.outDir, result.warnings ?? [], [
            ...sheets,
            ...new Set([keyframes, ...sheetsByOutput]),
          ]),
        },
        content: [
          { type: "text", text: summary },
          ...(a.inlineImages === false ? [] : [...sheets.slice(0, 4), keyframes].flatMap(image)),
        ],
      } satisfies ToolResult;
    }),
  screenplay_preview_sheet: (a, resources) =>
    Effect.gen(function* () {
      const started = Date.now();
      const config = yield* parseConfigArg(a.config, "config");
      const { previewSheet } = yield* Effect.promise(() => import("./compositor/preview-sheet.js"));
      const res = yield* previewSheet({
        recordingDir: a.dir,
        config,
        count: a.count,
        timestamps: a.timestamps ? [...a.timestamps] : undefined,
        width: a.width,
        columns: a.columns,
        grid: a.grid,
      });
      const summary = {
        path: res.path,
        duration: res.duration,
        elapsedMs: Date.now() - started,
        frames: res.frames,
        ...(res.temporal.length ? { temporal: res.temporal } : {}),
        ...(res.zooms.length ? { zooms: res.zooms } : {}),
        ...(res.captions.length ? { captions: res.captions } : {}),
        ...(res.spotlights.length ? { spotlights: res.spotlights } : {}),
        ...(res.callouts.length ? { callouts: res.callouts } : {}),
        ...(res.timeline.length ? { timeline: res.timeline } : {}),
        ...warn(res.warnings),
      };
      return {
        structuredContent: {
          ok: true,
          ...summary,
          resources: resources.publish(a.dir, res.warnings, [res.path]),
        },
        content: [{ type: "text", text: JSON.stringify(summary, null, 2) }, ...image(res.path)],
      } satisfies ToolResult;
    }),
  screenplay_edits: (a, resources) =>
    Effect.gen(function* () {
      const dir = resolve(a.dir);
      const manifestPath = join(dir, "manifest.json");
      const [
        { openChapters, chapterEdits, saveTakeLook, singleTakeEditError },
        { readManifest, sanitizeLookForSave },
        { applyEdits, temporalInfo },
        { readLayoutLog },
      ] = yield* Effect.promise(() =>
        Promise.all([
          import("./compositor/chapters.js"),
          import("./compositor/render.js"),
          import("./compositor/edits.js"),
          import("./layout-log.js"),
        ]),
      );
      const chaptered = yield* openChapters(dir);
      if (!chaptered && !existsSync(manifestPath))
        return yield* new RenderError({ message: `No manifest.json in ${dir}`, recording: dir });
      const { manifest } = chaptered ?? (yield* readManifest(manifestPath));
      const saved: UserScenarioConfig = manifest.renderConfig ?? {};
      const currentEdits: Edit[] = [...(saved.edits ?? [])];

      const isMutating =
        a.clear === true ||
        a.replace !== undefined ||
        a.removeIndices !== undefined ||
        a.add !== undefined;

      if (a.clear && (a.replace !== undefined || a.removeIndices !== undefined))
        return text("✗ clear cannot be combined with replace or removeIndices.");
      if (a.replace !== undefined && (a.add !== undefined || a.removeIndices !== undefined))
        return text("✗ replace cannot be combined with add or removeIndices.");

      let candidateEdits: unknown[] = [...currentEdits];
      if (isMutating) {
        if (a.clear) candidateEdits = [];
        else if (a.replace !== undefined) candidateEdits = [...a.replace];
        if (a.removeIndices?.length) {
          const bad = a.removeIndices.find((idx) => idx < 1 || idx > candidateEdits.length);
          if (bad !== undefined)
            return text(
              `✗ removeIndices contains ${bad}, out of range for ${candidateEdits.length} saved edit${candidateEdits.length === 1 ? "" : "s"} (1-based).`,
            );
          const drop = new Set(a.removeIndices.map((idx) => idx - 1));
          candidateEdits = candidateEdits.filter((_, i) => !drop.has(i));
        }
        if (a.add?.length) candidateEdits = [...candidateEdits, ...a.add];
      }

      const decoded = yield* decodeUserConfig(
        candidateEdits.length ? { edits: candidateEdits } : {},
        "edits",
      );
      const validatedEdits: Edit[] = decoded.edits ?? [];
      const nextLook = sanitizeLookForSave(saved);
      if (validatedEdits.length) nextLook.edits = validatedEdits;
      else delete nextLook.edits;

      const resolved = withThemeFontFrom(
        resolveConfig(withLogoFrom(manifest.config, dir), withLogoFrom(nextLook, dir)),
      );
      const layout = chaptered ? null : yield* readLayoutLog(dir);
      const stray = !chaptered && singleTakeEditError(resolved);
      if (stray) return yield* new RenderError({ message: stray, recording: dir });
      const edited = chaptered
        ? chapterEdits(chaptered, resolved)
        : applyEdits(manifest, resolved, layout);
      if ("error" in edited)
        return yield* new RenderError({ message: edited.error, recording: dir });

      if (isMutating) {
        const lookFile = chaptered?.takePath ?? manifestPath;
        yield* chaptered
          ? saveTakeLook(lookFile, nextLook)
          : saveSingleLook(manifestPath, nextLook);
      }

      const wantPreview = a.preview ?? isMutating;
      const warnings = [...(chaptered?.left ?? []), ...edited.notes];
      const makePreview = Effect.gen(function* () {
        const { previewSheet } = yield* Effect.promise(
          () => import("./compositor/preview-sheet.js"),
        );
        const res = yield* previewSheet({ recordingDir: dir });
        return { ...res, images: a.inlineImages === false ? [] : image(res.path) };
      });
      const preview = wantPreview
        ? yield* makePreview.pipe(
            Effect.catchCause((cause) => {
              if (!isMutating || Cause.hasInterrupts(cause)) return Effect.failCause(cause);
              warnings.push(`Edits saved. Preview failed: ${messageOf(Cause.squash(cause))}`);
              return Effect.undefined;
            }),
          )
        : undefined;
      if (preview) warnings.push(...preview.warnings);

      const temporal = temporalInfo(resolved);
      const summary = {
        dir,
        saved: isMutating,
        edits: validatedEdits.map((e, i) => ({ index: i + 1, ...e })),
        ...(preview
          ? {
              duration: preview.duration,
              previewSheet: preview.path,
              frames: preview.frames,
            }
          : {}),
        ...(temporal.length ? { temporal } : {}),
        ...(edited.zooms.length ? { zooms: edited.zooms } : {}),
        ...(edited.captions.length ? { captions: edited.captions } : {}),
        ...(edited.spotlights.length ? { spotlights: edited.spotlights } : {}),
        ...(edited.callouts.length ? { callouts: edited.callouts } : {}),
        ...(edited.timeline.length ? { timeline: edited.timeline } : {}),
        ...warn([...new Set(warnings)]),
      };
      return {
        structuredContent: {
          ok: true,
          ...summary,
          resources: resources.publish(dir, warnings, [preview?.path]),
        },
        content: [
          { type: "text", text: JSON.stringify(summary, null, 2) },
          ...(preview?.images ?? []),
        ],
        isError: false,
      } satisfies ToolResult;
    }),
  screenplay_frame: (a, resources) =>
    Effect.gen(function* () {
      const config = yield* parseConfigArg(a.config, "config");
      const { frameAt } = yield* Effect.promise(() => import("./compositor/frame.js"));
      const res = yield* frameAt({
        recordingDir: a.dir,
        at: a.at,
        chapter: a.chapter,
        config,
        grid: a.grid,
        boxes: a.boxes,
      });
      const summary = {
        image: res.image,
        at: res.at,
        page: res.page,
        camera: res.camera,
        ...(res.elements ? { elements: res.elements } : {}),
        ...(res.callouts.length ? { callouts: res.callouts } : {}),
        ...(res.zooms.length ? { zooms: res.zooms } : {}),
        ...(res.captions.length ? { captions: res.captions } : {}),
        ...(res.spotlights.length ? { spotlights: res.spotlights } : {}),
        ...(res.temporal?.length ? { temporal: res.temporal } : {}),
        ...(res.timeline.length ? { timeline: res.timeline } : {}),
      };
      return {
        structuredContent: {
          ok: true,
          ...summary,
          resources: resources.publish(a.dir, undefined, [res.image]),
        },
        content: [{ type: "text", text: JSON.stringify(summary, null, 2) }, ...image(res.image)],
      } satisfies ToolResult;
    }),
  screenplay_render: (a, resources, job) =>
    Effect.gen(function* () {
      const started = Date.now();
      const dir = resolve(a.dir);
      job.take.dir = dir;
      const config = yield* parseConfigArg(a.config, "config");
      job.take.config = config;
      job.take.rendering = true;
      const manifestPath = join(dir, "manifest.json");
      const [{ render, sanitizeLookForSave }, { openChapters, saveTakeLook }] =
        yield* Effect.promise(() =>
          Promise.all([import("./compositor/render.js"), import("./compositor/chapters.js")]),
        );
      const chaptered = yield* openChapters(dir);
      const lookFile = chaptered?.takePath ?? manifestPath;
      const priorLook = a.saveLook === false && !a.draft ? readSavedLook(lookFile) : undefined;

      const outputs = [
        ...(a.outputs ? [...a.outputs] : []),
        ...(a.preset
          ? [{ preset: a.preset, ...(a.out && !a.outputs ? { file: a.out } : {}) }]
          : []),
      ];
      const outFile = a.out && !(a.preset && !a.outputs) ? a.out : undefined;

      const res = yield* render({
        recordingDir: dir,
        outFile,
        outputs: outputs.length ? outputs : undefined,
        config,
        draft: a.draft || undefined,
        contactSheet: a.contactSheet ?? true,
        log: job.say,
        onProgress: job.progress,
        onFailureFrame: job.onFailureFrame,
      }).pipe(job.capture);

      // Honor explicit saveLook overrides without changing compositor/render.ts defaults.
      if (a.saveLook === false && !a.draft) {
        const restore = sanitizeLookForSave(priorLook ?? {});
        yield* chaptered ? saveTakeLook(lookFile, restore) : saveSingleLook(manifestPath, restore);
      } else if (a.saveLook === true && a.draft && config) {
        const merged = deepMerge<UserScenarioConfig>(
          sanitizeLookForSave(readSavedLook(lookFile) ?? {}),
          sanitizeLookForSave(config, dir),
        );
        if (merged.edits?.length === 0) delete merged.edits;
        yield* chaptered ? saveTakeLook(lookFile, merged) : saveSingleLook(manifestPath, merged);
      }

      const renderMs = Date.now() - started;
      const summary = {
        dir,
        video: res.outFile,
        outputs: res.outputs.map((o) => ({
          video: o.file,
          keyframes: o.contactSheet,
          preset: o.preset,
          format: o.format,
          size: `${o.width}x${o.height}`,
          fps: o.fps,
          bytes: o.bytes,
        })),
        keyframes: res.contactSheet,
        durationMs: res.durationMs,
        renderMs,
        renderer: res.renderer,
        frames: res.frames,
        ...(res.subtitles.length ? { subtitles: res.subtitles } : {}),
        ...(res.temporal?.length ? { temporal: res.temporal } : {}),
        ...(res.zooms.length ? { zooms: res.zooms } : {}),
        ...(res.captions.length ? { captions: res.captions } : {}),
        ...(res.spotlights.length ? { spotlights: res.spotlights } : {}),
        ...(res.callouts.length ? { callouts: res.callouts } : {}),
        ...(res.timeline.length ? { timeline: res.timeline } : {}),
        ...(res.chapters ? { chapters: res.chapters, youtube: res.youtube } : {}),
        ...warn(res.warnings),
      };
      const sheets = [
        ...new Set(
          [res.contactSheet, ...res.outputs.map((o) => o.contactSheet)].filter(
            (s): s is string => !!s,
          ),
        ),
      ];
      return {
        structuredContent: {
          ok: true,
          ...summary,
          resources: resources.publish(dir, res.warnings, sheets),
        },
        content: [
          { type: "text", text: JSON.stringify(summary, null, 2) },
          ...(a.inlineImages === false ? [] : sheets.slice(0, 4).flatMap(image)),
        ],
      } satisfies ToolResult;
    }),
  screenplay_stop: () =>
    Effect.map(stopSession, (stopped) => {
      clearScriptState();
      return {
        structuredContent: { ok: true, stopped },
        content: [{ type: "text", text: stopped ? "Session stopped." : "No session was running." }],
      } satisfies ToolResult;
    }),
};

const text = (t: string, isError = true): ToolResult => ({
  content: [{ type: "text", text: t }],
  isError,
});

/** Keep the original failure even if a partial take is unreadable. */
const jobFailure = Effect.fnUntraced(function* (
  tool: "screenplay_record" | "screenplay_render",
  cause: unknown,
  job: ReturnType<typeof jobLog>,
  resources: TakeResources,
  inline: boolean,
): Effect.fn.Return<ToolResult> {
  const { dir, rendering, config, sourceFrame } = job.take;
  const partialTakeDir =
    dir && (existsSync(join(dir, "manifest.json")) || existsSync(join(dir, "take.json")))
      ? dir
      : null;
  const logTail = tail([...job.lines, failureText(cause)].join("\n"), 40);
  const message = `✗ ${tool.slice("screenplay_".length)} did not finish\n${logTail}`;
  const retry =
    messageOf(cause).match(/again: (screenplay_record .+)/)?.[1] ??
    (rendering && partialTakeDir
      ? `screenplay_render ${JSON.stringify({ dir: partialTakeDir })}`
      : `Correct the reported error and retry ${tool}.`);
  const still = partialTakeDir
    ? yield* failureFrame(partialTakeDir, sourceFrame, config).pipe(
        Effect.catchCause((error) => {
          if (Cause.hasInterrupts(error)) return Effect.failCause(error);
          log(`Could not prepare the failure frame: ${messageOf(Cause.squash(error))}`);
          return Effect.undefined;
        }),
        Effect.orDie,
      )
    : undefined;
  return {
    isError: true,
    content: [{ type: "text", text: message }, ...(inline && still ? image(still) : [])],
    structuredContent: {
      ok: false,
      error: { message },
      code:
        Predicate.hasProperty(cause, "_tag") && Predicate.isString(cause._tag)
          ? cause._tag
          : "InternalError",
      failedStep: cause instanceof StepError ? cause.step : null,
      partialTakeDir,
      logTail,
      suggestedRetry: retry,
      ...(still ? { failureFrame: still } : {}),
      resources: partialTakeDir
        ? resources.publish(partialTakeDir, undefined, [still || undefined])
        : [],
    },
  };
});

/** A refusal and a handler failure both travel as tool results. Leave interruption
 * alone so the server can shut down and save any open take. */
export const callTool = Effect.fn("Mcp.callTool")(function* (
  tool: Tool,
  args: unknown,
  resources = new TakeResources(),
  notify?: (message: string) => void,
) {
  const decoded = SchemaParser.decodeResult(tool.input as Schema.Codec<unknown, unknown>)(
    args ?? {},
    { errors: "all", reportInput: true },
  );
  const run = handlers[tool.name] as Handler<Tool["name"]>;
  const job = jobLog(notify);
  const failure = (cause: unknown) => {
    if (tool.name === "screenplay_record" || tool.name === "screenplay_render")
      return jobFailure(
        tool.name,
        cause,
        job,
        resources,
        !(Predicate.hasProperty(args, "inlineImages") && args.inlineImages === false),
      );
    return Effect.succeed(text(`✗ ${messageOf(cause)}`));
  };
  const result = Result.isFailure(decoded)
    ? text(`✗ ${tool.name}: ${describeIssue(decoded.failure).text}.`)
    : yield* run(decoded.success as never, resources, job).pipe(
        Effect.catch(failure),
        Effect.catchDefect(failure),
      );
  if ("outputSchema" in tool && !result.structuredContent) {
    const message = result.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
    if (tool.name === "screenplay_record" || tool.name === "screenplay_render")
      return yield* failure(new UsageError({ message }));
    return {
      ...result,
      structuredContent:
        tool.name === "screenplay_run"
          ? { ok: false, steps: [], output: [], error: { message } }
          : { ok: false, error: { message } },
    } satisfies ToolResult;
  }
  return result;
});

/** Runner callbacks are synchronous. Drain them in a child of this request so the MCP
 * transport sees the right client and token, and wait for delivery before replying. */
const invoke = Effect.fnUntraced(function* (
  server: McpServer.McpServer["Service"],
  resources: TakeResources,
  tool: Tool,
  payload: unknown,
) {
  const { requestMetadata } = yield* McpSchema.McpRequestContext;
  const progressToken = requestMetadata?.progressToken;
  if (
    (tool.name !== "screenplay_record" && tool.name !== "screenplay_render") ||
    !Schema.is(McpSchema.ProgressToken)(progressToken)
  )
    return yield* callTool(tool, payload, resources);
  const messages = yield* Queue.unbounded<string | null>();
  const delivery = yield* Effect.forkChild(
    Effect.gen(function* () {
      let progress = 0;
      while (true) {
        const message = yield* Queue.take(messages);
        if (message === null) return;
        yield* server.notifications["notifications/progress"]({
          progressToken,
          progress: ++progress,
          message,
        });
      }
    }),
  );
  const notify = (message: string) => Queue.offerUnsafe(messages, message);
  notify(tool.name === "screenplay_record" ? "Preparing recording" : "Preparing render");
  const result = yield* callTool(tool, payload, resources, notify);
  notify(result.isError ? "Failed" : "Finished");
  yield* Queue.offer(messages, null);
  yield* Fiber.join(delivery);
  return result;
});

// MCP checks JSON values before the transport drops undefined optional fields.
const wireReport = Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject));

/** Registers the set's tools with the McpServer. */
export const McpTools = (set: ToolSet) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      // What the tools run with (the renderer's services), from the CLI's `runMain`. A call runs in
      // the server's own context, so each is given it.
      const services = yield* Effect.context<
        Ffmpeg | Worker.WorkerPlatform | ChildProcessSpawner.ChildProcessSpawner
      >();
      const resources = new TakeResources();
      yield* server.addResourceTemplate({
        template: takeTemplate,
        routerPath: "screenplay:://take/:0/:1",
        completions: {},
        annotations: Context.empty(),
        handle: (uri) => resources.read(uri),
      });
      for (const tool of toolsFor(set)) {
        const { input: _input, ...definition } = tool;
        yield* server.addTool({
          tool: new McpSchema.Tool(definition as ConstructorParameters<typeof McpSchema.Tool>[0]),
          annotations: Context.make(AiTool.Readonly, tool.annotations.readOnlyHint).pipe(
            Context.add(AiTool.Destructive, tool.annotations.destructiveHint),
            Context.add(AiTool.Idempotent, tool.annotations.idempotentHint),
            Context.add(AiTool.OpenWorld, tool.annotations.openWorldHint),
          ),
          handle: (payload: unknown) =>
            invoke(server, resources, tool, payload).pipe(
              Effect.provide(services),
              Effect.map(
                (r) =>
                  new McpSchema.CallToolResult({
                    content: r.content as McpSchema.CallToolResult["content"],
                    structuredContent:
                      r.structuredContent && wireReport(JSON.stringify(r.structuredContent)),
                    isError: r.isError,
                  }),
              ),
            ),
        });
      }
    }),
  );

/**
 * The process's stdio, with stdout kept for the protocol. Scenarios run in this process, so their
 * console.log and process.stdout.write, and whatever a library prints, would otherwise land between
 * two replies and break the client's parse of them. While the server runs, every other write to
 * stdout goes to stderr, and to the jobs running. The transport writes through the stream's own
 * write, taken before the swap.
 */
const ProtocolStdio = Layer.effect(
  Stdio.Stdio,
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio;
    const stdout = process.stdout;
    const write = stdout.write;
    const protocol = new Writable({
      write: (chunk, encoding, done) => void write.call(stdout, chunk, encoding, done),
    });
    // The transport used to listen on stdout itself, and a closed pipe still has to end it: stdout
    // with no listener throws the error instead.
    const broken = (e: Error) => protocol.destroy(e);
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        stdout.on("error", broken);
        stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
          const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
          for (const hear of strayOutput) hear(text);
          return (process.stderr.write as (...args: unknown[]) => boolean)(chunk, ...rest);
        }) as typeof stdout.write;
      }),
      () =>
        Effect.sync(() => {
          stdout.write = write;
          stdout.off("error", broken);
        }),
    );
    return Stdio.make({
      ...stdio,
      stdout: (options) =>
        NodeSink.fromWritable({
          evaluate: () => protocol,
          onError: (cause) =>
            PlatformError.systemError({
              module: "Stdio",
              method: "stdout",
              _tag: "Unknown",
              cause,
            }),
          endOnDone: options?.endOnDone ?? false,
        }),
    });
  }),
).pipe(Layer.provide(NodeStdio.layer));

/** The server over stdio, until the client closes it. */
export const McpServerLayer = (set: ToolSet) =>
  McpServer.layerStdio({
    name: "screenplay",
    version: pkg.version,
    instructions: set === "all" ? CLASSIC_INSTRUCTIONS : INSTRUCTIONS,
    protocols: [
      McpProtocol.v2026_07_28,
      McpProtocol.v2025_11_25,
      McpProtocol.v2025_06_18,
      McpProtocol.v2025_03_26,
      McpProtocol.v2024_11_05,
    ],
    registrations: McpTools(set),
  }).pipe(Layer.provide(ProtocolStdio), Layer.provide(Layer.succeed(Logger.LogToStderr, true)));

/** When the client goes away, close the browser this server opened. */
const closeStartedSession = Effect.gen(function* () {
  if (!startedPid) return;
  const info = yield* currentSession();
  if (info?.pid === startedPid && (yield* isSessionAlive(info))) yield* stopSession;
});

/**
 * The client closing stdin. That is how an MCP client shuts a stdio server down: it then waits
 * for the server to exit, and kills it if it does not. So a take in progress stops and is saved
 * now, rather than run on for minutes with nobody to answer.
 */
const clientGone = Effect.callback<void>((resume) => {
  const gone = () => resume(Effect.void);
  process.stdin.once("end", gone);
  return Effect.sync(() => void process.stdin.off("end", gone));
});

/** Serve until stdin closes or the process is told to stop. */
export const mcpServer = (set: ToolSet) =>
  Effect.raceFirst(Layer.launch(McpServerLayer(set)), clientGone).pipe(
    Effect.ensuring(closeStartedSession),
  );
