/**
 * `screenplay mcp`: a local MCP server over stdio. It launches Chrome itself (through the same
 * session process the CLI uses), so an agent can rehearse, export, dry-run and record a
 * scenario without touching the shell. Every step replies with the numbered outline and the
 * screenshot the numbers are drawn on, in one tool result: act and see in a single call.
 *
 * The protocol is Effect's McpServer. Tools are added raw rather than as a Toolkit, because a
 * Toolkit's failures carry text only, and a failed step's screenshot is the most useful part of
 * its reply. Rehearsal tools talk to the session daemon in this process; dry-run and record run
 * the CLI, whose signal handling and output belong in a process of their own.
 */
import { readFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { resolve, basename, dirname, relative, join } from "node:path";
import { NodeStdio } from "@effect/platform-node";
import { Context, Effect, Layer, Logger, Schema, SchemaParser, Result } from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import { clearSession, ensureSession, readSession, sendCommand, sessionAlive, stopSessionDaemon, type CommandReply, type SessionInfo } from "./runner/session-store.js";
import type { UserScenarioConfig } from "./types.js";
import { distFile, packageRoot } from "./paths.js";
import { describeIssue } from "./schema/issue.js";
import { apiInterface } from "./code-mode/api.js";
import { DEFAULT_TIMEOUT_MS } from "./code-mode/run.js";

const PackageJson = Schema.Struct({ name: Schema.String, version: Schema.String });
const pkg = Schema.decodeUnknownSync(PackageJson)(JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")));
const cliPath = distFile("cli.js");

// stdout is the protocol channel. Anything else goes to stderr.
const log = (s: string) => process.stderr.write(`${s}\n`);

type Content = { type: "text"; text: string } | { type: "image"; data: Uint8Array; mimeType: string };
interface ToolResult {
  content: Content[];
  isError?: boolean;
}

export const INSTRUCTIONS = `screenplay records Screen Studio style videos of web apps. You rehearse in a live browser; the rehearsal becomes the scenario; the scenario is recorded on its own clock, so your latency never shows in the video.

LOOP
1. screenplay_do {verb:"goto", target:"<url>"} starts Chrome on the first call. For a logged-in app call screenplay_start {scenario:"<file with explore.setup>"} first; it logs in once.
2. Every screenplay_do and screenplay_look reply shows the page: every element on screen numbered and grouped by region (header, nav, sidebar, main, dialog), with what the markup says it does (→ link destination, "opens menu", [on]/[selected]/[= value], [icon trash-2]), plus a screenshot with the same numbers drawn on it. Look once, then act by number: screenplay_do {verb:"click", target:"12"}.
3. After a step the reply shows what changed: + new elements (numbered), - removed, ~ state changes, alerts, dialogs, page errors (!). A new page or dialog shows the whole numbered view again.
4. screenplay_mark {name:"start"} where the video begins (and optionally {name:"setup"} before it for unrecorded preparation). Steps that return to an earlier state are left out automatically as detours; screenplay_journal shows and overrides that.
5. screenplay_export {file:"demo.ts"} replays the kept steps to prove them, then writes the scenario. Numbers are never written: each becomes a role+name address.
6. screenplay_record {file} captures, renders and reviews the take: it returns a sheet with one labelled frame per step, a keyframe sheet of the finished video, and warnings (zooms that could not fit, loading states or page errors on camera, long stretches where nothing moves). Fix what the warnings name and record again; rendering takes seconds. screenplay_dry_run is only worth it when a take is expensive to repeat.

SEVERAL STEPS AT ONCE: once you know the next steps' targets (from a view you have seen, or plain words you are sure of), send them as one screenplay_run script: await s.type("project name", "acme"); await s.click("create project"); await s.waitFor("Created"). Each s call is the same journaled step as screenplay_do; the reply lists what each changed and ends with the page. Use screenplay_do for a single step, or when you need to see the page before choosing the next target. When the target depends on what the page shows (the row whose status is Failed, each tab in turn), let the script pick it with s.find or s.findAll and pass the element to the step: await s.click(await s.find("button", "Retry", { within: row })). It is journaled by role and name, never by number.

TARGETS: a number from the last view ("12"), plain words ("new project"), role:name ("button:Create"), text=..., css=..., or "x,y". A control literally named with digits: "button:2".
Zooms are camera moves only: screenplay_do {verb:"zoom", target:"7"} / {verb:"zoom-out"}. Overlays are drawn in post too: {verb:"spotlight", target:"7"} dims everything else until {verb:"spotlight-off"}; {verb:"caption", target:"Deploys in seconds"} puts text over the video.
Nothing hangs: every call gives up with an error instead.`;

const TARGET_HELP = 'What to act on. A number from the last view ("12"), plain words ("new project"), role:name ("button:Create"), text=…, css=…, or "x,y". For goto: the URL. press: the key ("Enter", "Control+K"). scroll: pixels ("600"). wait: milliseconds. wait-for: text to wait for. wait-url: a URL regex. caption: the caption text (omit to clear). sound: a sound file path.';

const VERBS = ["goto", "click", "type", "press", "hover", "scroll", "scroll-to", "wait-for", "wait-url", "wait", "zoom", "zoom-out", "spotlight", "spotlight-off", "caption", "sound"] as const;

const RUN_DESCRIPTION = `Run several steps as one script, in JavaScript or TypeScript: the body of an async function, with \`s\`, \`console\` and \`sleep\` in scope. Each \`await s.<verb>(...)\` is one journaled step, the same as screenplay_do, and resolves to what that step reported. The reply has one line per step with what changed, everything the script printed, and the time taken, then the numbered view and its screenshot. A failed step throws and stops the script; the reply names the line, and the steps before it stay in the journal. The whole run gives up after timeout ms (default ${DEFAULT_TIMEOUT_MS}). The script runs in a plain node:vm context, which is not a sandbox.

${apiInterface()}`;

/** An optional key. Loose numbers are accepted where a model might send 12 for "12". */
const opt = Schema.optional;
const StrOrNum = Schema.Union([Schema.String, Schema.Finite]);

// Each tool's inputSchema, as the client sees it, next to the schema its arguments are decoded
// with. Unknown keys are ignored, as they always were.
export const TOOLS = [
  {
    name: "screenplay_start",
    description: "Start (or restart) the browser session. Optional: screenplay_do starts one on its own. Use it to log in through a scenario's explore.setup, to open a start URL, or to watch the browser (headed).",
    inputSchema: {
      type: "object",
      properties: {
        scenario: { type: "string", description: "Scenario file whose config and explore.setup (login) the session should use" },
        url: { type: "string", description: "Page to open once the session is up" },
        headed: { type: "boolean", description: "Show the browser window (needs a display)" },
        viewport: { type: "string", description: "Browser size, e.g. 1920x1080" },
      },
    },
    input: Schema.Struct({ scenario: opt(Schema.String), url: opt(Schema.String), headed: opt(Schema.Boolean), viewport: opt(Schema.String) }),
  },
  {
    name: "screenplay_look",
    description: "Show the current page: every on-screen element numbered and grouped by region, what each does, and a screenshot with the same numbers. Off-screen content is summarised as its headings.",
    inputSchema: {
      type: "object",
      properties: {
        filter: { type: "string", description: "Only elements whose name contains this text (searches off-screen too)" },
        role: { type: "string", description: "Only this ARIA role" },
        all: { type: "boolean", description: "List off-screen elements too" },
        screenshot: { type: "boolean", description: "Include the numbered screenshot (default true)" },
      },
    },
    input: Schema.Struct({ filter: opt(Schema.String), role: opt(Schema.String), all: opt(Schema.Boolean), screenshot: opt(Schema.Boolean) }),
  },
  {
    name: "screenplay_do",
    description: "Take one step in the live browser, journal it as a scenario line, and see the result: what changed, and the numbered view with its screenshot.",
    inputSchema: {
      type: "object",
      properties: {
        verb: { type: "string", enum: VERBS },
        target: { type: "string", description: TARGET_HELP },
        text: { type: "string", description: "type: the text to type. Omit target to type into the focused element." },
        nth: { type: "number", description: "Pick the n-th of several equally good plain-word matches" },
        role: { type: "string", description: "Only consider elements with this ARIA role" },
        timeout: { type: "number", description: "wait-for / wait-url: milliseconds to wait (default 30000)" },
        gone: { type: "boolean", description: "wait-for: wait until the text disappears" },
        screenshot: { type: "boolean", description: "Include the numbered screenshot (default true)" },
      },
      required: ["verb"],
    },
    input: Schema.Struct({
      verb: Schema.Literals(VERBS),
      target: opt(Schema.NullOr(StrOrNum)),
      text: opt(Schema.String),
      nth: opt(Schema.Finite),
      role: opt(Schema.String),
      timeout: opt(Schema.Finite),
      gone: opt(Schema.Boolean),
      screenshot: opt(Schema.Boolean),
    }),
  },
  {
    name: "screenplay_run",
    description: RUN_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "The script: statements like `await s.click(\"create project\");`" },
        screenshot: { type: "boolean", description: "Include the screenshot of the final view (default true)" },
        timeout: { type: "number", description: `Milliseconds the whole run may take (default ${DEFAULT_TIMEOUT_MS})` },
      },
      required: ["code"],
    },
    input: Schema.Struct({ code: Schema.String, screenshot: opt(Schema.Boolean), timeout: opt(Schema.Finite) }),
  },
  {
    name: "screenplay_mark",
    description: 'Mark a point in the journal. "start": the recording begins here; steps before it were looking around. "setup": unrecorded preparation begins (before "start"). Any other name is a labelled beat.',
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    input: Schema.Struct({ name: StrOrNum }),
  },
  {
    name: "screenplay_journal",
    description: "Show every step taken and where it lands in the export (explore, setup, record, detour, drop, failed), or override: drop/keep/setup step ids, or clear.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["drop", "keep", "setup", "clear"] },
        ids: { type: "array", items: { type: "number" }, description: "Step ids (the #N in each step's first line)" },
      },
    },
    input: Schema.Struct({ action: opt(Schema.Literals(["drop", "keep", "setup", "clear"])), ids: opt(Schema.Array(Schema.Finite)) }),
  },
  {
    name: "screenplay_export",
    description: "Replay the kept steps in a fresh tab to prove the path, then write them as a scenario file. Into an existing file, only the marked steps block is replaced.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "Scenario file to write, e.g. demo.ts" },
        name: { type: "string", description: "Scenario name (defaults to the file name)" },
        from: { type: "string", description: "Inherit config and login from this scenario (defaults to the one the session started with)" },
        verify: { type: "boolean", description: "Replay before writing (default true)" },
        force: { type: "boolean", description: "Overwrite the whole file" },
      },
      required: ["file"],
    },
    input: Schema.Struct({ file: Schema.String, name: opt(Schema.String), from: opt(Schema.String), verify: opt(Schema.Boolean), force: opt(Schema.Boolean) }),
  },
  {
    name: "screenplay_dry_run",
    description: "Run a scenario at recording pace without capturing, and return the contact sheet of every step. A dry run that passes is a recording that will pass. screenplay_record reviews a take the same way, so use this only when a take is expensive to repeat.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        fast: { type: "boolean", description: "Skip pacing. Quicker, but not the run the recording will be" },
        scale: { type: "number", description: "Screenshot scale for the sheet, e.g. 0.35 (cheaper to look at)" },
      },
      required: ["file"],
    },
    input: Schema.Struct({ file: Schema.String, fast: opt(Schema.Boolean), scale: opt(Schema.Finite) }),
  },
  {
    name: "screenplay_record",
    description: "Record a scenario, render the video and review the take. Returns the video path, warnings about what the take showed, a sheet with one labelled frame per step, and a keyframe sheet of the finished video. Takes as long as the scenario plus a few seconds of rendering.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        render: { type: "boolean", description: "Render after capture (default true). false: capture only, render later with `screenplay render`" },
      },
      required: ["file"],
    },
    input: Schema.Struct({ file: Schema.String, render: opt(Schema.Boolean) }),
  },
  {
    name: "screenplay_stop",
    description: "Close the browser session.",
    inputSchema: { type: "object", properties: {} },
    input: Schema.Struct({}),
  },
] as const;

/** The tools as `tools/list` shows them. */
export const toolDefinitions = TOOLS.map(({ input: _input, ...tool }) => tool);

type Tool = (typeof TOOLS)[number];
type Args<N extends Tool["name"]> = Extract<Tool, { name: N }>["input"]["Type"];

/** Sessions this server started, so it can close them when the client goes away. */
let startedPid: number | undefined;

async function session(opts: { scenario?: string; url?: string; config?: UserScenarioConfig } = {}): Promise<SessionInfo> {
  const before = readSession();
  const info = await ensureSession({ ...opts, log });
  if (info.pid !== before?.pid) startedPid = info.pid;
  return info;
}

async function stopSession(): Promise<boolean> {
  const info = readSession();
  if (!info) return false;
  await stopSessionDaemon(info.pid);
  clearSession();
  if (info.pid === startedPid) startedPid = undefined;
  return true;
}

function image(file: string | undefined): Content[] {
  if (!file || !existsSync(file)) return [];
  return [{ type: "image", data: readFileSync(file), mimeType: "image/jpeg" }];
}

/** A daemon reply as tool content: the text, then the numbered screenshot. */
function reply(r: CommandReply, withShot = true): ToolResult {
  // The image travels in the reply, so its path is noise; the page size it shows is not.
  const lines = withShot ? r.lines.map((l) => (l.startsWith("view: ") ? l.replace(/^view: \S+ \(/, "screenshot below (") : l)) : r.lines;
  return { content: [{ type: "text", text: lines.filter(Boolean).join("\n") }, ...(withShot ? image(r.view) : [])], isError: !r.ok };
}

/** Run the CLI for the long jobs (dry-run, record) and read the JSON it prints last. */
function runCli(args: string[]): Promise<{ code: number; json?: Record<string, unknown>; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [cliPath, ...args], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      const start = out.lastIndexOf("\n{") >= 0 ? out.lastIndexOf("\n{") + 1 : out.indexOf("{");
      // A CLI that died before printing its result leaves no JSON. That is reported from the exit code and stderr, below.
      const parsed = start >= 0 ? Result.try(() => JSON.parse(out.slice(start)) as unknown) : undefined;
      const json = parsed && Result.isSuccess(parsed) && parsed.success && typeof parsed.success === "object" ? (parsed.success as Record<string, unknown>) : undefined;
      // Progress lines rewrite themselves with \r; keep only what each line ended as.
      done({ code: code ?? 1, json, stderr: err.split("\n").map((l) => l.split("\r").pop()).join("\n") });
    });
  });
}

const tail = (s: string, n = 30) => s.trim().split("\n").slice(-n).join("\n");

const handlers: { [N in Tool["name"]]: (a: Args<N>) => Promise<ToolResult> } = {
  async screenplay_start(a) {
    await stopSession();
    const config: UserScenarioConfig = {};
    if (a.headed) config.browser = { headless: false };
    if (a.viewport) {
      const [width, height] = String(a.viewport).split("x").map(Number);
      config.viewport = { width, height };
    }
    const info = await session({ scenario: a.scenario ? resolve(a.scenario) : undefined, url: a.url, config });
    const r = await sendCommand(info, "/look", {});
    const head = `Session started${a.scenario ? ` (logged in via ${a.scenario})` : ""}${info.setupError ? `. Login setup FAILED: ${info.setupError}` : ""}.`;
    const out = reply(r);
    out.content[0] = { type: "text", text: `${head}\n${(out.content[0] as { text: string }).text}` };
    if (info.setupError) out.isError = true;
    return out;
  },
  async screenplay_look(a) {
    const info = await session();
    return reply(await sendCommand(info, "/look", { filter: a.filter, role: a.role, all: a.all }), a.screenshot !== false);
  },
  async screenplay_do(a) {
    const verb = a.verb;
    const args: string[] = [];
    if (a.target !== undefined && a.target !== null && a.target !== "") args.push(String(a.target));
    if (verb === "type") {
      if (a.text === undefined) return { content: [{ type: "text", text: "type needs text." }], isError: true };
      args.push(a.text);
    }
    const isWait = verb === "wait-for" || verb === "wait-url";
    const info = await session();
    const r = await sendCommand(info, "/do", {
      verb, args, role: a.role, nth: a.nth, gone: a.gone,
      timeout: isWait ? Number(a.timeout ?? 30000) : undefined,
    });
    return reply(r, a.screenshot !== false);
  },
  async screenplay_run(a) {
    const info = await session();
    const { runCodePromise } = await import("./code-mode/run.js");
    return reply(await runCodePromise(info, a.code, { timeoutMs: a.timeout }), a.screenshot !== false);
  },
  async screenplay_mark(a) {
    const info = await session();
    return reply(await sendCommand(info, "/do", { verb: "mark", args: [String(a.name)] }), false);
  },
  async screenplay_journal(a) {
    const info = await session();
    return reply(await sendCommand(info, "/journal", { action: a.action, ids: a.ids ?? [] }), false);
  },
  async screenplay_export(a) {
    const info = await session();
    const file = resolve(a.file);
    const r = await sendCommand(info, "/export", {
      file, name: a.name ?? basename(file).replace(/\.[^.]+$/, ""), from: a.from ? resolve(a.from) : undefined,
      verify: a.verify, force: a.force, pkg: packageImport(file), budget: 180000,
    });
    // The CLI's next-step hint, in tool terms.
    r.lines = r.lines.map((l) => (l.startsWith("Next: screenplay record") ? `Next: screenplay_record {file: ${JSON.stringify(a.file)}}, then read its warnings and step sheet.` : l));
    return reply(r, false);
  },
  async screenplay_dry_run(a) {
    const args = ["dry-run", resolve(a.file)];
    if (a.fast) args.push("--fast");
    if (a.scale) args.push("--scale", String(a.scale));
    const r = await runCli(args);
    const sheet = r.json?.contactSheet as string | undefined;
    const text = r.json
      ? `${r.json.error ? `✗ failed: ${r.json.error}` : `✓ ${r.json.steps} steps ran`}\n${tail(r.stderr, 40)}\ncontact sheet: ${sheet ?? "none"}`
      : `✗ dry-run did not finish (exit ${r.code})\n${tail(r.stderr, 40)}`;
    return { content: [{ type: "text", text }, ...image(sheet)], isError: r.code !== 0 };
  },
  async screenplay_record(a) {
    const args = ["record", resolve(a.file)];
    if (a.render === false) args.push("--no-render");
    const r = await runCli(args);
    const keyframes = r.json?.keyframes as string | undefined;
    const steps = r.json?.steps as string | undefined;
    const text = r.json
      ? `${JSON.stringify(r.json, null, 2)}\n${tail(r.stderr, 12)}\nImages: the step sheet (one labelled frame per step), then the keyframe sheet of the finished video.`
      : `✗ record did not finish (exit ${r.code})\n${tail(r.stderr, 40)}`;
    return { content: [{ type: "text", text }, ...image(steps), ...image(keyframes)], isError: r.code !== 0 };
  },
  async screenplay_stop() {
    return { content: [{ type: "text", text: (await stopSession()) ? "Session stopped." : "No session was running." }] };
  },
};

/** What an exported scenario should import: the package, or this repo's source when run from inside it. */
function packageImport(fromFile: string): string {
  const file = resolve("package.json");
  if (!existsSync(file)) return pkg.name;
  // A folder whose package.json does not read is simply not this repo.
  const cwdPkg = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String }))(Result.getOrUndefined(Result.try(() => JSON.parse(readFileSync(file, "utf8")))));
  if (cwdPkg._tag === "Some" && cwdPkg.value.name === pkg.name && existsSync(resolve("src/index.ts"))) {
    const rel = relative(dirname(resolve(fromFile)), resolve("src/index.js"));
    return rel.startsWith(".") ? rel : `./${rel}`;
  }
  return pkg.name;
}

const text = (t: string, isError = true): ToolResult => ({ content: [{ type: "text", text: t }], isError });

/**
 * One tool call: arguments decoded against the tool's schema, then the handler. A handler that
 * throws becomes an error result with its message, so the agent reads what went wrong.
 */
export const callTool = Effect.fn("Mcp.callTool")(function* (tool: Tool, args: unknown) {
  const decoded = SchemaParser.decodeUnknownResult(tool.input as Schema.Codec<unknown, unknown>)(args ?? {}, { errors: "all", reportInput: true });
  if (Result.isFailure(decoded)) return text(`✗ ${tool.name}: ${describeIssue(decoded.failure).text}.`);
  const run = handlers[tool.name] as (a: unknown) => Promise<ToolResult>;
  return yield* Effect.tryPromise({ try: () => run(decoded.success), catch: (e) => e }).pipe(
    // Every failure is reported to the agent as the tool's result: that is how MCP says a call failed.
    Effect.catch((e) => Effect.succeed(text(`✗ ${(e as Error).message}`))),
  );
});

/** Registers every tool with the McpServer. */
export const McpTools = Layer.effectDiscard(
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    for (const tool of TOOLS) {
      const { input: _input, ...definition } = tool;
      yield* server.addTool({
        tool: new McpSchema.Tool(definition as ConstructorParameters<typeof McpSchema.Tool>[0]),
        annotations: Context.empty(),
        handle: (payload: unknown) =>
          callTool(tool, payload).pipe(Effect.map((r) => new McpSchema.CallToolResult({ content: r.content as McpSchema.CallToolResult["content"], isError: r.isError }))),
      });
    }
  }),
);

/** The server over stdio, until the client closes it. */
export const McpServerLayer = McpServer.layerStdio({
  name: "screenplay",
  version: pkg.version,
  instructions: INSTRUCTIONS,
  protocols: [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18, McpProtocol.v2025_03_26, McpProtocol.v2024_11_05],
  registrations: McpTools,
}).pipe(Layer.provide(NodeStdio.layer), Layer.provide(Layer.succeed(Logger.LogToStderr, true)));

/** When the client goes away, close the browser this server opened. */
const closeStartedSession = Effect.promise(async () => {
  if (!startedPid) return;
  const info = readSession();
  if (info?.pid === startedPid && (await sessionAlive(info))) await stopSession();
});

/** Serve until stdin closes or the process is told to stop. */
export const mcpServer = Layer.launch(McpServerLayer).pipe(Effect.ensuring(closeStartedSession));

export const runMcpServer = (): Promise<void> => Effect.runPromise(mcpServer);
