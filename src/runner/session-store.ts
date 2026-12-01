/**
 * A persistent browser session: `screenplay session start` launches a headless Chromium once,
 * logs in once, and stays alive. Later `screenplay` commands attach to it over CDP, so exploring
 * and inspecting a logged-in app costs nothing per call.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { chromium } from "playwright";
import { resolveExecutablePath, ensureChromium, resolveStorageState } from "../browser.js";
import { resolveConfig } from "../config.js";
import type { BrowserConfig, UserScenarioConfig } from "../types.js";

export interface SessionInfo {
  pid: number;
  port: number;
  cdpUrl: string;
  userDataDir: string;
  startedAt: string;
  /** URL the session is currently on. */
  url?: string;
  note?: string;
  /** Port of the daemon's command server (`screenplay do`, `look`, journal). */
  controlPort?: number;
  /** Scenario file the session took its login setup from. */
  scenario?: string;
  /** False while login setup is still running. */
  ready?: boolean;
  setupError?: string;
  /** Why the browser did not start, left by a daemon that exited during startup. */
  startError?: string;
  /** Build of the daemon that runs this session, to notice a session left over from an older screenplay. */
  build?: string;
  /** What the session's browser was launched with, so `record` can tell whether a tab of it records the same way. */
  browser?: SessionBrowser;
}

export interface SessionBrowser {
  executablePath?: string;
  headless: boolean;
  args: string[];
  /** Forced on the whole browser, so frames come at device pixels; a tab cannot change it. */
  deviceScaleFactor: number;
  locale?: string;
  timezoneId?: string;
  colorScheme?: "light" | "dark";
  /** Absolute path of the storage state file loaded at start. */
  storageState?: string;
}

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
  const state = typeof cfg.storageState === "string" ? resolve(cfg.storageState) : cfg.storageState ? "an object" : undefined;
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

export function readSession(path?: string): SessionInfo | null {
  const file = sessionFile(path);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as SessionInfo;
  } catch {
    return null;
  }
}

export function writeSession(info: SessionInfo, path?: string): string {
  const file = sessionFile(path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(info, null, 2));
  return file;
}

export function clearSession(path?: string) {
  const file = sessionFile(path);
  if (existsSync(file)) rmSync(file, { force: true });
}

/** Is a session running and reachable? Returns the live CDP endpoint when it is. */
export async function sessionAlive(info: SessionInfo | null): Promise<boolean> {
  if (!info) return false;
  try {
    const b = await chromium.connectOverCDP(info.cdpUrl, { timeout: 4000 });
    await b.close();
    return true;
  } catch {
    return false;
  }
}

/** Run the daemon in its own process group so it outlives the CLI invocation. */
export function startSessionDaemon(opts: {
  port: number;
  userDataDir: string;
  url?: string;
  setup?: string;
  config?: UserScenarioConfig;
  sessionPath?: string;
  log?: (msg: string) => void;
}): { pid: number } {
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

/**
 * Stop a session daemon and wait for it to exit. The daemon closes its browser on the way out,
 * which is when Chromium writes the profile's cookies to disk, so a session started next on the
 * same profile finds them. A daemon still running after 15s is killed.
 */
export async function stopSessionDaemon(pid: number): Promise<void> {
  // 0 and -1 would signal a whole process group, or every process.
  if (!(pid > 0)) return;
  const send = (signal: NodeJS.Signals | 0) => {
    try {
      return process.kill(pid, signal);
    } catch {
      return false;
    }
  };
  send("SIGTERM");
  const deadline = Date.now() + 15000;
  while (send(0) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  if (send(0)) send("SIGKILL");
}

/** Identifies the installed daemon build. A running session with another value predates an update. */
export function daemonBuild(): string {
  try {
    return String(Math.round(statSync(daemonEntry()).mtimeMs));
  } catch {
    return "unknown";
  }
}

/** Path to this module's sibling daemon entry, resolved from the built output. */
function daemonEntry(): string {
  const here = new URL(import.meta.url).pathname;
  return join(dirname(here), "session-daemon.js");
}

/** Load a setup callback from a scenario file, so a session can log in the same way. */
export async function loadSetup(file: string, required = true): Promise<((page: import("playwright").Page) => Promise<void>) | undefined> {
  const { loadScenario } = await import("../load-scenario.js");
  const scenario = await loadScenario(resolve(file));
  const setup = scenario.explore?.setup;
  if (!setup && required) throw new Error(`${file} has no explore.setup to run. Add one, or log in with browser.storageState.`);
  return setup;
}

export type { BrowserConfig };

export interface CommandReply {
  ok: boolean;
  lines: string[];
  /** The numbered screenshot that goes with the reply, when there is one. */
  view?: string;
}

/**
 * Send a command to the daemon's control port. Not with fetch, which gives up on a reply that
 * takes over 300s: a `wait-for` may take longer, and the daemon's own budget ends every command.
 */
export async function sendCommand(info: SessionInfo, path: string, body: unknown): Promise<CommandReply> {
  if (!info.controlPort) throw new Error("This session was started by an older screenplay. Run `screenplay session stop` and start it again.");
  const port = info.controlPort;
  const text = await new Promise<string>((done, fail) => {
    const failed = (e: Error) => fail(new Error(`The session on port ${info.port} did not answer (${e.message}). \`screenplay session status\` shows whether it is still running.`));
    const req = request({ host: "127.0.0.1", port, path, method: "POST", agent: false }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (data += c));
      res.on("end", () => done(data));
      res.on("error", failed);
    });
    req.on("error", failed);
    req.end(JSON.stringify(body));
  });
  return JSON.parse(text) as CommandReply;
}

/** Wait until the daemon has published its session file and finished login setup. */
export async function waitForSession(pid: number, timeoutMs = 90000, path?: string): Promise<SessionInfo> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
    const info = readSession(path);
    if (info && info.pid === pid && info.ready) return info;
    try {
      process.kill(pid, 0);
    } catch {
      const failed = readSession(path);
      if (failed?.pid === pid && failed.startError) {
        clearSession(path);
        throw new Error(`The session browser did not start with the profile ${failed.userDataDir}: ${failed.startError}`);
      }
      throw new Error("The session daemon exited during startup. `screenplay setup` checks that Chromium starts on this machine.");
    }
  }
  throw new Error(`Session did not become ready within ${timeoutMs / 1000}s (login setup still running?).`);
}

/**
 * The running session, starting one when there is none. Commands that need a live
 * browser call this, so an agent never has to remember `screenplay session start`.
 */
export async function ensureSession(opts: { scenario?: string; url?: string; config?: UserScenarioConfig; log?: (msg: string) => void } = {}): Promise<SessionInfo> {
  const existing = readSession();
  if (existing && existing.controlPort && (await sessionAlive(existing))) {
    if (existing.build !== daemonBuild())
      opts.log?.("note: this session was started by an older screenplay build, so it runs the old code. `screenplay session stop` picks up the update (the journal starts over).");
    return existing;
  }
  if (existing) {
    await stopSessionDaemon(existing.pid);
    clearSession();
  }
  opts.log?.(`Starting a browser session${opts.scenario ? ` (logging in via ${opts.scenario})` : ""}…`);
  let config = opts.config;
  if (opts.scenario) {
    const { loadScenario } = await import("../load-scenario.js");
    const sc = await loadScenario(resolve(opts.scenario));
    // Merged key by key: a `headed` override must not drop the scenario's other browser settings.
    config = resolveConfig(sc.config, config);
  }
  const { pid } = startSessionDaemon({
    port: sessionPort(),
    userDataDir: profileFor(sessionPort()),
    url: opts.url,
    setup: opts.scenario ? resolve(opts.scenario) : undefined,
    config,
  });
  const info = await waitForSession(pid);
  if (info.setupError) opts.log?.(`Login setup failed: ${info.setupError}`);
  return info;
}
