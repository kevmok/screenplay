#!/usr/bin/env node
import { basename, join, resolve, dirname, relative } from "node:path";
import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import type { BrowserContext, Page } from "playwright";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Console, Effect, Layer, Option, Result, Schema } from "effect";
import { Argument, CliConfig, Command, Flag, GlobalFlag } from "effect/cli";
import { resolveConfig } from "./config.js";
import { ConfigError } from "./errors.js";
import { packageRoot } from "./paths.js";
import { decodeUserConfigSync } from "./schema/config.js";
import type { UserScenarioConfig } from "./types.js";

/*
 * Every command's work lives in modules that load Playwright, tsx or the renderer. They are
 * imported when a command runs, so `--version` and `--help` start in a few tens of milliseconds,
 * and `do` pays only for the session client. The bundle keeps those imports lazy (see
 * scripts/bundle.mjs).
 */

const PackageJson = Schema.Struct({ name: Schema.String, version: Schema.String, description: Schema.String });
const pkg = Schema.decodeUnknownSync(PackageJson)(JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")));
const log = (s: string) => console.error(s);

/** A flag's value as the handlers read it: an absent optional flag is undefined. */
type Plain<T> = { -readonly [K in keyof T]: T[K] extends Option.Option<infer A> ? A | undefined : T[K] };
const plain = <T extends object>(o: T) =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Option.isOption(v) ? Option.getOrUndefined(v) : v])) as Plain<T>;

/** `--config` JSON, checked against the config schema like any other config. */
function parseConfigFlag(json: string): UserScenarioConfig {
  const parsed = Result.try(() => JSON.parse(json) as unknown);
  if (Result.isFailure(parsed)) throw new ConfigError({ message: `--config is not valid JSON: ${(parsed.failure as Error).message}.` });
  return decodeUserConfigSync(parsed.success, "--config");
}

function parseOverrides(o: { config?: string; width?: string; height?: string; fps?: string; viewport?: string; dpr?: string; chromium?: string; headed?: boolean; state?: string; profile?: string }): UserScenarioConfig {
  const c: UserScenarioConfig = o.config ? parseConfigFlag(o.config) : {};
  c.output ??= {};
  c.viewport ??= {};
  c.browser ??= {};
  if (o.width) c.output.width = Number(o.width);
  if (o.height) c.output.height = Number(o.height);
  if (o.fps) c.output.fps = Number(o.fps);
  if (o.viewport) {
    const [w, h] = o.viewport.split("x").map(Number);
    c.viewport.width = w;
    c.viewport.height = h;
  }
  if (o.dpr) c.viewport.deviceScaleFactor = Number(o.dpr);
  if (o.chromium) c.browser.executablePath = o.chromium;
  if (o.headed) c.browser.headless = false;
  if (o.state) c.browser.storageState = resolve(o.state);
  if (o.profile) c.browser.userDataDir = resolve(o.profile);
  return c;
}

function defaultOutDir(scenarioFile: string, name?: string) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return join("recordings", `${name ?? basename(scenarioFile).replace(/\.[^.]+$/, "")}-${stamp}`);
}

// ---------------------------------------------------------------------------
// Flags
// ---------------------------------------------------------------------------

/** A flag that takes a value, such as `--out <dir>`. */
const value = (name: string, metavar: string, description: string, alias?: string) => {
  const f = Flag.String(name).pipe(Flag.withMetavar(metavar), Flag.withDescription(description), Flag.optional);
  return alias ? Flag.withAlias(f, alias) : f;
};
/** A value flag with a default, shown in its help the way it always was. */
const valueOr = (name: string, metavar: string, description: string, fallback: string, alias?: string) => {
  const f = Flag.String(name).pipe(Flag.withMetavar(metavar), Flag.withDescription(`${description} (default: ${JSON.stringify(fallback)})`), Flag.withDefault(fallback));
  return alias ? Flag.withAlias(f, alias) : f;
};
const on = (name: string, description: string) => Flag.Boolean(name).pipe(Flag.withoutNegation, Flag.withDescription(description), Flag.withDefault(false));
/** `--no-<thing>`: turns off something that is on by default. */
const off = on;

const shared = {
  config: value("config", "json", "JSON config overrides", "c"),
  viewport: value("viewport", "WxH", "browser viewport, e.g. 1920x1080"),
  dpr: value("dpr", "n", "device scale factor (2 = retina)"),
  width: value("width", "px", "output width"),
  height: value("height", "px", "output height"),
  fps: value("fps", "n", "output frame rate"),
  chromium: value("chromium", "path", "Chromium/Chrome executable to use"),
  headed: on("headed", "show the browser window"),
  state: value("state", "file", "Playwright storage state file (cookies, localStorage, IndexedDB)"),
  profile: value("profile", "dir", "persistent Chromium user data dir"),
};

const scenarioLogin = value("scenario", "file", "when no session is running, start one using this scenario's login setup");

/**
 * A command whose work is a Promise. A failure prints its stack, as the CLI always has, and
 * exits 1. `waitOnSignal` keeps Ctrl-C from ending the process under a runner that saves the
 * take and exits 130 itself.
 */
function command<const Name extends string, const C extends Command.Command.Config>(
  name: Name,
  description: string,
  config: C,
  run: (o: Plain<Command.Command.Config.Infer<C>>) => Promise<void>,
  options: { waitOnSignal?: boolean } = {},
) {
  return Command.make(name, config, (o) => {
    const work = Effect.tryPromise({ try: () => run(plain(o as object) as Plain<Command.Command.Config.Infer<C>>), catch: (e) => e });
    return (options.waitOnSignal ? Effect.uninterruptible(work) : work).pipe(
      Effect.tapError((e) => Effect.sync(() => console.error(failureText(e)))),
    );
  }).pipe(Command.withDescription(description));
}

/**
 * A failure as the CLI prints it: what went wrong, then where. A tagged error is made inside a
 * fiber, so its own stack is Effect's run loop. The error it wraps still has the stack that runs
 * through the scenario's line, which is the line an agent goes and fixes.
 */
function failureText(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  let origin: Error = e;
  while (origin.cause instanceof Error) origin = origin.cause;
  if (origin !== e) return [e.message, ...(origin.stack ?? "").split("\n").filter((l) => /^\s+at /.test(l))].join("\n");
  // A tagged error with nothing under it is screenplay's own sentence, and complete without the fiber's frames.
  return "_tag" in e ? e.message : (e.stack ?? e.message);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const record = command(
  "record",
  "Run a scenario, capture it, and (by default) render the final video",
  {
    scenario: Argument.String("scenario").pipe(Argument.withDescription("scenario .ts/.js file")),
    ...shared,
    out: value("out", "dir", "output directory", "o"),
    noRender: off("no-render", "only capture raw frames + manifest; render later with `screenplay render`"),
    noContactSheet: off("no-contact-sheet", "skip the keyframe sheet"),
    noSession: off("no-session", "launch a fresh browser instead of a tab of the running session"),
  },
  async (o) => {
    const [{ loadScenario }, { recordScenario }, { renderRecording }] = await Promise.all([import("./load-scenario.js"), import("./runner/index.js"), import("./compositor/render.js")]);
    const file = o.scenario;
    const scenario = await loadScenario(file);
    const overrides = parseOverrides(o);
    const outDir = o.out ?? defaultOutDir(file, scenario.config.name);
    const rec = await recordScenario(scenario, { outDir, config: overrides, log, session: !o.noSession });
    if (!o.noRender) {
      // The overrides are already in manifest.config, so passing them again would only save a duplicate look.
      const res = await renderRecording({ recordingDir: rec.outDir, contactSheet: !o.noContactSheet, log, onProgress: progress });
      console.log(JSON.stringify({ outDir: rec.outDir, video: res.outFile, steps: rec.stepSheet, keyframes: res.contactSheet, durationMs: res.durationMs, ...warn(rec.warnings) }, null, 2));
    } else {
      console.log(JSON.stringify({ outDir: rec.outDir, manifest: rec.manifestPath, steps: rec.stepSheet, frames: rec.manifest.frames.length, ...warn(rec.warnings) }, null, 2));
    }
  },
  { waitOnSignal: true },
);

/** Warnings go in the JSON result only when there are some. */
const warn = (w: string[]) => (w.length ? { warnings: w } : {});

const sessionStart = command(
  "start",
  "Launch the session browser and log in once (spawns a detached daemon)",
  {
    scenario: value("scenario", "file", "reuse this scenario's config and explore.setup for login"),
    url: value("url", "url", "page to open after setup"),
    port: value("port", "n", 'CDP debug port (or SCREENPLAY_SESSION_PORT) (default: "9222")'),
    profile: value("profile", "dir", 'persistent Chromium user data dir (default: "/tmp/screenplay-session", or "/tmp/screenplay-session-<port>" on another port)'),
    headed: on("headed", "show the browser window"),
  },
  async (o) => {
    const { readSession, sessionAlive, startSessionDaemon, waitForSession, sessionPort, profileFor } = await import("./runner/session-store.js");
    const existing = readSession();
    if (existing && (await sessionAlive(existing))) {
      console.log(JSON.stringify({ status: "already-running", ...existing }, null, 2));
      return;
    }
    const { loadScenario } = await import("./load-scenario.js");
    const scenario = o.scenario ? await loadScenario(o.scenario) : undefined;
    const port = o.port ?? String(sessionPort());
    const { pid } = startSessionDaemon({
      port: Number(port),
      userDataDir: resolve(o.profile ?? profileFor(sessionPort())),
      url: o.url,
      setup: o.scenario ? resolve(o.scenario) : undefined,
      config: resolveConfig(scenario?.config, { browser: { headless: !o.headed } }),
      log,
    });
    const info = await waitForSession(pid);
    if (info.setupError) {
      console.log(JSON.stringify({ status: "started-but-login-failed", ...info }, null, 2));
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify({ status: "started", ...info }, null, 2));
  },
);

const sessionStatus = command("status", "Report whether a session is running and where it is", {}, async () => {
  const { readSession, sessionAlive } = await import("./runner/session-store.js");
  const info = readSession();
  if (!info) return console.log(JSON.stringify({ status: "none" }, null, 2));
  const alive = await sessionAlive(info);
  console.log(JSON.stringify({ status: alive ? "running" : "stale", ...info }, null, 2));
});

const sessionStop = command("stop", "Stop the session browser", {}, async () => {
  const { readSession, stopSessionDaemon, clearSession } = await import("./runner/session-store.js");
  const info = readSession();
  if (!info) return console.log(JSON.stringify({ status: "none" }, null, 2));
  await stopSessionDaemon(info.pid);
  clearSession();
  console.log(JSON.stringify({ status: "stopped", pid: info.pid }, null, 2));
});

/** Print a daemon reply; a failed step is a failed command. */
function printReply(reply: { ok: boolean; lines: string[] }) {
  console.log(reply.lines.filter(Boolean).join("\n"));
  if (!reply.ok) process.exitCode = 1;
}

/** What an exported scenario should import: the package, or this repo's source when run from inside it. */
function packageImport(fromFile: string): string {
  const file = resolve("package.json");
  if (!existsSync(file)) return pkg.name;
  // A folder whose package.json does not read is simply not this repo.
  const here = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String }))(Result.getOrUndefined(Result.try(() => JSON.parse(readFileSync(file, "utf8")))));
  if (Option.isSome(here) && here.value.name === pkg.name && existsSync(resolve("src/index.ts"))) {
    const rel = relative(dirname(resolve(fromFile)), resolve("src/index.js"));
    return rel.startsWith(".") ? rel : `./${rel}`;
  }
  return pkg.name;
}

const doCmd = command(
  "do",
  "Act in the live session and see what changed: goto, click, type, press, hover, scroll, scroll-to, wait-for, wait-url, wait, zoom, zoom-out, spotlight, spotlight-off, caption, sound",
  {
    verb: Argument.String("verb").pipe(Argument.withDescription("what to do")),
    args: Argument.String("args").pipe(Argument.withDescription('the target in plain words ("new project"), then any text. Also role:name, text=…, css=…, or x,y'), Argument.variadic()),
    role: value("role", "role", "only consider elements with this ARIA role"),
    nth: value("nth", "n", "pick the n-th of several equally good matches"),
    timeout: valueOr("timeout", "ms", "for wait-for and wait-url", "30000"),
    gone: on("gone", "wait-for: wait until it disappears"),
    scenario: scenarioLogin,
  },
  async (o) => {
    const { ensureSession, sendCommand } = await import("./runner/session-store.js");
    const verb = o.verb;
    const isWait = verb === "wait-for" || verb === "wait-url";
    const info = await ensureSession({ scenario: o.scenario, log });
    printReply(
      await sendCommand(info, "/do", {
        verb, args: o.args, role: o.role, nth: o.nth ? Number(o.nth) : undefined, gone: o.gone || undefined,
        timeout: isWait ? Number(o.timeout) : undefined,
      }),
    );
  },
);

const run = command(
  "run",
  "Run several steps as one script against the live session: the body of an async function, in JavaScript or TypeScript, with `s` (one method per `do` verb, plus mark and look), `console` and `sleep`. Prints one line per step, what the script printed, and the page at the end",
  {
    file: Argument.String("file").pipe(Argument.withDescription("script file; - or nothing reads it from stdin"), Argument.optional),
    timeout: valueOr("timeout", "ms", "give up on the whole run after this long", "120000"),
    scenario: scenarioLogin,
  },
  async (o) => {
    const code = o.file && o.file !== "-" ? readFileSync(resolve(o.file), "utf8") : await readStdin();
    const { ensureSession } = await import("./runner/session-store.js");
    const { runCodePromise } = await import("./code-mode/run.js");
    const info = await ensureSession({ scenario: o.scenario, log });
    printReply(await runCodePromise(info, code, { timeoutMs: Number(o.timeout) }));
  },
);

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new Error("screenplay run reads the script from a file or from stdin. Pass a file, or pipe the script in: screenplay run - < steps.ts");
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

const look = command(
  "look",
  "Show the session's page: every element on screen numbered and grouped by region, plus a screenshot with the same numbers drawn on it",
  {
    role: value("role", "role", "only this ARIA role"),
    filter: value("filter", "text", "only names containing this text"),
    all: on("all", "also list what is scrolled off screen, not only its headings"),
    scenario: scenarioLogin,
  },
  async (o) => {
    const { ensureSession, sendCommand } = await import("./runner/session-store.js");
    const info = await ensureSession({ scenario: o.scenario, log });
    printReply(await sendCommand(info, "/look", { role: o.role, filter: o.filter, all: o.all || undefined }));
  },
);

const mark = command(
  "mark",
  "Name a beat in the journal. `screenplay mark setup`: unrecorded setup begins. `screenplay mark start`: the recording begins. Everything before either was looking around",
  { name: Argument.String("name") },
  async (o) => {
    const { ensureSession, sendCommand } = await import("./runner/session-store.js");
    const info = await ensureSession({ log });
    printReply(await sendCommand(info, "/do", { verb: "mark", args: [o.name] }));
  },
);

/** "3 5-8" -> [3,5,6,7,8] */
function parseIds(parts: ReadonlyArray<string>): number[] {
  const ids: number[] = [];
  for (const part of parts.flatMap((p) => p.split(","))) {
    const m = /^#?(\d+)(?:-#?(\d+))?$/.exec(part.trim());
    if (!m) throw new Error(`Not a step id or range: ${part}`);
    for (let i = Number(m[1]); i <= Number(m[2] ?? m[1]); i++) ids.push(i);
  }
  return ids;
}

const journal = command(
  "journal",
  "Show the steps taken with `screenplay do` and which of them will be exported. Detours are left out automatically",
  {
    action: Argument.String("action").pipe(Argument.withDescription("drop | keep | setup | clear"), Argument.optional),
    ids: Argument.String("ids").pipe(Argument.withDescription("step ids or ranges, e.g. 5-8"), Argument.variadic()),
  },
  async (o) => {
    const action = o.action;
    if (action && !["drop", "keep", "setup", "clear"].includes(action)) throw new Error("Use: screenplay journal [drop|keep|setup <ids>] [clear]");
    const { ensureSession, sendCommand } = await import("./runner/session-store.js");
    const info = await ensureSession({ log });
    printReply(await sendCommand(info, "/journal", { action, ids: parseIds(o.ids) }));
  },
);

const sessionExport = command(
  "export",
  "Write the kept journal steps as a scenario, after replaying them in a fresh tab to prove the path holds",
  {
    file: Argument.String("file").pipe(Argument.withDescription("scenario file to write")),
    name: value("name", "name", "scenario name"),
    from: value("from", "scenario", "inherit config and login setup from this scenario (defaults to the one the session started with)"),
    noVerify: off("no-verify", "skip the replay"),
    force: on("force", "overwrite the whole file, even if it was hand-written or its steps were edited"),
  },
  async (o) => {
    const { ensureSession, sendCommand } = await import("./runner/session-store.js");
    const file = o.file;
    const info = await ensureSession({ log });
    printReply(
      await sendCommand(info, "/export", {
        file: resolve(file), name: o.name ?? basename(file).replace(/\.[^.]+$/, ""), from: o.from ? resolve(o.from) : undefined,
        verify: !o.noVerify, force: o.force || undefined, pkg: packageImport(file), budget: 180000,
      }),
    );
  },
);

const sessionCmd = Command.make("session").pipe(
  Command.withDescription("Keep one logged-in browser alive so explore/find/act attach instead of relaunching"),
  Command.withSubcommands([sessionStart, sessionStatus, sessionStop, sessionExport]),
);

const find = command(
  "find",
  "List elements matching a role and name on a page (no scenario needed)",
  {
    url: Argument.String("url").pipe(Argument.withDescription("page to inspect; with --scenario, a path relative to the scenario's baseUrl")),
    role: Flag.String("role").pipe(Flag.withMetavar("role"), Flag.withDescription("ARIA role, e.g. button, link, textbox, heading")),
    name: value("name", "text", "accessible name; omit to list every element with that role"),
    scenario: value("scenario", "file", "reuse a scenario's config, baseUrl and login setup before searching"),
    base: value("base", "url", "base URL for relative navigation"),
    waitFor: value("wait-for", "selector", "wait for this selector before searching"),
    settle: value("settle", "ms", "extra settle time after load"),
    within: value("within", "selector", "scope the search to a container"),
    state: value("state", "file", "Playwright storage state file (cookies, localStorage, IndexedDB)"),
    profile: value("profile", "dir", "persistent Chromium user data dir"),
    noSession: off("no-session", "ignore a running screenplay session and launch a fresh browser"),
  },
  async (o) => {
    const { readSession, sessionAlive } = await import("./runner/session-store.js");
    const { connectToSession, launchBrowser } = await import("./browser.js");
    const url = o.url;
    let config = resolveConfig(parseOverrides(o));
    let base = o.base ?? "";
    let setup: ((page: import("playwright").Page) => Promise<void>) | undefined;

    // Reusing a scenario is what makes this usable against a logged-in app: the scenario
    // already knows how to log in, so no storage state file is needed.
    if (o.scenario) {
      const { loadScenario } = await import("./load-scenario.js");
      const scenario = await loadScenario(o.scenario);
      config = resolveConfig(scenario.config, parseOverrides(o));
      base = scenario.explore?.baseUrl ?? base;
      setup = scenario.explore?.setup;
    }

    const session = readSession();
    const useSession = !o.noSession && session && (await sessionAlive(session));
    // A live session already knows its origin, so a path needs no --base. A session URL that
    // does not parse (about:blank) knows no origin, which the check below reports.
    if (!base && useSession && session?.url && URL.canParse(session.url)) base = new URL(session.url).origin;

    const target = /^https?:/.test(url) ? url : `${base}${url}`;
    if (!/^https?:/.test(target)) {
      throw new Error("Pass --base <url>, --scenario <file> with a baseUrl, a full URL, or start a session with an --url.");
    }
    const launched = useSession
      ? await connectToSession(session!.port, config.browser)
      : await launchBrowser(config.browser, config.viewport, log);
    try {
      const page = launched.context.pages()[0] ?? (await launched.context.newPage());
      if (setup && !useSession) await setup(page);
      await page.goto(target, { waitUntil: "domcontentloaded" });
      // A page that keeps polling never goes idle; searching it as it is beats failing.
      await page.waitForLoadState("networkidle", { timeout: 20000 }).catch((e: Error) => {
        if (e.name !== "TimeoutError") throw e;
      });
      if (o.waitFor) await page.locator(o.waitFor).first().waitFor({ state: "visible" });
      if (o.settle) await page.waitForTimeout(Number(o.settle));
      const name = o.name ? new RegExp(o.name, "i") : undefined;
      const { findAllRoleTargets } = await import("./resolver.js");
      const matches = await findAllRoleTargets(page, { role: o.role, name, within: o.within } as any);
      // Matches without a box are not on screen; listing them as x:-1 only misleads.
      const visible = matches.filter((m) => m.width > 0 && m.height > 0);
      console.log(JSON.stringify({ url: page.url(), count: visible.length, hidden: matches.length - visible.length, matches: visible }, null, 2));
      if (!visible.length) process.exitCode = 1;
    } finally {
      await launched.close();
    }
  },
);

const explore = command(
  "explore",
  "Visit pages once and inventory every clickable element into an index with @eNN handles",
  {
    target: Argument.String("target").pipe(Argument.withDescription("a scenario file, or a URL/path to inventory")),
    ...shared,
    out: value("out", "dir", "output directory", "o"),
    base: value("base", "url", "base URL prepended to relative paths"),
    path: Flag.String("path").pipe(Flag.withMetavar("path"), Flag.withDescription("extra paths to visit (repeatable: --path /a --path /b)"), Flag.atLeast(0)),
    waitFor: value("wait-for", "selector", "wait for this selector on each page before inventorying"),
    settle: value("settle", "ms", "extra settle time per page"),
    noHtml: off("no-html", "skip the HTML inventory page"),
    noSession: off("no-session", "ignore a running screenplay session and launch a fresh browser"),
    list: on("list", "print the inventory to stdout as text instead of writing files"),
  },
  async (o) => {
    const target = o.target;
    const isScenario = /\.(ts|mts|cts|tsx|js|mjs|cjs)$/.test(target);
    const overrides = parseOverrides(o);
    let pages: { path: string; waitFor?: string; settle?: number }[];
    let baseUrl = o.base;
    let setup: ((page: import("playwright").Page) => Promise<void>) | undefined;

    if (isScenario) {
      const { loadScenario } = await import("./load-scenario.js");
      const scenario = await loadScenario(target);
      const plan = scenario.explore;
      if (!plan) throw new Error(`${target} does not export an \`explore\` plan. Add one, or pass a URL to inventory directly.`);
      pages = plan.pages;
      baseUrl = baseUrl ?? plan.baseUrl;
      setup = plan.setup;
      overrides.name = undefined;
      for (const p of o.path) pages.push({ path: p, waitFor: o.waitFor, settle: o.settle ? Number(o.settle) : undefined });
    } else {
      if (!baseUrl) throw new Error("Pass --base <url> when inventorying a URL directly, or use a scenario file.");
      pages = [{ path: target, waitFor: o.waitFor, settle: o.settle ? Number(o.settle) : undefined }];
      for (const p of o.path) pages.push({ path: p, waitFor: o.waitFor, settle: o.settle ? Number(o.settle) : undefined });
    }

    const outDir = o.out ?? join("recordings", `explore-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`);
    const { exploreScenario } = await import("./runner/explore.js");
    const res = await exploreScenario({ pages, outDir, baseUrl, setup, config: overrides, log, html: !o.noHtml, noSession: o.noSession });

    if (o.list) {
      for (const page of res.bundle.pages) {
        console.log(`\n${page.url}`);
        for (const el of page.elements) {
          console.log(`  ${el.handle.padEnd(6)} ${el.role.padEnd(9)} ${JSON.stringify(el.name).slice(0, 70)}${el.disabled ? " (disabled)" : ""}`);
        }
      }
    }
    console.log(
      JSON.stringify(
        {
          outDir: res.outDir,
          index: res.indexPath,
          pages: res.bundle.pages.map((p) => ({ url: p.url, elements: p.elements.length, ambiguous: p.ambiguous.length })),
          total: res.bundle.pages.reduce((n, p) => n + p.elements.length, 0),
          pagesSheet: res.sheets[0],
          html: res.html,
        },
        null,
        2,
      ),
    );
  },
);

const render = command(
  "render",
  "Render (or re-render) a captured recording with the given look. The recording keeps that look for later renders",
  {
    recordingDir: Argument.String("recordingDir").pipe(Argument.withDescription("directory containing manifest.json")),
    ...shared,
    out: value("out", "file", "output video file", "o"),
    noContactSheet: off("no-contact-sheet", "skip the keyframe sheet"),
    resetLook: on("reset-look", "drop the look saved by earlier renders and start again from the recorded config"),
  },
  async (o) => {
    const { renderRecording } = await import("./compositor/render.js");
    const res = await renderRecording({ recordingDir: o.recordingDir, outFile: o.out, config: parseOverrides(o), resetLook: o.resetLook || undefined, contactSheet: !o.noContactSheet, log, onProgress: progress });
    console.log(JSON.stringify({ video: res.outFile, keyframes: res.contactSheet, durationMs: res.durationMs }, null, 2));
  },
);

const dryRun = command(
  "dry-run",
  "Run a scenario at recording pace without capturing or rendering, screenshotting every step into one contact sheet",
  {
    scenario: Argument.String("scenario").pipe(Argument.withDescription("scenario .ts/.js file")),
    ...shared,
    out: value("out", "dir", "output directory", "o"),
    scale: value("scale", "n", "screenshot scale factor, e.g. 0.5"),
    columns: value("columns", "n", "contact sheet columns"),
    fast: on("fast", "skip pacing: instant typing, no waits. Quicker, but not the run the recording will be"),
    noContactSheet: off("no-contact-sheet", "keep individual screenshots only"),
    noSession: off("no-session", "launch a fresh browser instead of a tab of the running session"),
  },
  async (o) => {
    const [{ loadScenario }, { dryRunScenario }] = await Promise.all([import("./load-scenario.js"), import("./runner/index.js")]);
    const file = o.scenario;
    const scenario = await loadScenario(file);
    const overrides = parseOverrides(o);
    overrides.dryRun = { ...(overrides.dryRun ?? {}) };
    if (o.scale) overrides.dryRun.scale = Number(o.scale);
    if (o.columns) overrides.dryRun.columns = Number(o.columns);
    if (o.noContactSheet) overrides.dryRun.contactSheet = false;
    const outDir = o.out ?? defaultOutDir(file, scenario.config.name);
    const res = await dryRunScenario(scenario, { outDir, config: overrides, log, fast: o.fast || undefined, session: !o.noSession });
    console.log(JSON.stringify({ outDir: res.outDir, contactSheet: res.contactSheet, steps: res.steps.length, error: res.error, ...warn(res.warnings) }, null, 2));
    if (res.error) process.exitCode = 1;
  },
  { waitOnSignal: true },
);

/**
 * Wait until the login is over: Enter on stdin, a page URL matching `url`, the last window
 * closing, or `timeoutSec` passing. A closed window is caught when its last page closes, while
 * the context is still alive.
 */
function loginEnded(context: BrowserContext, url?: RegExp, timeoutSec?: number) {
  return new Promise<{ how: "enter" | "url" | "closed" | "timeout"; page?: Page }>((r) => {
    process.stdin.once("data", () => r({ how: "enter" }));
    if (timeoutSec) setTimeout(() => r({ how: "timeout" }), timeoutSec * 1000);
    const watch = (page: Page) => {
      page.on("close", () => {
        if (!context.pages().length) r({ how: "closed" });
      });
      if (!url) return;
      page.on("framenavigated", (f) => {
        if (f === page.mainFrame() && url.test(f.url())) r({ how: "url", page });
      });
      if (url.test(page.url())) r({ how: "url", page });
    };
    context.pages().forEach(watch);
    context.on("page", watch);
  });
}

const login = command(
  "login",
  "Open a visible browser so you can log in, then save cookies/localStorage/IndexedDB to a state file",
  {
    url: Flag.String("url").pipe(Flag.withMetavar("url"), Flag.withDescription("page to open")),
    out: valueOr("out", "file", "state file", "state.json", "o"),
    waitForUrl: value("wait-for-url", "regex", "save as soon as a page URL matches this regular expression, e.g. /dashboard. Needs no terminal"),
    timeout: value("timeout", "seconds", "give up with an error if the login has not finished by then (default: no limit)"),
    chromium: value("chromium", "path", "Chromium/Chrome executable to use"),
    profile: value("profile", "dir", "persistent Chromium user data dir to reuse"),
  },
  async (o) => {
    const { launchBrowser } = await import("./browser.js");
    const url = o.waitForUrl ? new RegExp(o.waitForUrl) : undefined;
    const timeout = o.timeout === undefined ? undefined : Number(o.timeout);
    if (timeout !== undefined && !(timeout > 0)) throw new Error(`--timeout takes a number of seconds, not "${o.timeout}".`);
    const out = resolve(o.out);
    const cfg = resolveConfig({ browser: { headless: false, executablePath: o.chromium, userDataDir: o.profile } });
    const launched = await launchBrowser(cfg.browser, { width: 1280, height: 800, deviceScaleFactor: 1 }, log);
    const fail = async (msg: string, code = 1) => {
      log(msg);
      // The login already failed and says so; a browser that will not close changes nothing.
      await launched.close().catch((e: Error) => log(`(the browser did not close cleanly: ${e.message})`));
      process.exit(code);
    };
    // A normal context outlives its windows. A --profile browser does not: once its last window
    // closes, Chromium unloads the profile (and quits on Linux and Windows), so its state can't be read.
    const closeSaves = !o.profile;
    const page = launched.context.pages()[0] ?? (await launched.context.newPage());
    await page.goto(o.url);
    if (url) log(`Log in in the browser window. The state is saved once a page URL matches "${o.waitForUrl}"...`);
    else if (process.stdin.isTTY) log(`Log in in the browser window, then press Enter here${closeSaves ? " or close the window" : ""} to save the state...`);
    else if (closeSaves) log("Log in in the browser window, then close the window to save the state. (stdin is not a terminal, so Enter can't save it. To save without closing the window, run with --wait-for-url <regex>, a URL the app shows once you are logged in.)");
    else log("stdin is not a terminal, so Enter can't save the state, and with --profile closing the window can't either. Run with --wait-for-url <regex>, a URL the app shows once you are logged in.");
    const ended = await loginEnded(launched.context, url, timeout);
    if (ended.how === "timeout") {
      await fail(`screenplay login gave up after ${timeout}s: ${url ? `no page reached a URL matching "${o.waitForUrl}"` : "the login was not finished"}. Nothing was saved.`, 124);
    }
    if (ended.how === "closed" && url) await fail(`The browser window was closed before any page reached a URL matching "${o.waitForUrl}". Nothing was saved.`);
    // The page the login landed on may still be storing its tokens. One that never goes idle has had 10s.
    await ended.page?.waitForLoadState("networkidle", { timeout: 10000 }).catch((e: Error) => {
      if (e.name !== "TimeoutError") throw e;
    });
    if (!closeSaves && !launched.context.pages().length) {
      await fail("The browser window was closed before the state was saved, and a --profile browser can't be read after that. Nothing was saved. Keep the window open, and press Enter or pass --wait-for-url.");
    }
    // storageState has no timeout of its own, and a browser that is going away may never answer it.
    // Either way nothing can be saved, which the next line reports.
    const state = await Promise.race([
      launched.context.storageState({ indexedDB: true }),
      new Promise<undefined>((r) => setTimeout(r, 30000)),
    ]).catch((): undefined => undefined);
    if (!state) await fail("The browser closed or stopped responding before its state could be read. Nothing was saved.");
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(state, null, 2));
    await launched.close();
    console.log(JSON.stringify({ state: out }));
    process.exit(0);
  },
);

/** Videos render on Skia alone: without it nothing renders, so both checks say so plainly. */
const SKIA_MISSING = "videos cannot be rendered on this machine. Reinstall screenplay so @napi-rs/canvas fetches its binary for this platform";

const doctor = command(
  "doctor",
  "Check Chromium, ffmpeg and the renderer",
  { chromium: value("chromium", "path", "Chromium/Chrome executable to use") },
  async (o) => {
    const [{ chromiumInfo }, { ffmpegVersion }, { nativeRendererError }] = await Promise.all([import("./browser.js"), import("./ffmpeg.js"), import("./compositor/render.js")]);
    const cfg = resolveConfig({ browser: { executablePath: o.chromium } });
    let chromium: { path: string; version?: string } | { error: string };
    try {
      chromium = chromiumInfo(cfg.browser);
    } catch (e) {
      // Reported in the JSON, which is what doctor is for.
      chromium = { error: (e as Error).message };
    }
    const nativeErr = await nativeRendererError();
    const renderer = nativeErr ? { error: `Skia canvas did not load (${nativeErr.split("\n")[0]}); ${SKIA_MISSING}` } : "skia";
    console.log(JSON.stringify({ chromium, ffmpeg: ffmpegVersion() ?? "missing", renderer, node: process.version, platform: process.platform }, null, 2));
  },
);

const setup = command(
  "setup",
  "Get this machine ready to record: download Chromium, check ffmpeg, and prove a headless browser starts. Safe to run again",
  {
    withDeps: on("with-deps", "also install the system libraries Chromium needs on Linux (uses sudo when not root)"),
    chromium: value("chromium", "path", "use this Chromium/Chrome instead of downloading one"),
  },
  async (o) => {
    const steps: { step: string; ok: boolean; detail: string }[] = [];
    const say = (step: string, ok: boolean, detail: string) => {
      steps.push({ step, ok, detail });
      console.log(`${ok ? "✓" : "✗"} ${step}: ${detail}`);
    };
    const major = Number(process.versions.node.split(".")[0]);
    say("node", major >= 20, major >= 20 ? process.version : `${process.version} is too old; install Node 20 or newer`);

    const cfg = resolveConfig({ browser: { executablePath: o.chromium } });
    const browser = await import("./browser.js");
    if (o.withDeps && process.platform === "linux") {
      const { spawnSync } = await import("node:child_process");
      const cli = browser.playwrightCli();
      const root = process.getuid?.() === 0;
      const res = spawnSync(root ? process.execPath : "sudo", root ? [cli, "install-deps", "chromium"] : [process.execPath, cli, "install-deps", "chromium"], { stdio: "inherit" });
      say("system libraries", res.status === 0, res.status === 0 ? "installed" : "install-deps failed; run it with sudo yourself");
    }
    try {
      browser.ensureChromium(cfg.browser, log);
      const info = browser.chromiumInfo(cfg.browser);
      say("chromium", true, `${info.version ?? "installed"} at ${info.path}`);
    } catch (e) {
      say("chromium", false, (e as Error).message);
    }
    const { ffmpegVersion } = await import("./ffmpeg.js");
    const ff = ffmpegVersion();
    say("ffmpeg", !!ff, ff ? ff.split(" Copyright")[0] : "missing; set FFMPEG_PATH to an ffmpeg binary");
    const { nativeRendererError } = await import("./compositor/render.js");
    const nativeErr = await nativeRendererError();
    say("native renderer", !nativeErr, nativeErr ? `unavailable (${nativeErr.split("\n")[0]}); ${SKIA_MISSING}` : "Skia canvas loads; videos render without a browser");

    // The real test: can a headless browser start and render a page here?
    try {
      const { chromium } = await import("playwright");
      const launchedBrowser = await chromium.launch({ headless: true, executablePath: browser.resolveExecutablePath(cfg.browser) });
      const page = await launchedBrowser.newPage();
      await page.setContent("<h1>screenplay</h1>");
      await launchedBrowser.close();
      say("headless launch", true, "Chromium starts and renders a page");
    } catch (e) {
      const msg = (e as Error).message.split("\n").slice(0, 3).join(" ");
      const missingLibs = /shared librar|error while loading|install-deps|dependencies/i.test(msg);
      say("headless launch", false, missingLibs && process.platform === "linux" ? `system libraries are missing. Run \`npx screenplay setup --with-deps\` (needs sudo). ${msg}` : msg);
    }
    const ok = steps.every((s) => s.ok);
    console.log(ok ? "\nReady. Next: npx screenplay do goto <url>" : "\nNot ready: fix the ✗ lines above and run setup again.");
    if (!ok) process.exitCode = 1;
  },
);

const init = command(
  "init",
  "Write an example scenario file",
  { file: Argument.String("file").pipe(Argument.withDescription('file to create (default: "scenario.ts")'), Argument.withDefault("scenario.ts")) },
  async (o) => {
    const file = o.file;
    writeFileSync(
      resolve(file),
      `import { defineScenario } from "${packageImport(file)}";

export default defineScenario(
  {
    name: "demo",
    viewport: { width: 1920, height: 1080, deviceScaleFactor: 2 },
    output: { width: 1920, height: 1080, fps: 60 },
    // browser: { storageState: "./state.json" },
  },
  async (s) => {
    await s.goto("http://localhost:3000");
    // Setup steps here are not recorded.
    await s.startRecording();
    await s.wait(600);
    await s.click("text=Get started");
    await s.type("input[name=email]", "hello@example.com", { wpm: 240 });
    await s.zoom("form", { scale: 1.6 });
    await s.wait(1200);
    await s.zoomOut();
    await s.stopRecording();
  },
);
`,
    );
    console.log(`Wrote ${resolve(file)}`);
  },
);

const GUIDE = `screenplay in one screen

THE LOOP (no scenario file, no selectors, no probe scripts)
  screenplay do goto http://localhost:3000/projects        # first command starts the browser
  screenplay do click 6                                    # a number from the view below
  screenplay do type 5 "acme-prod"
  screenplay do wait-for "Deployed" --timeout 120000       # slow server step
  screenplay do zoom 14                                    # camera only
  screenplay do zoom-out
  screenplay do spotlight 14                               # dim everything else; spotlight-off ends it
  screenplay do caption "Projects deploy in seconds"       # text over the video; caption with no text clears it
  screenplay session export demo.ts              # replays the path to prove it, then writes it
  screenplay record demo.ts                      # -> output.mp4

  Logged-in app: add --scenario <file with explore.setup or browser.storageState> to the FIRST command. It logs in once.

SEVERAL STEPS AT ONCE
  When you already know the next targets, send them as one script instead of one \`do\` each:
      screenplay run - <<'EOF'
      await s.type("project name", "acme-prod");
      await s.click("create project");
      await s.waitFor("Deployed", { timeout: 120000 });
      EOF
  Each s call is the same journaled step as \`screenplay do\`. It prints one line per step, what the
  script printed, and the view at the end. A failed step stops the script and names its line.

SEEING THE PAGE
  \`screenplay look\` and every \`screenplay do\` that lands on a new page or opens a dialog print the VIEW:
  every element on screen, numbered, grouped by region (header, nav, sidebar, main, dialog),
  with what the markup says it does:
      12 link "Projects" → /projects [current]
      31 button "More" [icon ellipsis] (opens menu)
      40 switch "Email alerts" [off]
  and the path of a screenshot with the same numbers drawn on it (view: /tmp/screenplay-view-…/007-step7.jpg).
  Open the screenshot when the text is not enough: icons, layout, what a chart shows.
  Off-screen content is summarised as its headings; \`scroll-to <n>\` or \`look --all\`.
  Other steps print only what changed: + new elements (with their numbers), - removed,
  ~ state changes, alerts, page errors (!). Numbers always refer to the latest view.

TARGETS
  12                       a number from the latest view (a control literally named "2": button:2)
  "new project"            plain words, best match wins; --nth 2 picks another; --role button narrows
  button:Create            role:name        text=Deployed     css=.monaco-editor     640,360
  The export never writes numbers: each becomes a role+name address that survives a replay.
  Several identical elements (three "Delete" buttons)? The error lists text that sets each apart.

EXPLORING VS RECORDING
  Click around freely. Steps that end up back where they started (open a menu, close it; visit
  a page, come back) are detours and are left out of the export automatically.
  screenplay mark setup           unrecorded setup begins (get the app into the state the video starts from)
  screenplay mark start           the recording begins; with no setup mark, everything before was looking around
  screenplay journal              where each step landed    screenplay journal drop 5-8 | keep 6 | setup 3 | clear

EXPORTING INTO AN EXISTING FILE
  Steps live between "// screenplay:steps-begin" and "// screenplay:steps-end". A re-export replaces only
  that block; config, helpers and login around it are kept. To add steps to a hand-written
  scenario (one with your login), put those two lines in its body and export into it.
  Setup steps use their own pair before startRecording(): "// screenplay:setup-begin" / "// screenplay:setup-end".
  Refused: no markers, hand-edited block, or --force on the file the session logged in from.
  screenplay record reviews each take: steps.jpg (one labelled frame per step), a keyframe sheet, and warnings.
  screenplay dry-run paces the page exactly like a recording without capturing; worth it only when a take is costly to redo.

WHEN SOMETHING FAILS
  The error shows the closest elements and what the page says (headings, alerts, text).
  "login page" or "not found" in that text means the wrong URL or no auth, not a wrong name.
  Nothing hangs: commands give up with a non-zero exit code. Do not wrap them in long timeouts.

MCP
  \`screenplay mcp\` serves all of this as MCP tools (screenplay_do, screenplay_run, screenplay_look, screenplay_export, screenplay_dry_run, screenplay_record, …).
  Each reply carries the screenshot itself, so one call acts and shows the page.
  SCREENPLAY_SESSION_PORT=9322 gives a second agent on the same machine its own browser, profile and journal.

THE LOOK (after the export works)
  Edit the exported file's config: viewport/deviceScaleFactor (capture), output (video size,
  fps), frame (padding, background, radius), cursor, zoom, keys. \`screenplay render <dir>\` restyles
  an existing capture without recording again, and the capture keeps that look for later renders
  (--reset-look drops it). For a sharp 4K output, capture at dpr 3.
  Waits play in real time unless wrapped: s.lapse(8, () => ...) or s.trim(() => ...).
`;

const mcp = Command.make("mcp", {}, () =>
  Effect.gen(function* () {
    const { mcpServer } = yield* Effect.promise(() => import("./mcp.js"));
    yield* mcpServer;
  }),
).pipe(Command.withDescription("Run screenplay as a local MCP server over stdio. It launches Chrome itself; every step returns the numbered view and its screenshot"));

const guide = Command.make("guide", {}, () => Console.log(GUIDE)).pipe(Command.withDescription("The whole agent workflow on one screen. Read this instead of the source"));

const help = Command.make("help", { command: Argument.String("command").pipe(Argument.withDescription("the command, e.g. do or session export"), Argument.variadic()) }, ({ command }) =>
  Effect.suspend(() => main([...command, "--help"])),
).pipe(Command.withDescription("display help for command"));

function progress(done: number, total: number) {
  process.stderr.write(`\r  frame ${done}/${total}`);
  if (done === total) process.stderr.write("\n");
}

const cli = Command.make("screenplay").pipe(
  Command.withDescription(pkg.description),
  Command.withSubcommands([record, sessionCmd, doCmd, run, look, mark, journal, find, explore, render, dryRun, login, doctor, setup, init, mcp, guide, help]),
);

/** `--version` prints the bare version, as scripts that read it expect. */
const Version = GlobalFlag.Action({
  flag: Flag.Boolean("version").pipe(Flag.withAlias("V"), Flag.withoutNegation, Flag.withDescription("output the version number"), Flag.withDefault(false)),
  run: (_, { version }) => Console.log(version),
});

/** The CLI as an Effect: parses argv and runs the command. */
const main = (argv: ReadonlyArray<string>): Effect.Effect<void, unknown> =>
  Command.runWith(cli, { version: pkg.version })(argv).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, CliConfig.layer({ builtIns: [GlobalFlag.Help, Version] }))),
  );

// No discovery command may hang silently: a stuck page is a failure, reported as one.
const BUDGETS: Record<string, number> = { find: 60, explore: 120, look: 60 };
const budget = Number(process.env.SCREENPLAY_BUDGET ?? BUDGETS[process.argv[2] ?? ""] ?? 0);
if (budget > 0) {
  setTimeout(() => {
    console.error(`screenplay ${process.argv[2]} gave up after ${budget}s: the page never became ready. Raise with SCREENPLAY_BUDGET=<seconds> if the app is really that slow.`);
    process.exit(124);
  }, budget * 1000).unref();
}

// Failures print themselves above: the CLI's own messages, or the stack of a failed command.
NodeRuntime.runMain(main(process.argv.slice(2)), { disableErrorReporting: true });
