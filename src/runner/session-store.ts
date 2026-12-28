/**
 * A persistent browser session: `screenplay session start` launches a headless Chromium once,
 * logs in once, and stays alive. Later `screenplay` commands attach to it over CDP, so exploring
 * and inspecting a logged-in app costs nothing per call.
 */
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
  statSync,
  renameSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { dirname, resolve } from "node:path";
import { spawn } from "node:child_process";
import { Effect, Predicate, Schema } from "effect";
import type { Scope } from "effect";
import { chromium } from "playwright";
import { resolveExecutablePath, installChromium, resolveStorageState } from "../browser.js";
import { resolveConfig } from "../config.js";
import {
  BrowserError,
  ConfigError,
  SessionError,
  SessionFileInvalid,
  SessionNotRunning,
  SessionOlderBuild,
  SessionTimeout,
} from "../errors.js";
import { distFile } from "../paths.js";
import { makeSessionClient, type Reply, type SessionRpcClient } from "../protocol.js";
import type { RpcClientError } from "effect/rpc/RpcClientError";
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
export function sessionMismatch(
  info: SessionInfo,
  cfg: BrowserConfig,
  deviceScaleFactor?: number,
): string | null {
  if (info.app) return `the session runs ${info.app.name}, not a browser`;
  const b = info.browser;
  if (!b) return "the session was started by an older screenplay";
  // Screenshots follow the tab's own scale; only the screencast needs the browser's to match.
  if (deviceScaleFactor !== undefined && b.deviceScaleFactor !== deviceScaleFactor)
    return `the scenario records at ${deviceScaleFactor}x and the session browser runs at ${b.deviceScaleFactor}x`;
  if (!info.ready) return "the session is still logging in";
  if (info.setupError) return `the session's login failed (${info.setupError})`;
  if (cfg.userDataDir) return "the scenario uses its own browser profile";
  // The session file records a file's path only, so a state given as an object never matches.
  const state =
    typeof cfg.storageState === "string"
      ? resolve(cfg.storageState)
      : cfg.storageState
        ? "an object"
        : undefined;
  if (state && state !== b.storageState)
    return "the scenario loads a storage state the session did not";
  const differs = (what: string, mine: string | undefined, theirs: string | undefined) =>
    (mine ?? "") !== (theirs ?? "")
      ? `the scenario's ${what} is ${mine ?? "the default"}, the session's is ${theirs ?? "the default"}`
      : null;
  const exe = resolveExecutablePath(cfg) ?? undefined;
  return (
    differs("locale", cfg.locale, b.locale) ??
    differs("timezone", cfg.timezoneId, b.timezoneId) ??
    differs("colour scheme", cfg.colorScheme, b.colorScheme) ??
    (exe !== b.executablePath ? "the scenario uses a different Chromium" : null) ??
    (JSON.stringify(cfg.args ?? []) !== JSON.stringify(b.args)
      ? "the scenario passes different Chromium args"
      : null) ??
    (!cfg.headless && b.headless
      ? "the scenario asks for a visible browser and the session is headless"
      : null)
  );
}

export const DEFAULT_SESSION_FILE = ".screenplay/session.json";
export const DEFAULT_SESSION_PORT = 9222;

/** Use the same workspace boundary as the relative .screenplay directory. Stay below
 * the usual ephemeral range so a new daemon rarely competes with an outgoing connection. */
export function sessionPort(
  workspace = process.cwd(),
  override = process.env.SCREENPLAY_SESSION_PORT,
) {
  const port = override && /^\d+$/.test(override) ? Number(override) : 0;
  if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
  const hash = createHash("sha256").update(resolve(workspace)).digest();
  return 10000 + (hash.readUInt32BE() % 20000);
}

/**
 * A session on another port gets its own profile and state folder (session file, journal), so a
 * second agent in the same folder never attaches to the first one's browser. An explicit
 * 9222 keeps the original paths.
 */
export const profileFor = (port: number) =>
  port === DEFAULT_SESSION_PORT ? "/tmp/screenplay-session" : `/tmp/screenplay-session-${port}`;
const sessionFileFor = (port: number) =>
  port === DEFAULT_SESSION_PORT ? DEFAULT_SESSION_FILE : `.screenplay/session-${port}/session.json`;

export function sessionFile(path?: string): string {
  return resolve(path ?? process.env.SCREENPLAY_SESSION_FILE ?? sessionFileFor(sessionPort()));
}

// The daemon republishes session.json after each step. Keep script data separate so
// neither process can overwrite the other's updates, even as an MCP client reconnects.
const stateFile = (path?: string) => `${sessionFile(path)}.state.json`;
const decodeState = Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject));

export function readScriptState(path?: string) {
  const file = stateFile(path);
  if (!existsSync(file)) return {};
  try {
    return decodeState(readFileSync(file, "utf8"));
  } catch (cause) {
    throw new SessionError({
      reason: new SessionFileInvalid({
        file,
        message: `Cannot load script state from ${file}: ${messageOf(cause)}. Use screenplay_stop to reset it.`,
      }),
    });
  }
}

export function writeScriptState(state: unknown, path?: string) {
  const file = stateFile(path);
  const json = JSON.stringify(state);
  decodeState(json);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, json, { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function clearScriptState(path?: string) {
  rmSync(stateFile(path), { force: true });
}

const notRunning = (message: string, port?: number) =>
  new SessionError({ reason: new SessionNotRunning({ message, port }) });

/** The session file, checked. Null when there is none. */
export const readSessionInfo = Effect.fnUntraced(function* (
  path?: string,
): Effect.fn.Return<SessionInfo | null, SessionError> {
  const file = sessionFile(path);
  if (!existsSync(file)) return null;
  const json = yield* Effect.try({
    try: () => JSON.parse(readFileSync(file, "utf8")) as unknown,
    catch: (cause) =>
      new SessionError({
        reason: new SessionFileInvalid({
          message: `${file} is not valid: it is not JSON (${messageOf(cause)}). Delete it to start a new session.`,
          file,
        }),
      }),
  });
  return yield* decodeSessionInfo(json, file);
});

/**
 * The session file, or null when there is none. A file that does not parse names no browser to
 * attach to, so it counts as no session, as it always has: `session start` writes over it, and
 * `record` launches its own browser. Failing here would leave every command stuck until someone
 * deleted it by hand.
 */
export const currentSession = (path?: string): Effect.Effect<SessionInfo | null> =>
  readSessionInfo(path).pipe(
    Effect.catchReason("SessionError", "SessionFileInvalid", () => Effect.succeed(null)),
    // Reading the file fails for no other reason.
    Effect.orDie,
  );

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

/**
 * Fast loopback HTTP `/health` check against the daemon's control port (<1-2ms).
 * Uses `agent: false` so no keep-alive socket keeps a short-lived CLI process open.
 */
const pingHealth = (controlPort: number, timeoutMs = 800): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(ok));
    };
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: controlPort,
        path: "/health",
        method: "GET",
        agent: false,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          finish(false);
          return;
        }
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          if (data.length < 4096) data += chunk;
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(data) as { ok?: unknown };
            finish(parsed?.ok === true);
          } catch {
            finish(false);
          }
        });
        res.on("error", () => finish(false));
      },
    );
    req.setTimeout(timeoutMs, () => {
      finish(false);
      req.destroy();
    });
    req.on("error", () => finish(false));
    req.end();
    return Effect.sync(() => {
      req.destroy();
    });
  });

/** Is a session running and reachable? Uses `/health` on `controlPort` (<2ms), falling back to CDP only for legacy session files without a control port. */
export const isSessionAlive = Effect.fn("SessionStore.isSessionAlive")(function* (
  info: SessionInfo | null,
) {
  if (!info) return false;
  if (info.controlPort) return yield* pingHealth(info.controlPort);
  if (!info.cdpUrl) return false;
  return yield* browserCall(async () => {
    const b = await chromium.connectOverCDP(info.cdpUrl, { timeout: 4000 });
    await b.close();
    return true;
  }).pipe(
    // A browser that does not answer on its debugging port is what "not alive" means here.
    Effect.catchTag("BrowserError", () => Effect.succeed(false)),
  );
});

export interface StartSessionOptions {
  port: number;
  userDataDir: string;
  url?: string;
  setup?: string;
  config?: UserScenarioConfig;
  sessionPath?: string;
  log?: (msg: string) => void;
}

/**
 * Run the daemon in its own process group so it outlives the CLI invocation. Chromium missing, or
 * a storage state that is not there, fail it here rather than in the daemon, whose output nobody
 * sees.
 */
export const startDaemon = Effect.fn("SessionStore.startDaemon")(function* (
  opts: StartSessionOptions,
): Effect.fn.Return<{ pid: number }, BrowserError | ConfigError> {
  const cfg = resolveConfig(opts.config);
  // An app runs its own Chromium, so none is downloaded. It is checked here, where its errors are
  // seen: a path that is not Electron, or an app that turned off the fuse the hook needs.
  if (cfg.app) {
    const { appSetting, checkApp } = yield* Effect.promise(() => import("../electron/launch.js"));
    yield* checkApp(yield* appSetting(cfg));
  } else yield* installChromium(cfg.browser);
  // Made absolute so a relative path always means the folder screenplay was run in.
  const storageState = yield* resolveStorageState(cfg.browser);
  const args = [
    daemonEntry(),
    "--port",
    String(opts.port),
    "--user-data-dir",
    opts.userDataDir,
    "--session",
    sessionFile(opts.sessionPath),
    "--config",
    JSON.stringify({ ...cfg, browser: { ...cfg.browser, storageState } }),
  ];
  if (opts.url) args.push("--url", opts.url);
  if (opts.setup) args.push("--setup", opts.setup);

  const child = yield* Effect.try({
    try: () =>
      spawn(process.execPath, args, {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
        env: { ...process.env, SCREENPLAY_SESSION_DAEMON: "1" },
      }),
    catch: (cause) => new BrowserError({ message: messageOf(cause), cause }),
  });
  child.unref();
  return { pid: child.pid ?? -1 };
});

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
export const stopDaemon = Effect.fn("SessionStore.stopDaemon")(function* (
  pid: number,
  controlPort?: number,
) {
  // 0 and -1 would signal a whole process group, or every process, and 1 is launchd or init.
  if (!Number.isInteger(pid) || pid <= 1) return;
  const requested =
    process.platform === "win32" && controlPort
      ? yield* Effect.scoped(
          Effect.flatMap(makeSessionClient(controlPort), (client) => client.Shutdown()),
        ).pipe(
          Effect.as(true),
          Effect.timeoutOrElse({ duration: 2000, orElse: () => Effect.succeed(false) }),
          Effect.orElseSucceed(() => false),
        )
      : false;
  if (!requested) signal(pid, "SIGTERM");
  yield* Effect.gen(function* () {
    while (signal(pid, 0)) yield* Effect.sleep(100);
  }).pipe(
    Effect.timeoutOrElse({
      duration: 15_000,
      orElse: () => Effect.sync(() => void signal(pid, "SIGKILL")),
    }),
  );
});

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
  Effect.flatMap(
    Effect.promise(() => import("../load-scenario.js")),
    ({ importScenario }) => importScenario(resolve(file)),
  );

/**
 * A scenario file's login, its `explore.setup`, so a session can log in the same way. A scenario
 * with none, such as one that only sets the browser up, has no login to run.
 */
export const loadSessionSetup = Effect.fn("SessionStore.loadSessionSetup")(function* (
  file: string,
) {
  const scenario = yield* loadScenarioFile(file);
  return scenario.explore?.setup;
});

export type { BrowserConfig };

export interface CommandReply {
  ok: boolean;
  lines: string[];
  /** The numbered screenshot that goes with the reply, when there is one. */
  view?: string;
}

const OLDER_BUILD =
  "This session was started by an older screenplay. Run `screenplay session stop` and start it again.";

const olderBuild = (info: SessionInfo) =>
  new SessionError({ reason: new SessionOlderBuild({ message: OLDER_BUILD, build: info.build }) });

/** The deepest message in a chain of causes: the socket's own words, such as `connect ECONNREFUSED`. */
const rootMessage = (error: unknown): string => {
  let message = messageOf(error);
  let at: unknown = error;
  for (
    let depth = 0;
    depth < 8 && Predicate.hasProperty(at, "cause") && at.cause !== undefined;
    depth++
  ) {
    at = at.cause;
    if (Predicate.hasProperty(at, "message") && Predicate.isString(at.message) && at.message)
      message = at.message;
  }
  return message;
};

/** Why a call got no reply, in the socket's words, or the daemon stopping halfway through it. */
const whyUnanswered = (e: RpcClientError) =>
  e.reason._tag === "HttpError" && e.reason.kind === "StatusCodeError"
    ? "it stopped while the command ran"
    : rootMessage(e.reason);

/** A client for the session's daemon, in the caller's scope. A session file with no control port predates the protocol. */
export const sessionClient = Effect.fnUntraced(function* (
  info: SessionInfo,
): Effect.fn.Return<SessionRpcClient, SessionError, Scope.Scope> {
  if (!info.controlPort) return yield* olderBuild(info);
  return yield* makeSessionClient(info.controlPort);
});

/**
 * A call to the session's daemon, with a call that got no answer as the `SessionError` it means:
 * the daemon is not running, or it runs an older screenplay.
 *
 * This and `answered` take any call, so their error types are generic, which `catchTag` cannot
 * narrow by tag. The casts say what the catch removes.
 */
export const reaching =
  (info: SessionInfo) =>
  <A, E, R>(
    call: Effect.Effect<A, E | RpcClientError, R>,
  ): Effect.Effect<A, Exclude<E, RpcClientError> | SessionError, R> =>
    Effect.catchIf(
      call,
      (e): e is RpcClientError => Predicate.isTagged(e, "RpcClientError"),
      (e) =>
        Effect.fail(
          // A daemon that answers, but not in the protocol, predates it: it answers every path
          // with its own reply shape. Its build says so.
          e.reason._tag === "RpcClientDefect" && info.build !== daemonBuild()
            ? olderBuild(info)
            : notRunning(
                `The session on port ${info.port} did not answer (${whyUnanswered(e)}). \`screenplay session status\` shows whether it is still running.`,
                info.port,
              ),
        ),
    ) as Effect.Effect<A, Exclude<E, RpcClientError> | SessionError, R>;

/** A command's reply. Running out of time is a reply too: its lines say what happened. */
export const answered = <E, R>(
  call: Effect.Effect<Reply, SessionError | E, R>,
): Effect.Effect<CommandReply, Exclude<E, SessionError>, R> =>
  Effect.catchIf(
    call,
    (e): e is SessionError => Predicate.isTagged(e, "SessionError"),
    (e) => Effect.succeed<CommandReply>({ ok: false, lines: e.message.split("\n") }),
  ) as Effect.Effect<CommandReply, Exclude<E, SessionError>, R>;

/**
 * One command to the session's daemon, such as `(client) => client.Do(req)`. Fails only when the
 * daemon cannot be reached, or runs an older screenplay; anything the command itself ran into,
 * running out of time included, is in the reply.
 */
export const sessionCommand = Effect.fn("SessionStore.sessionCommand")(function* (
  info: SessionInfo,
  command: (client: SessionRpcClient) => Effect.Effect<Reply, SessionError | RpcClientError>,
): Effect.fn.Return<CommandReply, SessionError, Scope.Scope> {
  const client = yield* sessionClient(info);
  return yield* reaching(info)(answered(command(client)));
}, Effect.scoped);

/** Is a process still there? A pid that is not ours to signal counts as gone, as in `stopDaemon`. */
const running = (pid: number) => signal(pid, 0);

/** Wait until the daemon has published its session file and finished login setup. */
export const awaitSession = Effect.fn("SessionStore.awaitSession")(function* (
  pid: number,
  timeoutMs = 90000,
  path?: string,
) {
  return yield* Effect.gen(function* () {
    let pollMs = 75;
    while (true) {
      yield* Effect.sleep(pollMs);
      pollMs = Math.min(150, pollMs + 25);
      const info = yield* readSessionInfo(path);
      if (info && info.pid === pid && info.ready) return info;
      if (running(pid)) continue;
      const failed = yield* readSessionInfo(path);
      if (failed?.pid === pid && failed.startError) {
        clearSession(path);
        return yield* notRunning(
          failed.note === "app"
            ? `The session's app did not start: ${failed.startError}`
            : `The session browser did not start with the profile ${failed.userDataDir}: ${failed.startError}`,
          failed.port,
        );
      }
      return yield* notRunning(
        "The session daemon exited during startup. `screenplay setup` checks that Chromium starts on this machine.",
      );
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () =>
        Effect.fail(
          new SessionError({
            reason: new SessionTimeout({
              message: `Session did not become ready within ${timeoutMs / 1000}s (login setup still running?).`,
              timeoutMs,
            }),
          }),
        ),
    }),
  );
});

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
export const ensureSessionInfo = Effect.fn("SessionStore.ensureSessionInfo")(function* (
  opts: EnsureSessionOptions = {},
) {
  // A file that does not parse is no session, so a fresh one starts and writes over it.
  const existing = yield* currentSession();
  if (existing && existing.controlPort && (yield* isSessionAlive(existing))) {
    if (existing.build !== daemonBuild())
      opts.log?.(
        "note: this session was started by an older screenplay build, so it runs the old code. `screenplay session stop` picks up the update (the journal starts over).",
      );
    return existing;
  }
  if (existing) {
    yield* stopDaemon(existing.pid, existing.controlPort);
    clearSession();
  }
  // A scenario may only set the browser up, so this does not promise a login.
  opts.log?.(`Starting a browser session${opts.scenario ? ` with ${opts.scenario}` : ""}…`);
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
