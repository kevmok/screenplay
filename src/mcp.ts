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
import { readFileSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { Writable } from "node:stream";
import { NodeSink, NodeStdio } from "@effect/platform-node";
import {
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
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import {
  clearSession,
  currentSession,
  ensureSessionInfo,
  isSessionAlive,
  sessionCommand,
  stopDaemon,
  type CommandReply,
} from "./runner/session-store.js";
import type { UserScenarioConfig } from "./types.js";
import { viewports } from "./config.js";
import { PresetName } from "./schema/config.js";
import { presetNames, presets } from "./presets.js";
import type { Ffmpeg } from "./ffmpeg.js";
import { UsageError, failureText } from "./errors.js";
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
  structuredContent?: RunReport;
  isError?: boolean;
}

/** Which tools the server lists: code mode's five, or with them the classic per-step tools. */
export type ToolSet = "code" | "all";

export const INSTRUCTIONS = `screenplay records Screen Studio style videos of web apps. You rehearse in a live browser; the rehearsal becomes the scenario; the scenario is recorded on its own clock, so your latency never shows in the video.

LOOP
1. screenplay_run with no code shows the page: every element on screen numbered and grouped by region (header, nav, sidebar, main, dialog), with what the markup says it does (→ link destination, "opens menu", [on]/[selected]/[= value], [icon trash-2]), plus a screenshot with the same numbers drawn on it. The browser starts on the first call. For a logged-in app call screenplay_start {scenario:"<file with explore.setup>"} first; it logs in once.
2. Act with a script: screenplay_run {code:'await s.goto("https://acme.dev"); await s.click("12");'}. Each await s.<verb> is one journaled step. The reply lists what each step changed (+ new elements, numbered; - removed; ~ state changes; alerts, dialogs, page errors !), what the script printed and returned, and ends with the page again. Look, then write the next script; send as many steps as you are sure of. When the target depends on what the page shows (the row whose status is Failed), let the script pick it with s.find or s.findAll and pass the element to the step. It is journaled by role and name, never by number.
3. await s.mark("start") where the video begins (and s.mark("setup") before it for unrecorded preparation). Steps that return to an earlier state are left out automatically as detours.
4. journal.entries() shows where each step lands; journal.drop, keep and setup override it. journal.export("demo.ts") replays the kept steps to prove them, then writes the scenario. Numbers are never written: each becomes a role+name address.
5. screenplay_record {file} captures, renders and reviews the take: it returns a sheet with one labelled frame per step, a keyframe sheet of the finished video, and warnings (zooms that could not fit, loading states or page errors on camera, long stretches where nothing moves). Fix what the warnings name and record again; rendering takes seconds. screenplay_dry_run is only worth it when a take is expensive to repeat. A scenario with s.chapter() records each chapter as a take of its own: a failed chapter keeps the others, and the error gives the screenplay_record {file, chapter} call that records it again.

TARGETS: a number from the last view ("12"), plain words ("new project"), role:name ("button:Create"), text=..., css=..., "x,y", or an element from s.find. A control literally named with digits: "button:2".
Zooms are camera moves only: s.zoom(7), s.zoomOut(). Overlays are drawn in post too: s.spotlight(7) dims everything else until s.spotlightOff(); s.callout(7, "Your balance") points at an element with a label until s.calloutOff(); s.caption("Deploys in seconds") puts text over the video.
A slow step goes inside await s.lapse(8, async () => { … }), a time-lapse, or s.trim(async () => { … }), cut short; the export writes the same wrapper. s.select and s.upload work a select and a file input.
REDACT any real customer data on screen: s.redact("css=.customer-name") or s.redact("text=Acme Corp") hides every match in the video, the sheets and the screenshots, following it as it moves, until s.unredact().
state keeps plain data between runs, until screenplay_stop. Nothing hangs: every call gives up with an error instead.`;

/** The instructions for a host that drives the classic per-step tools. */
export const CLASSIC_INSTRUCTIONS = `screenplay records Screen Studio style videos of web apps. You rehearse in a live browser; the rehearsal becomes the scenario; the scenario is recorded on its own clock, so your latency never shows in the video.

LOOP
1. screenplay_do {verb:"goto", target:"<url>"} starts Chrome on the first call. For a logged-in app call screenplay_start {scenario:"<file with explore.setup>"} first; it logs in once.
2. Every screenplay_do and screenplay_look reply shows the page: every element on screen numbered and grouped by region (header, nav, sidebar, main, dialog), with what the markup says it does (→ link destination, "opens menu", [on]/[selected]/[= value], [icon trash-2]), plus a screenshot with the same numbers drawn on it. Look once, then act by number: screenplay_do {verb:"click", target:"12"}.
3. After a step the reply shows what changed: + new elements (numbered), - removed, ~ state changes, alerts, dialogs, page errors (!). A new page or dialog shows the whole numbered view again.
4. screenplay_mark {name:"start"} where the video begins (and optionally {name:"setup"} before it for unrecorded preparation). Steps that return to an earlier state are left out automatically as detours; screenplay_journal shows and overrides that.
5. screenplay_export {file:"demo.ts"} replays the kept steps to prove them, then writes the scenario. Numbers are never written: each becomes a role+name address.
6. screenplay_record {file} captures, renders and reviews the take: it returns a sheet with one labelled frame per step, a keyframe sheet of the finished video, and warnings (zooms that could not fit, loading states or page errors on camera, long stretches where nothing moves). Fix what the warnings name and record again; rendering takes seconds. screenplay_dry_run is only worth it when a take is expensive to repeat.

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

// Each tool's inputSchema, as the client sees it, next to the schema its arguments are decoded
// with. Unknown keys are ignored, as they always were. Code mode's five come first; the classic
// per-step tools after them are listed only with `--tools all`.
export const TOOLS = [
  {
    name: "screenplay_run",
    description: RUN_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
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
      code: opt(Schema.String),
      screenshot: opt(Schema.Boolean),
      timeout: opt(Schema.Finite),
    }),
  },
  {
    name: "screenplay_dry_run",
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
    description:
      "Record a scenario, render the video and review the take. Returns the video path, warnings about what the take showed, a sheet with one labelled frame per step, and a keyframe sheet of the finished video. Takes as long as the scenario plus a few seconds of rendering.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        render: {
          type: "boolean",
          description:
            "Render after capture (default true). false: capture only, render later with `screenplay render`",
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
            "Render a quick draft instead of the video, to check a look: <take>/draft.mp4 at half size, at most 30 fps, no motion blur. Takes no presets. Render the take again without draft for the video",
        },
      },
      required: ["file"],
    },
    input: Schema.Struct({
      file: Text,
      render: opt(Schema.Boolean),
      presets: opt(Schema.Array(PresetName)),
      chapter: opt(Schema.Union([Text, Schema.Array(Text)])),
      from: opt(Text),
      take: opt(Text),
      draft: opt(Schema.Boolean),
    }),
  },
  {
    name: "screenplay_start",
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
    description: "Close the browser session.",
    inputSchema: { type: "object", properties: {} },
    input: Schema.Struct({}),
  },
  {
    name: "screenplay_do",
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
    description:
      'Mark a point in the journal. "start": the recording begins here; steps before it were looking around. "setup": unrecorded preparation begins (before "start"). Any other name is a labelled beat.',
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    input: Schema.Struct({ name: Text }),
  },
  {
    name: "screenplay_journal",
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

/** What scripts leave on `state`, kept between runs until screenplay_stop. One per server. */
let scriptState: unknown = {};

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
  return [{ type: "image", data: readFileSync(file), mimeType: "image/jpeg" }];
}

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
function jobLog() {
  const lines: string[] = [];
  const say = (s: string) => {
    lines.push(s);
    log(s);
  };
  const progress = (done: number, total: number) => {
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
  return { lines, say, progress, capture };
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
          daemon.Look({ filter: a.filter, role: a.role, all: a.all }),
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
        }),
      );
      return reply(r, a.screenshot !== false);
    }),
  screenplay_run: (a) =>
    Effect.gen(function* () {
      const timeoutMs = yield* runBudget(a.timeout, "timeout");
      const info = yield* session();
      // No code: only the view, as screenplay_look shows it.
      if (!a.code?.trim()) {
        const r = yield* sessionCommand(info, (daemon) => daemon.Look({}));
        return { ...reply(r, a.screenshot !== false), structuredContent: lookReport(r) };
      }
      const ran = yield* runCode(a.code, { timeoutMs, state: scriptState }).pipe(
        Effect.provide(Rehearsal.layer(info)),
      );
      scriptState = ran.state;
      return { ...reply(ran, a.screenshot !== false), structuredContent: ran.report };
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
  screenplay_dry_run: (a) =>
    Effect.gen(function* () {
      const job = jobLog();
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
        content: [{ type: "text", text: summary }, ...image(sheet)],
        isError: !!res.error,
      } satisfies ToolResult;
    }),
  screenplay_record: (a) =>
    Effect.gen(function* () {
      const job = jobLog();
      // Said before the take, not after it.
      if (a.draft && a.presets?.length)
        return text(
          "✗ A draft is one file, so it takes no presets. Record with presets and without draft.",
        );
      const took = yield* Effect.gen(function* () {
        const { runner, path, scenario } = yield* scenarioAt(a.file);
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
          `screenplay_record {file: ${JSON.stringify(a.file)}, ${"from" in which ? `from: ${which.from}` : `chapter: [${which.chapters.join(", ")}]`}, take: ${JSON.stringify(outDir)}}`;
        const rec = yield* runner.record(scenario, {
          outDir,
          log: job.say,
          chapters,
          scenarioFile: a.file,
          rerecord,
        });
        const sheets = rec.chapters?.map((c) => ({
          chapter: c.chapter,
          name: c.name,
          steps: c.stepSheet,
          frames: c.frames,
        }));
        if (a.render === false) {
          return sheets
            ? {
                outDir: rec.outDir,
                take: rec.manifestPath,
                chapters: sheets,
                sheets: sheets.flatMap((c) => (c.steps ? [c.steps] : [])),
                ...warn(rec.warnings),
              }
            : {
                outDir: rec.outDir,
                manifest: rec.manifestPath,
                steps: rec.stepSheet,
                frames: rec.manifest.frames.length,
                ...warn(rec.warnings),
              };
        }
        const { render } = yield* Effect.promise(() => import("./compositor/render.js"));
        const extra = (a.presets ?? []).map((preset) => ({ preset }));
        const res = yield* render({
          recordingDir: rec.outDir,
          outputs: extra.length ? [...(scenario.config.outputs ?? [{}]), ...extra] : undefined,
          draft: a.draft || undefined,
          contactSheet: true,
          log: job.say,
          onProgress: job.progress,
        });
        const files =
          res.outputs.length > 1
            ? {
                outputs: res.outputs.map((o) => ({
                  video: o.file,
                  preset: o.preset,
                  size: `${o.width}x${o.height}`,
                  fps: o.fps,
                  bytes: o.bytes,
                })),
              }
            : {};
        const zooms = {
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
      }).pipe(job.capture, Effect.result);
      // A take that failed is still saved; its error says so, under what it logged.
      if (Result.isFailure(took))
        return text(
          `✗ record did not finish\n${tail([...job.lines, failureText(took.failure)].join("\n"), 40)}`,
        );
      const result = took.success;
      const sheets =
        "sheets" in result
          ? (result.sheets ?? []).slice(0, 4)
          : ["steps" in result ? result.steps : undefined];
      const which =
        "sheets" in result
          ? "the step sheet of each chapter recorded (up to 4), each tile numbered chapter.step"
          : "the step sheet (one labelled frame per step)";
      const summary = `${JSON.stringify(result, null, 2)}\n${tail(job.lines.join("\n"), 12)}\nImages: ${which}, then the keyframe sheet of the finished video.`;
      return {
        content: [
          { type: "text", text: summary },
          ...sheets.flatMap((s) => image(s)),
          ...image("keyframes" in result ? result.keyframes : undefined),
        ],
      } satisfies ToolResult;
    }),
  screenplay_stop: () =>
    Effect.map(stopSession, (stopped) => {
      scriptState = {};
      return {
        content: [{ type: "text", text: stopped ? "Session stopped." : "No session was running." }],
      } satisfies ToolResult;
    }),
};

const text = (t: string, isError = true): ToolResult => ({
  content: [{ type: "text", text: t }],
  isError,
});

/**
 * One tool call: arguments decoded against the tool's schema, then the handler. A handler that
 * throws becomes an error result with its message, so the agent reads what went wrong.
 */
export const callTool = Effect.fn("Mcp.callTool")(function* (tool: Tool, args: unknown) {
  const decoded = SchemaParser.decodeResult(tool.input as Schema.Codec<unknown, unknown>)(
    args ?? {},
    { errors: "all", reportInput: true },
  );
  const run = handlers[tool.name] as Handler<Tool["name"]>;
  const result = Result.isFailure(decoded)
    ? text(`✗ ${tool.name}: ${describeIssue(decoded.failure).text}.`)
    : yield* run(decoded.success as never).pipe(
        // Every failure is reported to the agent as the tool's result: that is how MCP says a call
        // failed. A handler that throws is reported the same way. An interruption is not a result:
        // the server is stopping, and the call's finalizers do the rest.
        Effect.catch((e) => Effect.succeed(text(`✗ ${e.message}`))),
        Effect.catchDefect((defect) => Effect.succeed(text(`✗ ${failureText(defect)}`))),
      );
  // A tool that declares its output gives it on every reply, a refused call included.
  if ("outputSchema" in tool && !result.structuredContent) {
    const message = result.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
    return {
      ...result,
      structuredContent: { ok: false, steps: [], output: [], error: { message } },
    } satisfies ToolResult;
  }
  return result;
});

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
      for (const tool of toolsFor(set)) {
        const { input: _input, ...definition } = tool;
        yield* server.addTool({
          tool: new McpSchema.Tool(definition as ConstructorParameters<typeof McpSchema.Tool>[0]),
          annotations: Context.empty(),
          handle: (payload: unknown) =>
            callTool(tool, payload).pipe(
              Effect.provide(services),
              Effect.map(
                (r) =>
                  new McpSchema.CallToolResult({
                    content: r.content as McpSchema.CallToolResult["content"],
                    structuredContent: r.structuredContent,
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
