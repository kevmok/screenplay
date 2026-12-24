/**
 * Launch an Electron app with its windows kept off screen, and attach Playwright to its window.
 *
 * The app's own binary starts with `--inspect-brk`, which pauses its main process before any of the
 * app's code runs. screenplay evaluates the hook there (hook.ts), resumes it, attaches over CDP,
 * and from then on drives and records the window as it does a browser tab. The app never becomes
 * frontmost, and its windows are never on screen.
 *
 * The process is started with `node:child_process`, not `effect/process`: it runs in a process
 * group of its own, so its helpers are killed with it, and a synchronous exit handler has to be able
 * to kill it however screenplay exits.
 */
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { Deferred, Effect, Schema, Scope } from "effect";
import { NAME_HELPER_SCRIPT, tryBrowser } from "../browser.js";
import { browserSettingsIgnoredByApp, resolveApp, type ResolvedApp } from "../config.js";
import { BrowserError, ConfigError, messageOf } from "../errors.js";
import { MenuItemInfo } from "../schema/manifest.js";
import type { ScenarioConfig, ViewportConfig } from "../types.js";
import { findApp, type AppBinary } from "./binary.js";
import { readFuses, type FuseReport } from "./fuses.js";
import { CRITICAL_GUARDS, hookSource } from "./hook.js";
import { connectInspector, thrownBy, type Inspector } from "./inspector.js";

// ---------------------------------------------------------------------------
// What the hook reports
// ---------------------------------------------------------------------------

/** A native menu item as the hook describes it: an event's item, with its role. */
export interface NativeMenuItem extends Omit<MenuItemInfo, "submenu"> {
  role?: string;
  submenu?: NativeMenuItem[];
}
const NativeMenuItem: Schema.Codec<NativeMenuItem> = Schema.Struct({
  label: Schema.String,
  type: Schema.Literals(["normal", "separator", "checkbox", "radio", "submenu"]),
  enabled: Schema.Boolean,
  checked: Schema.optional(Schema.Boolean),
  accelerator: Schema.optional(Schema.String),
  role: Schema.optional(Schema.String),
  submenu: Schema.optional(Schema.mutable(Schema.Array(Schema.suspend(() => NativeMenuItem)))),
});

const Popup = Schema.Struct({
  id: Schema.Finite,
  /** The change it was last seen at: its open, or its close. */
  seq: Schema.Finite,
  x: Schema.NullOr(Schema.Finite),
  y: Schema.NullOr(Schema.Finite),
  window: Schema.NullOr(Schema.Finite),
  open: Schema.Boolean,
  /** When it opened and closed, by the app's wall clock, in epoch ms. */
  openedAt: Schema.Finite,
  closedAt: Schema.NullOr(Schema.Finite),
  items: Schema.mutable(Schema.Array(NativeMenuItem)),
});
export type Popup = typeof Popup.Type;

const Guarded = Schema.Struct({
  what: Schema.String,
  detail: Schema.optional(Schema.NullOr(Schema.String)),
  t: Schema.Finite,
});

const Report = Schema.Struct({
  windows: Schema.Array(
    Schema.Struct({
      id: Schema.Finite,
      visible: Schema.Boolean,
      focused: Schema.Boolean,
      opacity: Schema.Finite,
      trapped: Schema.Boolean,
      paints: Schema.Boolean,
      adopted: Schema.Boolean,
      title: Schema.String,
    }),
  ),
  violations: Schema.Array(
    Schema.Struct({ window: Schema.Finite, what: Schema.String, t: Schema.Finite }),
  ),
  guarded: Schema.Array(Guarded),
  errors: Schema.Array(Schema.String),
  gate: Schema.Struct({ open: Schema.Boolean, timedOut: Schema.Boolean, gated: Schema.Finite }),
});
export type AppReport = typeof Report.Type;

const WindowSize = Schema.NullOr(
  Schema.Struct({
    id: Schema.Finite,
    content: Schema.Array(Schema.Finite),
    minimum: Schema.Array(Schema.Finite),
  }),
);

const HookResult = Schema.Struct({
  ok: Schema.Boolean,
  electron: Schema.optional(Schema.String),
  missed: Schema.Array(Schema.String),
  errors: Schema.Array(Schema.String),
});

const ClickResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true) }),
  Schema.Struct({ error: Schema.String }),
]);
export type ClickResult = typeof ClickResult.Type;

/** A value from the main process, checked before it is trusted. */
const decoded =
  <A>(schema: Schema.Codec<A, unknown>, what: string) =>
  (value: unknown): Effect.Effect<A, BrowserError> =>
    Schema.decodeUnknownEffect(schema)(value).pipe(
      Effect.mapError(
        (e) =>
          new BrowserError({
            message: `The app's main process sent ${what} screenplay can't read: ${e.message}`,
          }),
      ),
    );

// ---------------------------------------------------------------------------
// The app, as the runner and the session use it
// ---------------------------------------------------------------------------

/** A running app with the hook in it. */
export interface ElectronApp {
  readonly binary: AppBinary;
  readonly fuses: FuseReport;
  readonly pid: number;
  readonly profile: string;
  /** The DevTools port Playwright is attached through. */
  readonly port: number;
  /** The window the take records. */
  readonly windowId: number;
  /** How long the launch took, from spawn to a window ready to record, in ms. */
  readonly launchMs: number;
  /** The windows, what the hook stopped, and anything that showed. */
  readonly report: Effect.Effect<AppReport, BrowserError>;
  /** Context menus that opened or closed since change `after` (a popup's `seq`). */
  readonly popupsAfter: (after: number) => Effect.Effect<ReadonlyArray<Popup>, BrowserError>;
  /** The app's menu bar, or null when it has none. */
  readonly appMenu: Effect.Effect<ReadonlyArray<NativeMenuItem> | null, BrowserError>;
  /** Click an item by its path through a popup's menu, or the app menu's when `popup` is null. */
  readonly click: (req: {
    popup: number | null;
    path: ReadonlyArray<number>;
  }) => Effect.Effect<ClickResult, BrowserError>;
  /** Close a popup as a click elsewhere would: it emits its close and runs its callback. */
  readonly closePopup: (id: number) => Effect.Effect<void, BrowserError>;
}

/** An app launched for a run: the browser connection, its context, the window's page, and the app. */
export interface OpenApp {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  app: ElectronApp;
}

/** The binding a page tells the take through that it tried to open a system window. */
const PAGE_BINDING = "__screenplayRefused";

/**
 * Before every page's own scripts: what a page opens from its renderer without the main process
 * (the file pickers, printing, the eye dropper) is refused as if the person had cancelled, and
 * told to the take. A file input's chooser is stopped through DevTools instead, below.
 */
export const PAGE_GUARDS = `(() => {
  const told = (what) => { try { window.${PAGE_BINDING}(what); } catch {} };
  const marked = (f) => { f.__screenplay = true; return f; };
  const abort = (what) => marked(function () {
    told(what);
    return Promise.reject(new DOMException("The user aborted a request.", "AbortError"));
  });
  for (const name of ["showOpenFilePicker", "showSaveFilePicker", "showDirectoryPicker"])
    if (typeof window[name] === "function") window[name] = abort(name);
  if (typeof window.print === "function") window.print = marked(function () { told("print"); });
  if (typeof window.EyeDropper === "function") window.EyeDropper.prototype.open = abort("EyeDropper");
})();`;

/** Roles whose click would show something, change other apps, or end the take: a pick refuses them. */
export const UNSAFE_ROLES: Record<string, string> = {
  about: "opens the About panel, a window of its own",
  hide: "hides the app",
  hideothers: "hides every other app, the ones you're using included",
  unhide: "shows every hidden app",
  front: "brings the app's windows to the front",
  minimize: "minimizes the window, which macOS animates on screen",
  zoom: "zooms the window to fill the screen",
  togglefullscreen: "puts the window into full screen",
  toggledevtools: "opens DevTools, a window of its own",
  services: "opens the Services menu, which runs other apps",
  startspeaking: "speaks aloud",
  stopspeaking: "stops speaking aloud",
  quit: "quits the app, which ends the take",
  close: "closes the window the take records",
  window: "is the Window menu",
};

// ---------------------------------------------------------------------------
// The process
// ---------------------------------------------------------------------------

/** The app's environment: screenplay's, without what would turn Electron into Node or tie it to another app. */
const appEnv = (extra: Record<string, string>): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env))
    if (!/^(ELECTRON_|VSCODE_)/.test(k) && k !== "NODE_OPTIONS") env[k] = v;
  return { ...env, ...extra };
};

/** A process as the OS lists it: its start time tells it from a later one given the same pid. */
export interface ProcessEntry {
  pid: number;
  ppid: number;
  started: string;
}

/** `ps -A -o pid=,ppid=,lstart=` output: a start time such as "Wed Dec  2 23:49:10 2026". */
export const parsePs = (text: string): ProcessEntry[] =>
  text.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), started: m[3].replace(/\s+/g, " ") }] : [];
  });

/** The Win32_Process listing below: "pid ppid creation" per line, the creation as a FILETIME. */
export const parseWin32Processes = (text: string): ProcessEntry[] =>
  text.split(/\r?\n/).flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), started: m[3] }] : [];
  });

/**
 * Every process, with its parent and start time: `ps` on macOS, and on Windows Win32_Process
 * through PowerShell, which needs no admin (wmic is gone from Windows 11 24H2). Empty when the
 * listing fails, so nothing is killed on a guess.
 */
const processListing = (platform: NodeJS.Platform) =>
  platform === "win32"
    ? {
        file: "powershell.exe",
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToFileTimeUtc() } }",
        ],
        timeout: 15000,
        parse: parseWin32Processes,
      }
    : { file: "ps", args: ["-A", "-o", "pid=,ppid=,lstart="], timeout: 3000, parse: parsePs };

// The synchronous form is also used by the process exit handler, where nothing async can run.
export const listProcesses = (platform: NodeJS.Platform = process.platform): ProcessEntry[] => {
  const { file, args, timeout, parse } = processListing(platform);
  const ps = spawnSync(file, args, {
    encoding: "utf8",
    timeout,
    windowsHide: true,
    env: { ...process.env, LC_ALL: "C" },
  });
  return ps.status === 0 ? parse(ps.stdout) : [];
};

const listProcessesAsync = Effect.callback<ProcessEntry[]>((resume) => {
  const { file, args, timeout, parse } = processListing(process.platform);
  const ps = execFile(
    file,
    args,
    { encoding: "utf8", timeout, windowsHide: true, env: { ...process.env, LC_ALL: "C" } },
    (error, stdout) => resume(Effect.succeed(error ? [] : parse(stdout))),
  );
  return Effect.sync(() => {
    if (ps.exitCode === null) ps.kill();
  });
});

/**
 * `pid` and every process under it, found by parent. Taken while `pid` runs: once a parent has
 * gone, its children no longer say whose they were.
 */
export const treeOf = (pid: number, processes: ReadonlyArray<ProcessEntry>): ProcessEntry[] => {
  const children = new Map<number, ProcessEntry[]>();
  for (const p of processes)
    if (p.pid !== p.ppid) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p]);
  const out = processes.filter((p) => p.pid === pid);
  const seen = new Set([pid]);
  const queue = [pid];
  while (queue.length)
    for (const c of children.get(queue.shift()!) ?? [])
      if (!seen.has(c.pid)) {
        seen.add(c.pid);
        out.push(c);
        queue.push(c.pid);
      }
  return out;
};

/** The process ids under `pid`, deepest last. */
const descendants = (pid: number): number[] =>
  treeOf(pid, listProcesses())
    .filter((p) => p.pid !== pid)
    .map((p) => p.pid);

/**
 * Whether `pid` can only name one process: a whole number above 1. `process.kill` reads 0 as the
 * caller's process group, -1 as every process the user owns, any other negative number as a group,
 * and 1 as launchd or init, so screenplay never signals anything else.
 */
export const signalable = (pid: unknown): pid is number =>
  typeof pid === "number" && Number.isInteger(pid) && pid > 1;

/** How a process is signalled: `process.kill`, unless a test watches the calls. */
export type Kill = (pid: number, sig: NodeJS.Signals | 0) => boolean;
const nodeKill: Kill = (pid, sig) => process.kill(pid, sig);

/** Signal a process we started. False when it has gone, or `pid` is not one process. */
const signal = (pid: number, sig: NodeJS.Signals | 0, kill: Kill = nodeKill) => {
  if (!signalable(pid)) return false;
  try {
    return kill(pid, sig);
  } catch {
    // ESRCH: it has exited. There is nothing left to signal.
    return false;
  }
};

/** Signal the process group a process we started leads. */
const signalGroup = (pid: number, sig: NodeJS.Signals, kill: Kill = nodeKill) => {
  if (!signalable(pid)) return false;
  try {
    return kill(-pid, sig);
  } catch {
    // ESRCH: the group is empty.
    return false;
  }
};

/** `taskkill /T /F`: a process and every one under it, which Windows finds from its parent. */
const taskkillTree = (pid: number) => {
  if (signalable(pid))
    spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true, timeout: 5000 });
};

/**
 * Kill the app and every process it started, while it runs: once it has exited, `taskkill /T`
 * can't walk a tree whose root is gone, and its pid may be someone else's (see `killSurvivors`).
 * On Windows, `taskkill /T` takes the tree; elsewhere
 * the app's process group, then each process found under it, in case one left the group. A pid
 * that is not one process's is refused, since signalling it would reach other processes.
 */
export function killTree(pid: number, kill: Kill = nodeKill) {
  if (!signalable(pid)) return;
  if (process.platform === "win32") return taskkillTree(pid);
  const under = descendants(pid);
  signalGroup(pid, "SIGKILL", kill);
  signal(pid, "SIGKILL", kill);
  for (const p of under) signal(p, "SIGKILL", kill);
}

/**
 * Kill what is left of a tree listed before the app was asked to quit: each process still running
 * with the same pid and the same start time, so a pid the OS has given to another program since is
 * never touched. On Windows each goes with its own tree (`taskkill /T`), which a survivor still
 * heads. Returns the pids killed.
 */
export function killSurvivors(
  tree: ReadonlyArray<ProcessEntry>,
  now: ReadonlyArray<ProcessEntry>,
  how: { platform?: NodeJS.Platform; kill?: Kill; taskkill?: (pid: number) => void } = {},
): number[] {
  const { platform = process.platform, kill = nodeKill, taskkill = taskkillTree } = how;
  const running = new Map(now.map((p) => [p.pid, p.started]));
  const left = tree.filter((p) => signalable(p.pid) && running.get(p.pid) === p.started);
  for (const p of left) {
    if (platform === "win32") taskkill(p.pid);
    else signal(p.pid, "SIGKILL", kill);
  }
  return left.map((p) => p.pid);
}

const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

/** Why a binary did not start, from the error `spawn` reports for it. */
const spawnFailure = (name: string, exe: string, e: NodeJS.ErrnoException) =>
  e.code === "ENOENT"
    ? `${name} could not be started: there is no program at ${exe}.`
    : e.code === "EACCES"
      ? `${name} could not be started: ${exe} is not executable.`
      : `${name} could not be started (${exe}): ${e.message}.`;

/**
 * Start the app's process, and wait until it runs. A binary that is missing or can't run still
 * gives a process object, with no pid, and says why only afterwards in an `error` event: nothing
 * is signalled, watched or cleaned up by pid until the `spawn` event says there is a process.
 */
export const startProcess = (
  exe: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  name: string,
  onOutput: (d: Buffer) => void,
): Effect.Effect<ChildProcess & { readonly pid: number }, BrowserError> =>
  Effect.callback<ChildProcess & { readonly pid: number }, BrowserError>((resume) => {
    let c: ChildProcess;
    try {
      c = spawn(exe, args, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        // Its own process group, so its helpers go with it, and Ctrl-C in a terminal reaches
        // screenplay, which quits it, rather than the app.
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (cause) {
      return resume(
        Effect.fail(
          new BrowserError({ message: `Could not start ${name}: ${messageOf(cause)}`, cause }),
        ),
      );
    }
    c.stdout?.on("data", onOutput);
    c.stderr?.on("data", onOutput);
    // An error after the start (a pipe that broke as the app was killed) is not screenplay's crash.
    c.on("error", () => {});
    const failed = (e: NodeJS.ErrnoException) => {
      c.off("spawn", running);
      resume(
        Effect.fail(
          new BrowserError({
            message: `${spawnFailure(name, exe, e)} Nothing was launched.`,
            cause: e,
          }),
        ),
      );
    };
    const running = () => {
      c.off("error", failed);
      const pid = c.pid;
      // A started process always has a pid; without one it could be neither watched nor stopped.
      resume(
        signalable(pid)
          ? Effect.succeed(c as ChildProcess & { readonly pid: number })
          : Effect.fail(
              new BrowserError({
                message: `${name} started without a process id (${String(pid)}).`,
              }),
            ),
      );
    };
    c.once("error", failed);
    c.once("spawn", running);
  });

/** `{profile}` in an argument is the take's profile folder. */
const withProfile = (arg: string, profile: string) => arg.split("{profile}").join(profile);

/** What the app printed, kept short: its last lines say why it stopped. */
const tail = (text: string) => text.trim().split(/\r?\n/).slice(-12).join("\n");

/** Why the hook ended the app before Electron could show a window, when it did. */
export const refusalIn = (output: string): string | undefined =>
  /screenplay-refused: ([^\r\n]+)/.exec(output)?.[1];

/** The error for an app that has exited: refused by the hook, or gone on its own. */
const endedError = (name: string, child: ChildProcess, output: string, what: string) => {
  const refused = refusalIn(output);
  return new BrowserError({
    message: refused
      ? `${name} was refused, and ended before it could show a window: ${refused}. Nothing reached the screen. Report it with the app and its Electron version if the app should be recordable.`
      : `${name} exited ${what} (code ${child.exitCode ?? child.signalCode}).${output.trim() ? `\n${tail(output)}` : ""}`,
  });
};

// ---------------------------------------------------------------------------
// Launch
// ---------------------------------------------------------------------------

/** The app an `app` setting names on this OS, checked: Electron, with the inspect fuse on. */
export const checkApp = Effect.fn("Electron.checkApp")(function* (
  app: Pick<ResolvedApp, "path">,
  platform: NodeJS.Platform = process.platform,
): Effect.fn.Return<{ binary: AppBinary; fuses: FuseReport }, BrowserError> {
  const binary = yield* findApp(app.path, platform);
  const fuses = yield* readFuses(binary.fuseFile);
  if (fuses.inspect !== "on" && fuses.inspect !== "none")
    return yield* new BrowserError({
      message: `${binary.name} turned off the Electron fuse screenplay needs (EnableNodeCliInspectArguments is ${fuses.inspect}), so screenplay can't start it with its windows kept off screen. Nothing was launched. An app you build can leave the fuse on (@electron/fuses, or electron-builder's electronFuses); for an app you don't build, ask its makers, or record its web version.`,
    });
  return { binary, fuses };
});

/** What `setup` and `doctor` say about an app: where it is, whether it is Electron, its fuses. */
export const describeApp = (path: string): Effect.Effect<Record<string, unknown>> =>
  findApp(path).pipe(
    Effect.flatMap((binary) =>
      Effect.map(readFuses(binary.fuseFile), (fuses) => ({
        path: binary.bundle ?? binary.exe,
        name: binary.name,
        electron: binary.electron ?? "unknown",
        inspectFuse: fuses.inspect,
        fuses: fuses.fuses,
        hidden:
          fuses.inspect === "on" || fuses.inspect === "none"
            ? "can be recorded with its windows off screen"
            : "can't be recorded: it turned off EnableNodeCliInspectArguments",
      })),
    ),
    // Reported, which is what setup and doctor are for.
    Effect.catchTag("BrowserError", (e) => Effect.succeed({ path, error: e.message })),
  );

/** The app setting for this OS, or the config error that says why there is none. */
export const appSetting = (config: ScenarioConfig): Effect.Effect<ResolvedApp, ConfigError> => {
  if (!config.app)
    return Effect.fail(new ConfigError({ message: "The scenario has no app.", path: "app" }));
  const app = resolveApp(config.app);
  return "error" in app
    ? Effect.fail(new ConfigError({ message: app.error, path: "app.path" }))
    : Effect.succeed(app);
};

/** A fresh profile for one run: a copy of `app.profile`, or empty. The scope deletes it. */
const takeProfile = Effect.fnUntraced(function* (app: ResolvedApp) {
  if (app.profile && !existsSync(resolve(app.profile)))
    return yield* new ConfigError({
      message: `app.profile ${app.profile} does not exist. It names a folder copied as the app's starting profile; leave it out for an empty one.`,
      path: "app.profile",
    });
  return yield* Effect.acquireRelease(
    Effect.sync(() => {
      const dir = mkdtempSync(join(tmpdir(), "screenplay-app-"));
      if (app.profile) cpSync(resolve(app.profile), dir, { recursive: true });
      return dir;
    }),
    (dir) =>
      Effect.sync(() =>
        // Windows can hold a file of a process that has only just been killed for a moment.
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
      ),
  );
});

/** Wait until `found` returns a value, the process exits, or `ms` pass. */
const until = <A>(
  found: () => A | undefined,
  child: ChildProcess,
  ms: number,
  what: string,
  output: () => string,
  name: string,
): Effect.Effect<A, BrowserError> =>
  Effect.gen(function* () {
    for (;;) {
      const value = found();
      if (value !== undefined) return value;
      if (exited(child)) return yield* endedError(name, child, output(), `before ${what}`);
      yield* Effect.sleep(25);
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: ms,
      orElse: () =>
        Effect.fail(
          new BrowserError({
            message: `${name} did not get to ${what} within ${ms / 1000}s.${output().trim() ? `\n${tail(output())}` : ""}`,
          }),
        ),
    }),
  );

/** The id DevTools gives a page, which the main process maps to its window. */
const targetIdOf = (context: BrowserContext, page: Page) =>
  tryBrowser(async () => {
    const cdp = await context.newCDPSession(page);
    const info = (await cdp.send("Target.getTargetInfo")) as { targetInfo: { targetId: string } };
    await cdp.detach();
    return info.targetInfo.targetId;
  });

/**
 * The window to record: the first page of a window that matches `want` (a part of its title or
 * URL), or the first window's that isn't DevTools.
 */
const findWindow = Effect.fnUntraced(function* (
  context: BrowserContext,
  inspector: Inspector,
  want: string | undefined,
  ms: number,
  name: string,
  ended: () => BrowserError | undefined,
) {
  const sizeOf = decoded(WindowSize, "a window");
  return yield* Effect.gen(function* () {
    for (;;) {
      const gone = ended();
      if (gone) return yield* gone;
      for (const page of context.pages()) {
        const url = page.url();
        if (url.startsWith("devtools://")) continue;
        if (want) {
          const title = yield* tryBrowser(() => page.title()).pipe(
            // A page between documents has no title yet; the next round asks again.
            Effect.catchTag("BrowserError", () => Effect.succeed("")),
          );
          if (!url.includes(want) && !title.includes(want)) continue;
        }
        const id = yield* targetIdOf(context, page).pipe(
          // A page that closed while it was asked about is not the window.
          Effect.catchTag("BrowserError", () => Effect.undefined),
        );
        if (!id) continue;
        const win = yield* inspector
          .evaluate(`globalThis.__screenplay.windowOf(${JSON.stringify(id)})`)
          .pipe(Effect.flatMap(sizeOf));
        // A page that is no window's, such as a hidden background page, is not recorded.
        if (win) return { page, windowId: win.id };
      }
      yield* Effect.sleep(100);
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: ms,
      orElse: () =>
        Effect.fail(
          new BrowserError({
            message: want
              ? `${name} opened no window whose title or URL has ${JSON.stringify(want)} within ${ms / 1000}s. Open windows: ${
                  context
                    .pages()
                    .map((p) => p.url())
                    .join(", ") || "none"
                }. app.window names part of a title or URL.`
              : `${name} opened no window within ${ms / 1000}s. app.timeout gives it longer.`,
          }),
        ),
    }),
  );
});

export interface AppLaunchOptions {
  /** Adds page scripts (the clean setup) before the app's first page loads. */
  prepare?: (context: BrowserContext) => Effect.Effect<void, BrowserError>;
  /** Called with the app's process id as it starts, to watch it from outside. */
  onSpawn?: (pid: number) => void;
}

/**
 * Launch the app hidden and attach to its window. Closing the scope quits the app, kills what is
 * left of it, and deletes the take's profile.
 */
export const acquireApp = Effect.fn("Electron.acquireApp")(function* (
  config: ScenarioConfig,
  viewport: ViewportConfig,
  log: (s: string) => void,
  opts: AppLaunchOptions = {},
): Effect.fn.Return<OpenApp, BrowserError | ConfigError, Scope.Scope> {
  const app = yield* appSetting(config);
  const ignored = browserSettingsIgnoredByApp(config.browser);
  if (ignored.length)
    log(
      `Not used for an app, which runs its own Chromium: ${ignored.join(", ")}. viewport sizes the app's window.`,
    );
  const { binary, fuses } = yield* checkApp(app);
  const name = binary.name;
  // Added first, so it runs last: once the app and all its processes are gone.
  const profile = yield* takeProfile(app);
  const args = [
    "--inspect-brk=0",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    // On the command line: Chromium reads it as it starts, before the hook could set it.
    `--force-device-scale-factor=${viewport.deviceScaleFactor}`,
    ...app.args.map((a) => withProfile(a, profile)),
  ];
  log(
    `Launching ${name} hidden${binary.electron ? ` (Electron ${binary.electron})` : ""}, ${viewport.width}x${viewport.height} @${viewport.deviceScaleFactor}x`,
  );
  const started = Date.now();
  let output = "";
  let killOnExit: (() => void) | undefined;
  /** The app's process tree, listed as it is asked to quit. */
  const tree: { seen?: ProcessEntry[] } = {};
  // Only a process that started is reaped, watched or killed: one that didn't has no pid.
  const child = yield* Effect.acquireRelease(
    startProcess(binary.exe, args, appEnv(app.env), name, (d) => {
      output = (output + d.toString()).slice(-64_000);
    }),
    (c) =>
      reap(c, name, log, tree).pipe(
        Effect.ensuring(Effect.sync(() => killOnExit && void process.off("exit", killOnExit))),
      ),
  );
  const pid = child.pid;
  opts.onSpawn?.(pid);
  // However screenplay exits, the app goes with it: a second Ctrl-C ends the process at once.
  killOnExit = () => killTree(pid);
  process.on("exit", killOnExit);

  // The main process pauses before any of the app's code. A DevTools line before the inspector's
  // means the app ran without the pause, so without the hook: it is killed on the spot.
  const nodeUrl = yield* until(
    () => {
      const inspect = /Debugger listening on (ws:\/\/\S+)/.exec(output)?.[1];
      if (!inspect && /DevTools listening on/.test(output)) {
        killTree(pid);
        return null;
      }
      return inspect;
    },
    child,
    app.timeout,
    "its inspector",
    () => output,
    name,
  );
  if (nodeUrl === null)
    return yield* new BrowserError({
      message: `${name} started without pausing for screenplay's hook, so it was killed before it could open a window. Its Electron ignores --inspect-brk even though its fuse allows it.`,
    });
  const inspector = yield* connectInspector(nodeUrl);
  // Added after the connection, so it runs while the connection is still open: the app quits as it
  // would from its own menu, before what is left of it is killed.
  yield* Effect.addFinalizer(() => quit(inspector, child, tree));
  const hooked = yield* installHook(inspector, {
    profile,
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: viewport.deviceScaleFactor,
    gateMs: app.timeout,
    parentPid: process.pid,
  }).pipe(Effect.tapError(() => Effect.sync(() => killTree(pid))));
  const missed = hooked.missed.filter((m) => (CRITICAL_GUARDS as readonly string[]).includes(m));
  if (missed.length) {
    killTree(pid);
    return yield* new BrowserError({
      message: `screenplay could not install ${missed.join(", ")} in ${name} (Electron ${hooked.electron ?? "?"}), so it can't keep the app's windows off screen. The app was closed before it opened one. ${hooked.errors.join("; ")}`,
    });
  }
  if (hooked.missed.length)
    log(`Not stopped in ${name}: ${hooked.missed.join(", ")} (${hooked.errors.join("; ")})`);

  // DevTools starts once the app runs: on stderr, or in the profile, which Windows apps may not print to.
  const devtools = yield* until(
    () => {
      const line = /DevTools listening on ws:\/\/[^:/]+:(\d+)\//.exec(output)?.[1];
      if (line) return Number(line);
      const file = join(profile, "DevToolsActivePort");
      const port = existsSync(file) ? Number(readFileSync(file, "utf8").split(/\r?\n/)[0]) : NaN;
      return port > 0 ? port : undefined;
    },
    child,
    app.timeout,
    "DevTools",
    () => output,
    name,
  );
  const browser = yield* Effect.acquireRelease(
    tryBrowser(() =>
      chromium.connectOverCDP(`http://127.0.0.1:${devtools}`, { timeout: app.timeout }),
    ),
    // Disconnects; the app's own teardown quits it.
    (b) => Effect.promise(() => b.close()).pipe(Effect.timeoutOption(2_000), Effect.asVoid),
  );
  const context = browser.contexts()[0];
  if (!context)
    return yield* new BrowserError({ message: `${name} has no browser context over DevTools.` });
  context.setDefaultTimeout(config.browser.timeout);
  yield* tryBrowser(() => context.addInitScript(NAME_HELPER_SCRIPT));
  // What a page tried to open that never showed, beside what the hook stopped in the main process.
  const pageGuarded: Array<{ what: string; detail?: string; t: number }> = [];
  const pageRefused = (what: string, detail?: string) => {
    pageGuarded.push({ what: `page.${what}`, ...(detail ? { detail } : {}), t: Date.now() });
    if (pageGuarded.length > 200) pageGuarded.shift();
  };
  yield* tryBrowser(() =>
    context.exposeBinding(PAGE_BINDING, (_source, what: unknown) => {
      if (typeof what === "string" && /^\w+$/.test(what)) pageRefused(what);
    }),
  );
  yield* tryBrowser(() => context.addInitScript(PAGE_GUARDS));
  // With a listener, Playwright has DevTools stop the chooser in the renderer, before it asks for
  // the system's file dialog. The input is left with no files, as when the person cancels.
  const stopChoosers = (p: Page) =>
    p.on("filechooser", (chooser) =>
      pageRefused("fileChooser", chooser.isMultiple() ? "multiple" : undefined),
    );
  for (const p of context.pages()) stopChoosers(p);
  context.on("page", stopChoosers);
  if (opts.prepare) yield* opts.prepare(context);
  // The app waited for this to be ready: the scripts above apply from its windows' first documents.
  yield* inspector.evaluate("globalThis.__screenplay.release()");

  const ended = () =>
    exited(child) || refusalIn(output)
      ? endedError(name, child, output, "before it opened a window")
      : undefined;
  /**
   * A call that failed because the app ended, refused by the hook or on its own, says so. The
   * connections close as the process ends, a moment before its exit and last output arrive.
   */
  const orEnded = (e: BrowserError) =>
    Effect.gen(function* () {
      for (let i = 0; i < 40 && !ended() && !inspector.open(); i++) yield* Effect.sleep(25);
      return yield* ended() ?? e;
    });
  const { page, windowId } = yield* findWindow(
    context,
    inspector,
    app.window,
    app.timeout,
    name,
    ended,
  ).pipe(
    // A refused app closes its DevTools connection as it ends, which the calls above report first.
    Effect.catchTag("BrowserError", orEnded),
  );
  page.setDefaultTimeout(config.browser.timeout);
  page.setDefaultNavigationTimeout(config.browser.timeout);
  // `document.hasFocus()` is true without the window ever having the OS's focus. The session stays
  // open for the run, because the emulation ends with it.
  yield* tryBrowser(async () => {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  });
  yield* until(
    () => (/^(about:blank)?$/.test(page.url()) ? undefined : true),
    child,
    app.timeout,
    "loading its window",
    () => output,
    name,
  );
  yield* tryBrowser(() => page.waitForLoadState("domcontentloaded"));
  yield* checkSize(page, inspector, windowId, viewport, name);

  // A window the app makes later and the hook refuses ends the app: the step says why.
  const call = (expression: string) =>
    inspector.evaluate(expression).pipe(Effect.catchTag("BrowserError", orEnded));
  const report = call("globalThis.__screenplay.report()").pipe(
    Effect.flatMap(decoded(Report, "a report")),
    Effect.map((r) => ({
      ...r,
      guarded: [...r.guarded, ...pageGuarded].sort((a, b) => a.t - b.t),
    })),
  );
  const first = yield* report;
  const bad = first.windows.filter(
    (w) => w.visible || w.focused || !w.trapped || !w.adopted || !w.paints,
  );
  if (bad.length || first.violations.length) {
    killTree(pid);
    return yield* new BrowserError({
      message: `${name} is not safe to record: ${[
        ...bad.map(
          (w) =>
            `window ${w.id} ${
              w.visible
                ? "is visible"
                : w.focused
                  ? "is focused"
                  : !w.paints
                    ? "sets paintWhenInitiallyHidden: false, so it would not paint while hidden and the take would have no frames"
                    : "was made without screenplay's window trap (the app replaces BrowserWindow's private _init)"
            }`,
        ),
        ...first.violations.map((v) => `window ${v.window} was ${v.what}`),
      ].join("; ")}. screenplay closed it.`,
    });
  }
  if (first.gate.timedOut)
    log(
      `${name} loaded its first page before screenplay attached, so the page scripts (clean, the fixed clock) may have missed it.`,
    );
  const launchMs = Date.now() - started;
  log(`${name} is ready, hidden, in ${(launchMs / 1000).toFixed(1)}s (pid ${pid})`);

  const handle: ElectronApp = {
    binary,
    fuses,
    pid,
    profile,
    port: devtools,
    windowId,
    launchMs,
    report,
    popupsAfter: (after) =>
      call(`globalThis.__screenplay.popupsAfter(${Number(after)})`).pipe(
        Effect.flatMap(decoded(Schema.Array(Popup), "its context menus")),
      ),
    appMenu: call("globalThis.__screenplay.appMenu()").pipe(
      Effect.flatMap(decoded(Schema.NullOr(Schema.Array(NativeMenuItem)), "its app menu")),
    ),
    click: (req) =>
      call(
        `globalThis.__screenplay.click(${JSON.stringify({ popup: req.popup, path: req.path, window: windowId })})`,
      ).pipe(Effect.flatMap(decoded(ClickResult, "a menu click's result"))),
    closePopup: (id) =>
      call(`globalThis.__screenplay.closePopup(${Number(id)})`).pipe(Effect.asVoid),
  };
  return { browser, context, page, app: handle };
});

/**
 * Evaluate the hook on the paused main process, check it ran, and let the app go on. The debugger
 * is turned off after, so a `debugger;` statement in the app never pauses it.
 */
const installHook = Effect.fnUntraced(function* (
  inspector: Inspector,
  opts: Parameters<typeof hookSource>[0],
) {
  yield* inspector.send("Runtime.enable");
  yield* inspector.send("Debugger.enable");
  // Listening before the app is let go, so the pause is not missed.
  const pausedAt = yield* Deferred.make<{ callFrameId: string } | undefined>();
  const off = inspector.on((e) => {
    if (e.method !== "Debugger.paused") return;
    off();
    const frames = e.params.callFrames as { callFrameId: string }[] | undefined;
    Deferred.doneUnsafe(pausedAt, Effect.succeed(frames?.[0]));
  });
  yield* inspector.send("Runtime.runIfWaitingForDebugger");
  const paused = yield* Deferred.await(pausedAt).pipe(
    Effect.filterOrFail(
      (frame): frame is { callFrameId: string } => frame !== undefined,
      () => new BrowserError({ message: "The app paused with no call frame." }),
    ),
    Effect.timeoutOrElse({
      duration: 15_000,
      orElse: () =>
        Effect.fail(new BrowserError({ message: "The app did not pause at its first line." })),
    }),
  );
  const reply = yield* inspector.send("Debugger.evaluateOnCallFrame", {
    callFrameId: paused.callFrameId,
    expression: hookSource(opts),
    returnByValue: true,
  });
  const threw = thrownBy(reply);
  if (threw)
    return yield* new BrowserError({
      message: `screenplay's hook failed in the app, so it was closed before it could open a window: ${threw.split("\n")[0]}`,
    });
  const value = (reply.result as { value?: unknown } | undefined)?.value;
  const result = yield* Effect.try({
    try: () => JSON.parse(String(value)) as unknown,
    catch: () =>
      new BrowserError({ message: `screenplay's hook returned ${String(value).slice(0, 200)}.` }),
  }).pipe(Effect.flatMap(decoded(HookResult, "the hook's result")));
  yield* inspector.send("Debugger.resume");
  yield* inspector.send("Debugger.disable");
  return result;
});

/**
 * The window's page is the viewport's size, at its scale. One the app keeps from being that size,
 * by a minimum size of its own, fails with both sizes.
 */
const checkSize = Effect.fnUntraced(function* (
  page: Page,
  inspector: Inspector,
  windowId: number,
  viewport: ViewportConfig,
  name: string,
) {
  const measure = tryBrowser(() =>
    page.evaluate(() => ({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio })),
  );
  const right = (m: { w: number; h: number; dpr: number }) =>
    m.w === viewport.width &&
    m.h === viewport.height &&
    Math.abs(m.dpr - viewport.deviceScaleFactor) < 0.01;
  let now = yield* measure;
  let width = viewport.width;
  let height = viewport.height;
  for (let i = 0; i < 10 && !right(now); i++) {
    // Windows' non-client frame/menu rounding can leave the renderer one CSS pixel taller
    // than setContentSize asked for, especially at a forced scale. Correct from what it paints.
    width = Math.max(1, width + viewport.width - now.w);
    height = Math.max(1, height + viewport.height - now.h);
    yield* inspector.evaluate(`globalThis.__screenplay.resize(${windowId}, ${width}, ${height})`);
    yield* Effect.sleep(100);
    now = yield* measure;
  }
  if (right(now)) {
    // innerWidth/innerHeight update before the compositor's backing surface. Starting a
    // screencast in that interval can retain a frame at the old size as the take's first one.
    yield* tryBrowser(() =>
      page.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          ),
      ),
    );
    return;
  }
  const size = yield* inspector
    .evaluate(`globalThis.__screenplay.sizeOf(${windowId})`)
    .pipe(Effect.flatMap(decoded(WindowSize, "a window's size")));
  const min = size?.minimum ?? [];
  return yield* new BrowserError({
    message: `${name}'s window is ${now.w}x${now.h} CSS px at ${now.dpr}x, not the viewport's ${viewport.width}x${viewport.height} at ${viewport.deviceScaleFactor}x.${min[0] || min[1] ? ` Its minimum size is ${min[0]}x${min[1]}: set viewport to at least that.` : now.dpr !== viewport.deviceScaleFactor ? " The app zooms its page; set its zoom to 100%, or match viewport.deviceScaleFactor to it." : ""}`,
  });
});

/**
 * Ask the app to quit, as its own menu would, once its process tree is listed: the helpers that
 * outlive it are found from that list. One that won't answer is killed after.
 */
const quit = (inspector: Inspector, child: ChildProcess, tree: { seen?: ProcessEntry[] }) =>
  !exited(child) && inspector.open()
    ? Effect.gen(function* () {
        if (signalable(child.pid)) tree.seen = treeOf(child.pid, yield* listProcessesAsync);
      }).pipe(
        Effect.andThen(
          inspector.evaluate("globalThis.__screenplay && globalThis.__screenplay.quit()", 1000),
        ),
        // An app that won't answer is killed next all the same.
        Effect.catchTag("BrowserError", () => Effect.void),
      )
    : Effect.void;

/**
 * Give the app 3s to finish quitting, then kill whatever is left of it, its helpers included. Runs
 * on every exit: a finished take, a failed step, Ctrl-C.
 */
const reap = (
  child: ChildProcess,
  name: string,
  log: (s: string) => void,
  tree: { seen?: ProcessEntry[] },
) =>
  Effect.gen(function* () {
    const pid = child.pid;
    if (!signalable(pid)) return;
    const t0 = Date.now();
    if (!exited(child))
      yield* Effect.callback<void>((resume) => {
        const done = () => resume(Effect.void);
        child.once("exit", done);
        child.once("close", done);
        return Effect.sync(() => {
          child.off("exit", done);
          child.off("close", done);
        });
      }).pipe(Effect.timeoutOption(3_000));
    const quitIn = exited(child);
    // Still running, the app heads its tree, so taskkill /T and its process group reach it all.
    if (!quitIn) killTree(pid);
    // Its helpers that outlived it, or left its process group, as listed before it quit.
    const left =
      tree.seen && (!quitIn || tree.seen.some((p) => p.pid !== pid))
        ? killSurvivors(tree.seen, yield* listProcessesAsync)
        : [];
    log(
      `${name} ${quitIn ? "quit" : "did not quit within 3s and was killed"}${left.length ? `; killed ${left.length} of its processes left running` : ""} (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
    );
  });
