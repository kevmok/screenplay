/**
 * A persistent browser session: `screenplay session start` launches a headless Chromium once,
 * logs in once, and stays alive. Later `screenplay` commands attach to it over CDP, so exploring
 * and inspecting a logged-in app costs nothing per call.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, statSync, renameSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { spawn } from "node:child_process";
import { Effect, Predicate, Schema } from "effect";
import type { Scope } from "effect";
import type { Page } from "playwright";
import { chromium } from "playwright";
import { resolveExecutablePath, ensureChromium, resolveStorageState } from "../browser.js";
import { resolveConfig } from "../config.js";
import { BrowserError, ScenarioLoadError, SessionError, SessionFileInvalid, SessionNotRunning, SessionOlderBuild, SessionTimeout } from "../errors.js";
import { distFile } from "../paths.js";
import {
  CaptureRequest,
  CaptureStartRequest,
  DoRequest,
  ExportRequest,
  JournalRequest,
  LookRequest,
  makeSessionClient,
  type Reply,
  type SessionRpcClient,
} from "../protocol.js";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import { describeIssue } from "../schema/issue.js";
import { browserCall, messageOf } from "./browser-call.js";
import { decodeSessionInfo } from "../schema/session.js";
import type { BrowserConfig, UserScenarioConfig } from "../types.js";
import type { SessionBrowser, SessionInfo } from "../schema/session.js";

export type { SessionInfo, SessionBrowser };

/**
 * Why a scenario with this browser config cannot record in a tab of the session's browser, or
 * null when it can. The viewport is set per tab, so it never stops it; settings fixed when the
 * browser or its context started do, device scale among them.
 */
export function sessionMismatch(info: SessionInfo, cfg: BrowserConfig, deviceScaleFactor?: number): string | null {
  const b = info.browser;
  if (!b) return "the session was started by an older screenplay";
  // Screenshots follow the tab's own scale; only the screencast needs the browser's to match.
  if (deviceScaleFactor !== undefined && b.deviceScaleFactor !== deviceScaleFactor) return `the scenario records at ${deviceScaleFactor}x and the session browser runs at ${b.deviceScaleFactor}x`;
  if (!info.ready) return "the session is still logging in";
  if (info.setupError) return `the session's login failed (${info.setupError})`;
  if (cfg.userDataDir) return "the scenario uses its own browser profile";
  const state = cfg.storageState ? resolve(cfg.storageState) : undefined;
  if (state && state !== b.storageState) return "the scenario loads a storage state the session did not";
  const differs = (what: string, mine: string | undefined, theirs: string | undefined) =>
    (mine ?? "") !== (theirs ?? "") ? `the scenario's ${what} is ${mine ?? "the default"}, the session's is ${theirs ?? "the default"}` : null;
  const exe = resolveExecutablePath(cfg) ?? undefined;
  return (
    differs("locale", cfg.locale, b.locale) ??
    differs("timezone", cfg.timezoneId, b.timezoneId) ??
    differs("colour scheme", cfg.colorScheme, b.colorScheme) ??
    (exe !== b.executablePath ? "the scenario uses a different Chromium" : null) ??
    (JSON.stringify(cfg.args ?? []) !== JSON.stringify(b.args) ? "the scenario passes different Chromium args" : null) ??
    (!cfg.headless && b.headless ? "the scenario asks for a visible browser and the session is headless" : null)
  );
}

export const DEFAULT_SESSION_FILE = ".screenplay/session.json";
export const DEFAULT_SESSION_PORT = 9222;

/** The session's debugging port. SCREENPLAY_SESSION_PORT gives a second agent on the same machine its own browser. */
export const sessionPort = () => Number(process.env.SCREENPLAY_SESSION_PORT || DEFAULT_SESSION_PORT);
/**
 * A session on another port gets its own profile and state folder (session file, journal), so a
 * second agent in the same folder never attaches to the first one's browser. The default port
 * keeps the paths it always had.
 */
export const profileFor = (port: number) => (port === DEFAULT_SESSION_PORT ? "/tmp/screenplay-session" : `/tmp/screenplay-session-${port}`);
const sessionFileFor = (port: number) => (port === DEFAULT_SESSION_PORT ? DEFAULT_SESSION_FILE : `.screenplay/session-${port}/session.json`);

export function sessionFile(path?: string): string {
  return resolve(path ?? process.env.SCREENPLAY_SESSION_FILE ?? sessionFileFor(sessionPort()));
}

const notRunning = (message: string, port?: number) => new SessionError({ reason: new SessionNotRunning({ message, port }) });

/** The session file, checked. Null when there is none. */
export const readSessionInfo = Effect.fnUntraced(function* (path?: string): Effect.fn.Return<SessionInfo | null, SessionError> {
  const file = sessionFile(path);
  if (!existsSync(file)) return null;
  const json = yield* Effect.try({
    try: () => JSON.parse(readFileSync(file, "utf8")) as unknown,
    catch: (cause) =>
      new SessionError({
        reason: new SessionFileInvalid({ message: `${file} is not valid: it is not JSON (${messageOf(cause)}). Delete it to start a new session.`, file }),
      }),
  });
  return yield* decodeSessionInfo(json, file);
});

export function readSession(path?: string): SessionInfo | null {
  return Effect.runSync(
    readSessionInfo(path).pipe(
      // A file that does not parse names no browser to attach to, so it counts as no session, as
      // it always has: `session start` writes over it, and `record` launches its own browser.
      // Failing here would leave every command stuck until someone deleted it by hand.
      Effect.catchReason("SessionError", "SessionFileInvalid", () => Effect.succeed(null)),
    ),
  );
}

export function writeSession(info: SessionInfo, path?: string): string {
  const file = sessionFile(path);
  mkdirSync(dirname(file), { recursive: true });
  // Written whole and then moved into place: the daemon rewrites it after every step, and a
  // command reading it halfway would find a file that does not parse.
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(info, null, 2));
  renameSync(tmp, file);
  return file;
}

export function clearSession(path?: string) {
  const file = sessionFile(path);
  if (existsSync(file)) rmSync(file, { force: true });
}

/** Is a session running and reachable over its debugging port? */
export const isSessionAlive = Effect.fn("SessionStore.isSessionAlive")(function* (info: SessionInfo | null) {
  if (!info) return false;
  return yield* browserCall(async () => {
    const b = await chromium.connectOverCDP(info.cdpUrl, { timeout: 4000 });
    await b.close();
    return true;
  }).pipe(
    // A browser that does not answer on its debugging port is what "not alive" means here.
    Effect.catchTag("BrowserError", () => Effect.succeed(false)),
  );
});

export async function sessionAlive(info: SessionInfo | null): Promise<boolean> {
  return Effect.runPromise(isSessionAlive(info));
}

export interface StartSessionOptions {
  port: number;
  userDataDir: string;
  url?: string;
  setup?: string;
  config?: UserScenarioConfig;
  sessionPath?: string;
  log?: (msg: string) => void;
}

/** Run the daemon in its own process group so it outlives the CLI invocation. */
export function startSessionDaemon(opts: StartSessionOptions): { pid: number } {
  const cfg = resolveConfig(opts.config);
  ensureChromium(cfg.browser);
  // Checked here rather than in the daemon, whose output nobody sees, and made absolute so
  // a relative path always means the folder screenplay was run in.
  const storageState = resolveStorageState(cfg.browser);
  const args = [
    daemonEntry(),
    "--port", String(opts.port),
    "--user-data-dir", opts.userDataDir,
    "--session", sessionFile(opts.sessionPath),
    "--config", JSON.stringify({ ...cfg, browser: { ...cfg.browser, storageState } }),
  ];
  if (opts.url) args.push("--url", opts.url);
  if (opts.setup) args.push("--setup", opts.setup);

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, SCREENPLAY_SESSION_DAEMON: "1" },
  });
  child.unref();
  return { pid: child.pid ?? -1 };
}

/** {@link startSessionDaemon} in Effect: Chromium missing, or a storage state that is not there, fail it. */
export const startDaemon = (opts: StartSessionOptions) =>
  Effect.try({ try: () => startSessionDaemon(opts), catch: (cause) => new BrowserError({ message: messageOf(cause), cause }) });

/** Signal a process. False when it is gone. */
const signal = (pid: number, sig: NodeJS.Signals | 0) => {
  try {
    return process.kill(pid, sig);
  } catch {
    // ESRCH: it has exited. EPERM: the pid now belongs to someone else's process, so ours has
    // exited too. Either way there is nothing left to signal.
    return false;
  }
};

/**
 * Stop a session daemon and wait for it to exit. The daemon closes its browser on the way out,
 * which is when Chromium writes the profile's cookies to disk, so a session started next on the
 * same profile finds them. A daemon still running after 15s is killed.
 */
export const stopDaemon = Effect.fn("SessionStore.stopDaemon")(function* (pid: number) {
  // 0 and -1 would signal a whole process group, or every process.
  if (!(pid > 0)) return;
  signal(pid, "SIGTERM");
  yield* Effect.gen(function* () {
    while (signal(pid, 0)) yield* Effect.sleep(100);
  }).pipe(
    Effect.timeoutOrElse({ duration: 15_000, orElse: () => Effect.sync(() => void signal(pid, "SIGKILL")) }),
  );
});

export async function stopSessionDaemon(pid: number): Promise<void> {
  return Effect.runPromise(stopDaemon(pid));
}

/** Identifies the installed daemon build. A running session with another value predates an update. */
export function daemonBuild(): string {
  try {
    return String(Math.round(statSync(daemonEntry()).mtimeMs));
  } catch {
    // No built daemon, as when running from source before a build. Nothing can match it, so a
    // session is never mistaken for this build.
    return "unknown";
  }
}

/** The daemon entry, from the built output. */
const daemonEntry = () => distFile("runner/session-daemon.js");

/** A scenario file, loaded only when a session needs one: it brings in tsx. */
const loadScenarioFile = (file: string) =>
  Effect.tryPromise({
    try: async () => (await import("../load-scenario.js")).loadScenario(resolve(file)),
    catch: (cause) => (cause instanceof ScenarioLoadError ? cause : new ScenarioLoadError({ file, message: messageOf(cause), cause })),
  });

/** Load a setup callback from a scenario file, so a session can log in the same way. */
export const loadSessionSetup = Effect.fn("SessionStore.loadSessionSetup")(function* (file: string, required = true) {
  const scenario = yield* loadScenarioFile(file);
  const setup = scenario.explore?.setup;
  if (!setup && required) return yield* new ScenarioLoadError({ file, message: `${file} has no explore.setup to run. Add one, or log in with browser.storageState.` });
  return setup;
});

export async function loadSetup(file: string, required = true): Promise<((page: Page) => Promise<void>) | undefined> {
  return Effect.runPromise(loadSessionSetup(file, required));
}

export type { BrowserConfig };

export interface CommandReply {
  ok: boolean;
  lines: string[];
  /** The numbered screenshot that goes with the reply, when there is one. */
  view?: string;
}

const OLDER_BUILD = "This session was started by an older screenplay. Run `screenplay session stop` and start it again.";

/** The deepest message in a chain of causes: the socket's own words, such as `connect ECONNREFUSED`. */
const rootMessage = (error: unknown): string => {
  let message = messageOf(error);
  let at: unknown = error;
  for (let depth = 0; depth < 8 && Predicate.hasProperty(at, "cause") && at.cause !== undefined; depth++) {
    at = at.cause;
    if (Predicate.hasProperty(at, "message") && Predicate.isString(at.message) && at.message) message = at.message;
  }
  return message;
};

/** Why a call got no reply, in the socket's words, or the daemon stopping halfway through it. */
const whyUnanswered = (e: RpcClientError) =>
  e.reason._tag === "HttpError" && e.reason.kind === "StatusCodeError" ? "it stopped while the command ran" : rootMessage(e.reason);

/** A command body as the old HTTP routes took it, checked against its RPC's payload. */
const CaptureBody = Schema.Union([
  Schema.Struct({ action: Schema.Literal("start"), ...CaptureStartRequest.fields }),
  Schema.Struct({ action: Schema.Literals(["written", "stop"]), ...CaptureRequest.fields }),
]);

/** A capture reply in the shape `SessionCapture` reads: `ok`, `lines` and the result's fields. */
const captured = <A extends object>(call: Effect.Effect<A, BrowserError | RpcClientError>) =>
  call.pipe(
    Effect.map((result): CommandReply => ({ ok: true, lines: [], ...result })),
    // The take reads `ok` and words the failure itself.
    Effect.catchTag("BrowserError", (e) => Effect.succeed<CommandReply>({ ok: false, lines: [e.message] })),
  );

/** A command's reply. Running out of time is a reply too: its lines say what happened. */
const answered = (call: Effect.Effect<Reply, SessionError | RpcClientError>) =>
  call.pipe(
    Effect.map((reply): CommandReply => reply),
    Effect.catchTag("SessionError", (e) => Effect.succeed<CommandReply>({ ok: false, lines: e.message.split("\n") })),
  );

const route = (client: SessionRpcClient, path: string, body: unknown): Effect.Effect<CommandReply, Schema.SchemaError | RpcClientError> => {
  const input = body ?? {};
  switch (path) {
    case "/do":
      return Schema.decodeUnknownEffect(DoRequest)(input, { errors: "all" }).pipe(Effect.flatMap((req) => answered(client.Do(req))));
    case "/look":
      return Schema.decodeUnknownEffect(LookRequest)(input, { errors: "all" }).pipe(Effect.flatMap((req) => answered(client.Look(req))));
    case "/journal":
      return Schema.decodeUnknownEffect(JournalRequest)(input, { errors: "all" }).pipe(Effect.flatMap((req) => answered(client.Journal(req))));
    case "/export":
      return Schema.decodeUnknownEffect(ExportRequest)(input, { errors: "all" }).pipe(Effect.flatMap((req) => answered(client.Export(req))));
    case "/capture":
      return Schema.decodeUnknownEffect(CaptureBody)(input, { errors: "all" }).pipe(
        Effect.flatMap((req) =>
          req.action === "start" ? captured(client.CaptureStart(req)) : req.action === "written" ? captured(client.CaptureWritten(req)) : captured(client.CaptureStop(req)),
        ),
      );
    default:
      return Effect.succeed({ ok: false, lines: [`unknown command ${path}`] });
  }
};

/**
 * Send a command to the daemon, by the path it was served on before the RPC group: `/do`,
 * `/look`, `/journal`, `/export` or `/capture`. Fails only when the daemon cannot be reached, or
 * runs an older screenplay; anything a command itself ran into is in the reply.
 */
export const sessionCommand = Effect.fn("SessionStore.sessionCommand")(function* (
  info: SessionInfo,
  path: string,
  body: unknown,
): Effect.fn.Return<CommandReply, SessionError, Scope.Scope> {
  if (!info.controlPort) return yield* new SessionError({ reason: new SessionOlderBuild({ message: OLDER_BUILD, build: info.build }) });
  const client = yield* makeSessionClient(info.controlPort);
  return yield* route(client, path, body).pipe(
    // A caller that sent a malformed body hears about it the way it hears about a failed step.
    Effect.catchTag("SchemaError", (e) => Effect.succeed<CommandReply>({ ok: false, lines: [`✗ The ${path} command is not valid: ${describeIssue(e.issue).text}.`] })),
    Effect.catchTag("RpcClientError", (e) =>
      Effect.fail(
        // A daemon that answers, but not in the protocol, predates it: it answers every path
        // with its own reply shape. Its build says so.
        e.reason._tag === "RpcClientDefect" && info.build !== daemonBuild()
          ? new SessionError({ reason: new SessionOlderBuild({ message: OLDER_BUILD, build: info.build }) })
          : notRunning(`The session on port ${info.port} did not answer (${whyUnanswered(e)}). \`screenplay session status\` shows whether it is still running.`, info.port),
      ),
    ),
  );
}, Effect.scoped);

/** {@link sessionCommand} as a Promise. Rejects with the `SessionError`. */
export async function sendCommand(info: SessionInfo, path: string, body: unknown): Promise<CommandReply> {
  return Effect.runPromise(sessionCommand(info, path, body));
}

/** Is a process still there? A pid that is not ours to signal counts as gone, as in `stopDaemon`. */
const running = (pid: number) => signal(pid, 0);

/** Wait until the daemon has published its session file and finished login setup. */
export const awaitSession = Effect.fn("SessionStore.awaitSession")(function* (pid: number, timeoutMs = 90000, path?: string) {
  return yield* Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep(300);
      const info = yield* readSessionInfo(path);
      if (info && info.pid === pid && info.ready) return info;
      if (running(pid)) continue;
      const failed = yield* readSessionInfo(path);
      if (failed?.pid === pid && failed.startError) {
        clearSession(path);
        return yield* notRunning(`The session browser did not start with the profile ${failed.userDataDir}: ${failed.startError}`, failed.port);
      }
      return yield* notRunning("The session daemon exited during startup. `screenplay setup` checks that Chromium starts on this machine.");
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () =>
        Effect.fail(
          new SessionError({
            reason: new SessionTimeout({ message: `Session did not become ready within ${timeoutMs / 1000}s (login setup still running?).`, timeoutMs }),
          }),
        ),
    }),
  );
});

export async function waitForSession(pid: number, timeoutMs = 90000, path?: string): Promise<SessionInfo> {
  return Effect.runPromise(awaitSession(pid, timeoutMs, path));
}

export interface EnsureSessionOptions {
  scenario?: string;
  url?: string;
  config?: UserScenarioConfig;
  log?: (msg: string) => void;
}

/**
 * The running session, starting one when there is none. Commands that need a live
 * browser call this, so an agent never has to remember `screenplay session start`.
 */
export const ensureSessionInfo = Effect.fn("SessionStore.ensureSessionInfo")(function* (opts: EnsureSessionOptions = {}) {
  const existing = yield* readSessionInfo();
  if (existing && existing.controlPort && (yield* isSessionAlive(existing))) {
    if (existing.build !== daemonBuild())
      opts.log?.("note: this session was started by an older screenplay build, so it runs the old code. `screenplay session stop` picks up the update (the journal starts over).");
    return existing;
  }
  if (existing) {
    yield* stopDaemon(existing.pid);
    clearSession();
  }
  opts.log?.(`Starting a browser session${opts.scenario ? ` (logging in via ${opts.scenario})` : ""}…`);
  let config = opts.config;
  if (opts.scenario) {
    const sc = yield* loadScenarioFile(opts.scenario);
    // Merged key by key: a `headed` override must not drop the scenario's other browser settings.
    config = resolveConfig(sc.config, config);
  }
  const { pid } = yield* startDaemon({
    port: sessionPort(),
    userDataDir: profileFor(sessionPort()),
    url: opts.url,
    setup: opts.scenario ? resolve(opts.scenario) : undefined,
    config,
  });
  const info = yield* awaitSession(pid);
  if (info.setupError) opts.log?.(`Login setup failed: ${info.setupError}`);
  return info;
});

export async function ensureSession(opts: EnsureSessionOptions = {}): Promise<SessionInfo> {
  return Effect.runPromise(ensureSessionInfo(opts));
}
