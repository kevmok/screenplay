/**
 * The session daemon. Launches one Chromium with a fixed debugging port, optionally logs
 * in, then serves commands. `explore`/`find` attach over CDP; `screenplay do`, `look` and the
 * journal talk to the control port, because only a process that stays alive can diff the
 * page against its previous state and collect page errors between commands. Not meant to
 * be run directly; `screenplay session start` (or the first `screenplay do`) spawns it.
 *
 * It is built from scoped layers, each started after the one it needs and stopped before it:
 * the browser, then the page's health and the views, the control port, the session file, the
 * command queue, the commands, and the login setup. SIGINT and SIGTERM interrupt it, so the
 * commands stop, the browser closes (which is when Chromium writes cookies to disk) and the
 * session file is cleared.
 */
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeRuntime } from "@effect/platform-node";
import { Context, Effect, Layer, Result, Schema } from "effect";
import { absurd } from "effect/Function";
import { chromium, type BrowserContext, type Page, type Request } from "playwright";
import {
  resolveExecutablePath,
  ensureChromium,
  captureArgs,
  tabOfTarget,
  SAME_TAB_SCRIPT,
  NAME_HELPER_SCRIPT,
  type PlaywrightStorageState,
} from "../browser.js";
import { resolveConfig } from "../config.js";
import { BrowserError, ConfigError, StepError } from "../errors.js";
import {
  DEFAULT_BUDGET_MS,
  DO_VERBS,
  isDoVerb,
  SessionRpcs,
  type DoRequest,
  type ExportReply,
  type ExportRequest,
  type ElementRef,
  type JournalReply,
  type JournalRequest,
  type LookReply,
  type LookRequest,
  type Reply,
} from "../protocol.js";
import { CommandQueue, layerHttp, layerServe, serverPort } from "../protocol-server.js";
import { decodeUserConfig } from "../schema/config.js";
import type { ScenarioConfig } from "../types.js";
import {
  clearSession,
  daemonBuild,
  profileFor,
  sessionPort,
  loadSessionSetup,
  readSessionInfo,
  writeSession,
} from "./session-store.js";
import { Session } from "./session.js";
import type { ElectronApp } from "../electron/launch.js";
import type { NativeAppHandle } from "../native/driver.js";
import { captureNativeStill, nativeInventoryPage } from "../native/session-ops.js";
import { menuLines, parseMenuLabels } from "../menu-layout.js";
import { pageData, refind, refindElement } from "../page-data.js";
import {
  observeWithRev,
  observeFromInventory,
  diffObservations,
  formatObservation,
  formatGist,
  fmtLabeled,
  pathOf,
  type Observation,
} from "../observe.js";
import type { InventoryElement } from "../inventory.js";
import type { SelectOption } from "./forms.js";
import { Views } from "./view.js";
import { stillRects } from "../compositor/redact.js";
import { FrameCapture } from "./capture.js";
import { browserCall, messageOf } from "./browser-call.js";
import { applyClean, restartCleanClock } from "./clean.js";
import {
  addressFor,
  coveredBy,
  exportScenario,
  replaceStepsBlock,
  stepsBlock,
  formatJournal,
  journalLines,
  isCameraStep,
  keptEntries,
  markDetours,
  nativeAddressFor,
  nearest,
  opensGroup,
  parseExplicit,
  pickElement,
  runStep,
  stepToCode,
  type JournalEntry,
  type PlainTarget,
  type Step,
} from "./live.js";

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const port = Number(arg("port") ?? sessionPort());
const userDataDir = arg("user-data-dir") ?? profileFor(port);
const sessionPath = arg("session") ?? join(tmpdir(), `screenplay-session-${port}`, "session.json");
const setupFile = arg("setup");
const startUrl = arg("url");
const stateDir = dirname(sessionPath);
const journalPath = join(stateDir, "journal.json");
// Session cookies (no expiry) end with the browser, and many apps keep their login in one.
// Closing the browser saves them in the profile, so the next session on it is still logged in.
const sessionCookies = join(userDataDir, "screenplay-session-cookies.json");
// A daemon that could not save them leaves the reason here, because it is exiting: the next
// session on the profile is the first that can tell anyone.
const cookiesNotSaved = join(userDataDir, "screenplay-session-cookies-not-saved.txt");
const startedAt = new Date().toISOString();

/** The `--config` the CLI resolved, checked like any config from outside. */
const readConfig = Effect.gen(function* () {
  const json = yield* Effect.try({
    try: () => JSON.parse(arg("config") ?? "{}") as unknown,
    catch: (cause) =>
      new ConfigError({ message: `--config is not valid: it is not JSON (${messageOf(cause)}).` }),
  });
  return resolveConfig(yield* decodeUserConfig(json, "--config"));
});

// ---------------------------------------------------------------------------
// The browser
// ---------------------------------------------------------------------------

/** Cookies as `context.cookies()` saves them and `addCookies` takes them back. */
const SavedCookies = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    value: Schema.String,
    url: Schema.optional(Schema.String),
    domain: Schema.optional(Schema.String),
    path: Schema.optional(Schema.String),
    expires: Schema.optional(Schema.Finite),
    httpOnly: Schema.optional(Schema.Boolean),
    secure: Schema.optional(Schema.Boolean),
    sameSite: Schema.optional(Schema.Literals(["Strict", "Lax", "None"])),
    partitionKey: Schema.optional(Schema.String),
  }),
);

const LOST_LOGIN = "a login kept in a session cookie is gone, so log in again if the app asks";

/**
 * Lightweight page-side revision counter (`window.__spDomRev`). Increments on any DOM mutation
 * (including inside open shadow roots and newly added/attached shadow roots), CSS transitions and
 * animations, resize, visibility changes, form input/change, scroll, or SPA route change so the
 * daemon can skip redundant full `observe()` walks when nothing on the page changed between
 * commands or `s.find()` calls.
 */
export const DOM_REV_SCRIPT = `(() => {
  if (typeof window === "undefined" || typeof window.__spDomRev === "number") return;
  let rev = 0;
  Object.defineProperty(window, "__spDomRev", { get: () => rev, configurable: true });
  const bump = () => { rev++; };
  const watched = new WeakSet();
  const obsOpts = {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  };
  const scan = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.shadowRoot) watchRoot(node.shadowRoot);
    if (typeof node.querySelectorAll === "function") {
      const all = node.querySelectorAll("*");
      for (let i = 0; i < all.length; i++) {
        const sr = all[i].shadowRoot;
        if (sr) watchRoot(sr);
      }
    }
  };
  const watchRoot = (root) => {
    if (!root || watched.has(root)) return;
    watched.add(root);
    const mo = new MutationObserver((records) => {
      bump();
      for (let i = 0; i < records.length; i++) {
        const added = records[i].addedNodes;
        if (!added) continue;
        for (let j = 0; j < added.length; j++) scan(added[j]);
      }
    });
    mo.observe(root, obsOpts);
    scan(root);
  };
  if (typeof Element !== "undefined" && Element.prototype && typeof Element.prototype.attachShadow === "function") {
    const origAttachShadow = Element.prototype.attachShadow;
    try {
      Element.prototype.attachShadow = function (init) {
        const sr = origAttachShadow.call(this, init);
        if (sr) {
          bump();
          watchRoot(sr);
        }
        return sr;
      };
    } catch {}
  }
  const start = () => {
    const root = document.documentElement || document;
    if (!root) return;
    watchRoot(root);
  };
  if (document.documentElement) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
  window.addEventListener("input", bump, true);
  window.addEventListener("change", bump, true);
  window.addEventListener("scroll", bump, true);
  window.addEventListener("hashchange", bump, true);
  window.addEventListener("popstate", bump, true);
  window.addEventListener("transitionend", bump, true);
  window.addEventListener("animationend", bump, true);
  window.addEventListener("animationstart", bump, true);
  window.addEventListener("resize", bump, true);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", bump, true);
  }
})();`;

/** Maximum lifetime of a cached page observation before a fresh walk is forced. */
export const OBS_CACHE_TTL_MS = 500;
/** Tighter cache lifetime used before resolving an actionable element target in `doCommand`. */
export const DO_OBS_CACHE_TTL_MS = 200;

/**
 * The session's browser, its one page, and the config it was launched with. `warnings` are the
 * session cookies that did not carry over, for the session file and the next reply: the daemon's
 * own output goes nowhere.
 */
export class DaemonBrowser extends Context.Service<
  DaemonBrowser,
  {
    readonly cfg: ScenarioConfig;
    readonly context: BrowserContext;
    readonly page: Page;
    readonly warnings: ReadonlyArray<string>;
    /** The port DevTools answers on: the browser's, or the app's own. */
    readonly cdpPort: number;
    /** With an `app`, the app, hidden, whose window is `page`. */
    readonly app?: ElectronApp;
    /** With a native desktop `app`, the `screenplay-native` handle for its window. */
    readonly native?: NativeAppHandle;
  }
>()("screenplay/runner/session-daemon/DaemonBrowser") {
  static readonly layer = Layer.effect(
    DaemonBrowser,
    Effect.gen(function* () {
      const cfg = yield* readConfig;
      // Added first, so it runs last: after the browser has closed, a session started next cannot
      // find this one's file while its browser still holds the profile.
      yield* Effect.addFinalizer(() =>
        readSessionInfo(sessionPath).pipe(
          Effect.map((info) => {
            // A daemon whose browser never started leaves the reason for the command waiting on it.
            if (info?.pid === process.pid && !info.startError) clearSession(sessionPath);
          }),
          // A file that does not decode was not written by this daemon, so it is not ours to remove.
          Effect.catchReason("SessionError", "SessionFileInvalid", () => Effect.void),
          Effect.orDie,
        ),
      );
      if (cfg.app) return yield* appSession(cfg);
      yield* Effect.try({
        try: () => ensureChromium(cfg.browser),
        catch: (cause) => new BrowserError({ message: messageOf(cause), cause }),
      });
      const context = yield* Effect.acquireRelease(
        browserCall(() =>
          chromium.launchPersistentContext(userDataDir, {
            headless: cfg.browser.headless,
            executablePath: resolveExecutablePath(cfg.browser),
            viewport: { width: cfg.viewport.width, height: cfg.viewport.height },
            deviceScaleFactor: cfg.viewport.deviceScaleFactor,
            isMobile: cfg.viewport.isMobile ?? false,
            hasTouch: cfg.viewport.hasTouch ?? false,
            locale: cfg.browser.locale,
            timezoneId: cfg.browser.timezoneId,
            colorScheme: cfg.browser.colorScheme,
            ignoreHTTPSErrors: true,
            // The release below closes the browser. Playwright's own signal handlers would close it
            // at the same time, and a second close kills Chromium before it has written cookies to disk.
            handleSIGINT: false,
            handleSIGTERM: false,
            args: [
              `--remote-debugging-port=${port}`,
              "--hide-scrollbars",
              "--disable-smooth-scrolling",
              ...captureArgs(cfg.viewport.deviceScaleFactor, cfg.browser.args),
              ...(cfg.browser.args ?? []),
            ],
          }),
        ).pipe(
          Effect.tapError((e) =>
            Effect.sync(() => {
              // Nobody sees this process's output, so the command waiting for the session reads the
              // reason from the session file. A profile another browser has open is the usual one.
              const reason = e.message.split("\n")[0].replace(/^[\w.]+: /, "");
              writeSession(
                {
                  pid: process.pid,
                  port,
                  cdpUrl: `http://127.0.0.1:${port}`,
                  userDataDir,
                  startedAt,
                  startError: reason,
                },
                sessionPath,
              );
            }),
          ),
        ),
        // Chromium writes the profile's cookies to disk as the context closes. A browser that has
        // not closed after 10s is killed when this process exits.
        (context) =>
          Effect.gen(function* () {
            const cookies = yield* browserCall(() => context.cookies());
            yield* Effect.try({
              try: () =>
                writeFileSync(
                  sessionCookies,
                  JSON.stringify(cookies.filter((c) => c.expires === -1)),
                  { mode: 0o600 },
                ),
              catch: (cause) =>
                new BrowserError({
                  message: `could not write ${sessionCookies}: ${messageOf(cause)}`,
                  cause,
                }),
            });
          }).pipe(
            // A browser that died on its own has no cookies left to read; the profile keeps the ones
            // Chromium wrote before it went. The browser still has to close, and the next session
            // reports what was lost.
            Effect.catchTag("BrowserError", (e) =>
              Effect.logWarning(`could not save the session cookies: ${e.message}`).pipe(
                Effect.andThen(
                  Effect.try({
                    try: () => writeFileSync(cookiesNotSaved, e.message.split("\n")[0]),
                    catch: (cause) =>
                      `could not leave the reason in ${cookiesNotSaved}: ${messageOf(cause)}`,
                  }),
                ),
                // Exiting, the daemon has nowhere else to say it.
                Effect.catch((why) => Effect.logWarning(why)),
              ),
            ),
            Effect.andThen(
              browserCall(() => context.close()).pipe(
                // Closing a browser that is already gone leaves nothing to do.
                Effect.catchTag("BrowserError", () => Effect.void),
              ),
            ),
            Effect.timeoutOrElse({ duration: 10_000, orElse: () => Effect.void }),
          ),
      );
      context.setDefaultTimeout(cfg.browser.timeout);
      yield* browserCall(() => context.addInitScript(NAME_HELPER_SCRIPT));
      yield* browserCall(() => context.addInitScript(DOM_REV_SCRIPT));
      if (cfg.browser.sameTabLinks)
        yield* browserCall(() => context.addInitScript(SAME_TAB_SCRIPT));
      const warnings: string[] = [];
      if (existsSync(cookiesNotSaved)) {
        const why = yield* Effect.try({
          try: () => {
            const why = readFileSync(cookiesNotSaved, "utf8").trim();
            rmSync(cookiesNotSaved, { force: true });
            return why;
          },
          catch: (cause) => `and ${cookiesNotSaved} does not read: ${messageOf(cause)}`,
        }).pipe(
          // The warning matters more than its reason; the session starts either way.
          Effect.catch((unread) => Effect.succeed(unread)),
        );
        warnings.push(
          `the last session on this profile could not save its session cookies (${why}); ${LOST_LOGIN}.`,
        );
      }
      if (existsSync(sessionCookies)) {
        const notRestored = (message: string) =>
          Effect.logWarning(`could not restore the session cookies: ${message}`).pipe(
            Effect.andThen(
              Effect.sync(
                () =>
                  void warnings.push(
                    `the saved session cookies did not load (${message.split("\n")[0]}); ${LOST_LOGIN}.`,
                  ),
              ),
            ),
          );
        yield* Effect.try({
          try: () => JSON.parse(readFileSync(sessionCookies, "utf8")) as unknown,
          catch: (cause) => new BrowserError({ message: messageOf(cause), cause }),
        }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(SavedCookies)),
          Effect.flatMap((cookies) => browserCall(() => context.addCookies([...cookies]))),
          // Saved cookies that do not load only lose the saved login: the session starts logged out,
          // as a new profile would.
          Effect.catchTags({
            BrowserError: (e) => notRestored(e.message),
            SchemaError: (e) => notRestored(e.message),
          }),
        );
      }
      const page = context.pages()[0] ?? (yield* browserCall(() => context.newPage()));
      // On the page and not the context: a take's tab in this browser brings its scenario's own.
      yield* applyClean(page, cfg);
      return DaemonBrowser.of({ cfg, context, page, warnings, cdpPort: port });
    }),
  );
}

/**
 * An app's session: the app launched hidden, with its own profile, for as long as the session
 * runs. Stopping the session quits it and deletes the profile. An app that can't start leaves the
 * reason in the session file, for the command waiting on it.
 */
const appSession = Effect.fnUntraced(function* (cfg: ScenarioConfig) {
  const { isNativeAppConfig, openNativeApp } = yield* Effect.promise(
    () => import("../native/driver.js"),
  );
  if (cfg.app && isNativeAppConfig(cfg.app)) {
    const native = yield* openNativeApp(cfg.app, () => {}).pipe(
      Effect.tapError((e) =>
        Effect.sync(() =>
          writeSession(
            {
              pid: process.pid,
              port,
              cdpUrl: `http://127.0.0.1:${port}`,
              userDataDir,
              startedAt,
              note: "native-app",
              startError: e.message.split("\n")[0],
            },
            sessionPath,
          ),
        ),
      ),
    );
    const nativeCfg: ScenarioConfig = {
      ...cfg,
      viewport: {
        ...cfg.viewport,
        width: Math.round(native.window.bounds.width),
        height: Math.round(native.window.bounds.height),
        deviceScaleFactor: native.window.scale,
      },
      frame: {
        ...cfg.frame,
        window: cfg.frame.window === false ? "native" : cfg.frame.window,
      },
    };
    return DaemonBrowser.of({
      cfg: nativeCfg,
      context: null as unknown as BrowserContext,
      page: null as unknown as Page,
      warnings: [],
      cdpPort: 0,
      native,
    });
  }
  const { acquireApp } = yield* Effect.promise(() => import("../electron/launch.js"));
  const open = yield* acquireApp(cfg, cfg.viewport, () => {}, {
    prepare: (context) =>
      applyClean(context, cfg).pipe(
        Effect.andThen(
          browserCall(() => context.addInitScript(DOM_REV_SCRIPT)).pipe(
            Effect.catchTag("BrowserError", () => Effect.void),
          ),
        ),
      ),
  }).pipe(
    Effect.tapError((e) =>
      Effect.sync(() =>
        writeSession(
          {
            pid: process.pid,
            port,
            cdpUrl: `http://127.0.0.1:${port}`,
            userDataDir,
            startedAt,
            note: "app",
            startError: e.message.split("\n")[0],
          },
          sessionPath,
        ),
      ),
    ),
  );
  return DaemonBrowser.of({
    cfg,
    context: open.context,
    page: open.page,
    warnings: [],
    cdpPort: open.app.port,
    app: open.app,
  });
});

// ---------------------------------------------------------------------------
// Page health: what went wrong on the page since the last command
// ---------------------------------------------------------------------------

export class PageHealth extends Context.Service<
  PageHealth,
  {
    /** Collect a tab's errors, failed requests and crashes into the next reply. */
    readonly watch: (p: Page) => void;
    /** The problems since the last reply, once each, as reply lines. */
    readonly drain: () => string[];
    readonly crashed: () => boolean;
    /** Is a request still in flight on the session page, other than a stream or a long poll? */
    readonly networkBusy: () => boolean;
  }
>()("screenplay/runner/session-daemon/PageHealth") {
  static readonly layer = Layer.effect(
    PageHealth,
    Effect.gen(function* () {
      const { page, warnings, native } = yield* DaemonBrowser;
      // The first reply, whichever command it answers, says what the session lost on the way in.
      let problems: string[] = [...warnings];
      let crashed = false;
      /** Requests in flight on the session page, with when they started. */
      const inflight = new Map<Request, number>();

      const watch = (p: Page) => {
        if (!p) return;
        if (p === page) {
          // Streams and long polls never finish; a request older than this is treated as one.
          const LONG_LIVED = /^(websocket|eventsource|media|manifest|other)$/;
          p.on("request", (r) => {
            if (!LONG_LIVED.test(r.resourceType())) inflight.set(r, Date.now());
          });
          p.on("requestfinished", (r) => inflight.delete(r));
          p.on("requestfailed", (r) => inflight.delete(r));
        }
        p.on("pageerror", (e) => problems.push(`pageerror: ${e.message.split("\n")[0]}`));
        p.on("console", (m) => {
          if (m.type() === "error")
            problems.push(`console.error: ${m.text().split("\n")[0].slice(0, 200)}`);
        });
        p.on("response", (r) => {
          const type = r.request().resourceType();
          if (r.status() >= 400 && (type === "document" || type === "xhr" || type === "fetch"))
            problems.push(`HTTP ${r.status()} ${r.request().method()} ${pathOf(r.url())}`);
        });
        p.on("requestfailed", (r) => {
          if (r.resourceType() === "document")
            problems.push(`request failed: ${pathOf(r.url())} ${r.failure()?.errorText ?? ""}`);
        });
        p.on("crash", () => {
          crashed = true;
          problems.push("the page crashed (renderer died). Restart the session.");
        });
      };
      if (!native) watch(page);

      const drain = () => {
        const counts = new Map<string, number>();
        for (const p of problems) counts.set(p, (counts.get(p) ?? 0) + 1);
        problems = [];
        const lines = [...counts].slice(0, 6).map(([p, n]) => `! ${p}${n > 1 ? ` (x${n})` : ""}`);
        if (counts.size > 6) lines.push(`! … ${counts.size - 6} more page problems`);
        return lines;
      };

      const networkBusy = () => {
        const now = Date.now();
        for (const [r, t] of inflight) {
          if (now - t > 3000) inflight.delete(r);
          else return true;
        }
        return false;
      };

      return PageHealth.of({ watch, drain, crashed: () => crashed, networkBusy });
    }),
  );
}

// ---------------------------------------------------------------------------
// The session file
// ---------------------------------------------------------------------------

/** Whether login setup has finished, and how it went. */
interface Readiness {
  ready: boolean;
  setupError?: string;
}

export class SessionFile extends Context.Service<
  SessionFile,
  { readonly publish: (readiness?: Readiness) => Effect.Effect<void> }
>()("screenplay/runner/session-daemon/SessionFile") {
  static readonly layer = Layer.effect(
    SessionFile,
    Effect.gen(function* () {
      const { cfg, page, warnings, cdpPort, app, native } = yield* DaemonBrowser;
      const controlPort = yield* serverPort;
      // An app's window, for explore and find to attach to: they find it by its DevTools id.
      const target = app
        ? yield* browserCall(async () => {
            const cdp = await page.context().newCDPSession(page);
            const info = (await cdp.send("Target.getTargetInfo")) as {
              targetInfo: { targetId: string };
            };
            await cdp.detach();
            return info.targetInfo.targetId;
          })
        : undefined;
      const build = daemonBuild();
      // Kept from one publish to the next: a step rewrites the file for its URL, and a file
      // without `ready` would read as a session still logging in, which `record` declines.
      let readiness: Readiness = { ready: false };
      const publish = (next?: Readiness) =>
        Effect.sync(() => {
          if (next) readiness = next;
          writeSession(
            {
              pid: process.pid,
              port: cdpPort,
              controlPort,
              cdpUrl: cdpPort ? `http://127.0.0.1:${cdpPort}` : "",
              userDataDir: app?.profile ?? userDataDir,
              startedAt,
              scenario: setupFile,
              url: readiness.ready ? (native ? `native://${native.label}` : page.url()) : undefined,
              build,
              ...(warnings.length ? { warnings: [...warnings] } : {}),
              ...(app && target
                ? {
                    app: {
                      name: app.binary.name,
                      path: app.binary.bundle ?? app.binary.exe,
                      pid: app.pid,
                      target,
                    },
                  }
                : native
                  ? {
                      app: {
                        name: native.label,
                        path: native.selector.path ?? native.selector.bundleId ?? native.label,
                        pid: native.window.pid,
                        target: native.window.windowId,
                      },
                    }
                  : {}),
              browser: {
                executablePath: resolveExecutablePath(cfg.browser),
                headless: cfg.browser.headless,
                args: cfg.browser.args ?? [],
                deviceScaleFactor: cfg.viewport.deviceScaleFactor,
                locale: cfg.browser.locale,
                timezoneId: cfg.browser.timezoneId,
                colorScheme: cfg.browser.colorScheme,
                storageState:
                  typeof cfg.browser.storageState === "string"
                    ? cfg.browser.storageState
                    : undefined,
              },
              ...readiness,
            },
            sessionPath,
          );
        });
      return SessionFile.of({ publish });
    }),
  );
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** Out of time, a command is answered and stopped, with where the page is by then. */
const QueueLive = Layer.unwrap(
  Effect.gen(function* () {
    const { page, native } = yield* DaemonBrowser;
    const health = yield* PageHealth;
    return CommandQueue.layer((what, budgetMs) =>
      [
        `✗ ${what} ran out of time after ${Math.round(budgetMs / 1000)}s and was stopped. The ${native ? `app (${native.label})` : `page may not be responding (now at ${pathOf(page.url())})`}.`,
        ...health.drain(),
      ].join("\n"),
    );
  }),
);

/** Runs inside the page. Resolves true once nothing has changed for `quiet` ms, false after `max` ms. */
const pageQuiet = ({ quiet, max }: { quiet: number; max: number }) =>
  new Promise<boolean>((resolve) => {
    let last = performance.now();
    const mo = new MutationObserver(() => {
      last = performance.now();
    });
    mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    const start = performance.now();
    const animating = () =>
      document.getAnimations().some((a) => {
        if (a.playState !== "running") return false;
        const end = a.effect?.getComputedTiming().endTime;
        // Infinite animations (spinners, shimmer) would never let the page settle; ignore them.
        return typeof end === "number" && Number.isFinite(end);
      });
    const tick = () => {
      const now = performance.now();
      if (now - last >= quiet && !animating()) {
        mo.disconnect();
        resolve(true);
      } else if (now - start >= max) {
        mo.disconnect();
        resolve(false);
      } else setTimeout(tick, 25);
    };
    setTimeout(tick, 25);
  });

/** A select's option as `screenplay do select` takes it: label=…, value=…, index=N, or else a value or a label. */
const optionOf = (arg: string): SelectOption => {
  const m = /^(label|value|index)=(.*)$/s.exec(arg);
  if (!m) return arg;
  if (m[1] === "index") return /^\d+$/.test(m[2]) ? { index: Number(m[2]) } : arg;
  return m[1] === "label" ? { label: m[2] } : { value: m[2] };
};

const budgetOf = (req: { timeout?: number; budget?: number }) =>
  (req.timeout ?? 0) + (req.budget ?? DEFAULT_BUDGET_MS);

export const makeCommandsLive = (
  paths: { stateDir: string; journalPath: string } = { stateDir, journalPath },
) =>
  SessionRpcs.toLayer(
    Effect.gen(function* () {
      const { cfg, context, page, app, native } = yield* DaemonBrowser;
      const health = yield* PageHealth;
      const views = yield* Views;
      const sessionFile = yield* SessionFile;
      const queue = yield* CommandQueue;

      // -------------------------------------------------------------------------
      // Journal
      // -------------------------------------------------------------------------

      let journal: JournalEntry[] = [];
      /** The lapse or trim the steps now join, until `end`. Groups do not nest. */
      let openGroup: JournalEntry | undefined;
      if (existsSync(paths.journalPath))
        renameSync(paths.journalPath, join(paths.stateDir, "journal.prev.json"));
      const saveJournal = () => {
        markDetours(journal);
        mkdirSync(paths.stateDir, { recursive: true });
        writeFileSync(paths.journalPath, JSON.stringify(journal, null, 2));
      };

      const started = Date.now();
      /** The last view the agent was shown. Its numbers are what `screenplay do click 12` means. */
      let lastView: Observation | null = null;
      /** Cached observation for `page`, valid within TTL while URL and `window.__spDomRev` stay unchanged. */
      let cachedObs: { obs: Observation; url: string; rev: number; at: number } | null = null;
      const invalidateObsCache = () => {
        cachedObs = null;
      };
      if (!native) {
        page.on("framenavigated", (frame) => {
          if (frame === page.mainFrame()) invalidateObsCache();
        });
        page.on("dialog", invalidateObsCache);
        page.on("load", invalidateObsCache);
      }

      const readDomRev = (p: Page): Effect.Effect<number> =>
        native
          ? Effect.succeed(-1)
          : browserCall(() =>
              p.evaluate(() => {
                const w = window as unknown as { __spDomRev?: unknown };
                return typeof w.__spDomRev === "number" ? w.__spDomRev : -1;
              }),
            ).pipe(Effect.catchTag("BrowserError", () => Effect.succeed(-1)));

      const ensureDomRev = (p: Page): Effect.Effect<void> =>
        native
          ? Effect.void
          : browserCall(() => p.evaluate(DOM_REV_SCRIPT)).pipe(
              Effect.asVoid,
              Effect.catchTag("BrowserError", () => Effect.void),
            );

      const lookFresh = Effect.fnUntraced(function* (
        p: Page,
      ): Effect.fn.Return<{ obs: Observation; rev: number }, BrowserError> {
        if (native) {
          const obs = yield* nativeInventoryPage(native).pipe(Effect.map(observeFromInventory));
          return { obs, rev: -1 };
        }
        let snap = yield* browserCall(() => observeWithRev(p));
        if (p === page && snap.domRev < 0) {
          // An already-open page (e.g. Electron window before init script) gets the counter installed once.
          yield* ensureDomRev(p);
          const rev = yield* readDomRev(p);
          snap = { observation: snap.observation, domRev: rev };
        }
        if (p === page) {
          cachedObs =
            snap.domRev >= 0
              ? {
                  obs: snap.observation,
                  url: snap.observation.url,
                  rev: snap.domRev,
                  at: Date.now(),
                }
              : null;
        }
        return { obs: snap.observation, rev: snap.domRev };
      });

      const lookCached = Effect.fnUntraced(function* (
        p: Page,
        maxAgeMs = OBS_CACHE_TTL_MS,
      ): Effect.fn.Return<{ obs: Observation; rev: number; fromCache: boolean }, BrowserError> {
        if (
          !native &&
          p === page &&
          cachedObs &&
          cachedObs.rev >= 0 &&
          Date.now() - cachedObs.at <= maxAgeMs &&
          p.url() === cachedObs.url
        ) {
          const rev = yield* readDomRev(p);
          if (rev >= 0 && rev === cachedObs.rev)
            return { obs: cachedObs.obs, rev, fromCache: true };
        }
        const fresh = yield* lookFresh(p);
        return { ...fresh, fromCache: false };
      });

      const look = (p: Page) => Effect.map(lookFresh(p), (r) => r.obs);

      /** The app's open context menu, as reply lines: it is drawn in the video, never on screen. */
      const nativeMenu = () => {
        const menu = live.openContextMenu;
        return menu
          ? [
              'native menu open (drawn in the video, not on screen); pick with `screenplay do menu "<label>"`:',
              ...menuLines(menu.items, cfg.keys.platform),
            ]
          : [];
      };

      /** Write the view for an observation and make its numbers the current ones. */
      const showView = (obs: Observation, name: string) => {
        lastView = obs;
        // What the session redacts is hidden in its views too: they are images an agent may pass on.
        const hidden = live.redacting
          ? live.redactedRectsEffect().pipe(Effect.map((rects) => stillRects(rects, cfg)))
          : Effect.succeed([]);
        return Effect.flatMap(hidden, (rects) =>
          native
            ? captureNativeStill(native).pipe(
                Effect.flatMap((buf) =>
                  buf ? views.writeBuffer(buf, cfg.viewport, obs, name, rects) : Effect.undefined,
                ),
              )
            : views.write(context, page, obs, name, rects, !!app),
        ).pipe(
          // A view that could not be drawn (the page navigated mid-screenshot) only costs the
          // screenshot; the reply's lines still say what changed.
          Effect.catchTag("BrowserError", () => Effect.undefined),
        );
      };

      /** The view's path, and the page size it shows, so a scaled image is not mistaken for the viewport. */
      const viewLine = (file: string) => {
        // An app's window has no emulated viewport; it is the config's size, which the launch checked.
        const vp = native ? cfg.viewport : (page.viewportSize() ?? cfg.viewport);
        return `view: ${file}${vp ? ` (the ${vp.width}x${vp.height} ${native ? "window" : "page"}, scaled down)` : ""}`;
      };

      const misstep = (verb: string, message: string) => new StepError({ step: verb, message });

      /**
       * The element a number from the last view refers to. When the page has changed since, the
       * same element is found again by what it is and where it was.
       */
      const byNumber = Effect.fnUntraced(function* (
        obs: Observation,
        n: number,
        notes: string[],
      ): Effect.fn.Return<InventoryElement, StepError> {
        if (!lastView)
          return yield* misstep(
            String(n),
            `There is no view yet for number ${n} to refer to. Run \`screenplay look\` first.`,
          );
        const was = lastView.elements.find((e) => e.label === n);
        if (!was)
          return yield* misstep(
            String(n),
            `The last view has no number ${n} (it runs 1-${lastView.elements.length}). Run \`screenplay look\` for the current numbers.`,
          );
        if (obs.fingerprint === lastView.fingerprint)
          return obs.elements.find((e) => e.label === n) ?? was;
        const same = refind(obs, was);
        if (!same.length)
          return yield* misstep(
            String(n),
            `${n} was ${fmtLabeled(was, { number: false })} in the last view, and it is not on the page now. Run \`screenplay look\` for the current numbers.`,
          );
        notes.push(`the page changed since the last view; found ${n} again by its name`);
        return same[0];
      });

      const live = new Session(page, cfg, () => Date.now() - started, {
        dry: true,
        fast: true,
        rehearsal: true,
        app,
        native,
      });

      /** Load state, up to `ms`. A page still loading then is what settle goes on to check. */
      const loaded = (ms: number) =>
        native
          ? Effect.void
          : browserCall(() => page.waitForLoadState("domcontentloaded", { timeout: ms })).pipe(
              Effect.catchTag("BrowserError", () => Effect.void),
            );

      /**
       * Wait for the page to stop changing after an action, without guessing a fixed sleep: no DOM
       * mutation for a short quiet window, no animation still running, and no request in flight
       * except long-lived ones. Succeeds with false when the page was still busy at the deadline.
       */
      const settle = Effect.fnUntraced(function* (maxMs = 5000) {
        if (native) {
          yield* Effect.sleep(100);
          return true;
        }
        const deadline = Date.now() + maxMs;
        yield* loaded(maxMs);
        while (Date.now() < deadline) {
          const quiet = yield* browserCall(() =>
            page.evaluate(pageQuiet, { quiet: 150, max: Math.max(50, deadline - Date.now()) }),
          ).pipe(
            // A navigation tears the page down mid-wait; the next round waits on the new one.
            Effect.catchTag("BrowserError", () => Effect.succeed(false)),
          );
          if (!quiet) {
            yield* loaded(Math.max(1, deadline - Date.now()));
            continue;
          }
          if (!health.networkBusy()) return true;
          yield* Effect.sleep(50);
        }
        return false;
      });

      /**
       * An element a script took from a look, found again on the page now. Like a number, it is
       * journaled by the address it resolves to, never by where it was.
       */
      const byElement = Effect.fnUntraced(function* (
        obs: Observation,
        ref: ElementRef,
        verb: string,
        notes: string[],
      ): Effect.fn.Return<InventoryElement, StepError> {
        const now = refindElement(obs, ref);
        if ("missing" in now) return yield* misstep(verb, now.missing);
        if (now.moved)
          notes.push("the element moved since the script found it; found it again by its name");
        return now.found;
      });

      const resolveQuery = Effect.fnUntraced(function* (
        obs: Observation,
        query: string,
        verb: Step["verb"],
        req: DoRequest,
        notes: string[],
      ) {
        // A scenario's own target from a script is the address itself. The step finds it as the
        // recording will, so the journal keeps it as written.
        if (req.target) return { ...req.target } satisfies PlainTarget;
        // A script's element, or a bare number (a label from the last view), is one element
        // already chosen; it is not searched for by words.
        if (req.element || /^\d+$/.test(query.trim())) {
          const el = req.element
            ? yield* byElement(obs, req.element, req.verb, notes)
            : yield* byNumber(obs, Number(query), notes);
          const target = native ? nativeAddressFor(el, obs.elements) : yield* addressFor(page, el);
          notes.unshift(`matched ${fmtLabeled(el)}`);
          if (el.disabled) notes.push("warning: this element is disabled");
          if (verb === "click" && el.covered)
            notes.push(`note: ${el.covered} sits on top of it and receives the click`);
          return target;
        }
        const explicit = parseExplicit(query);
        if (explicit.target) return explicit.target;
        const pick = pickElement(obs, explicit.phrase, verb, {
          role: req.role ?? explicit.role,
          nth: req.nth,
        });
        if (!pick) {
          const near = nearest(obs, explicit.phrase);
          return yield* misstep(
            req.verb,
            [
              `Nothing on the page matches ${JSON.stringify(query)}${(req.role ?? explicit.role) ? ` with role ${req.role ?? explicit.role}` : ""}.`,
              ...(near.length
                ? [
                    "  Closest:",
                    ...near.map((e) => `    ${e.role} ${JSON.stringify(e.name.slice(0, 56))}`),
                  ]
                : []),
              formatGist(obs.url, obs),
              "  `screenplay look`, or `s.look()` in a script, lists everything on the page.",
            ]
              .filter(Boolean)
              .join("\n"),
          );
        }
        const target = native
          ? nativeAddressFor(pick.el, obs.elements)
          : yield* addressFor(page, pick.el);
        notes.push(
          `matched ${pick.el.role} ${JSON.stringify(pick.el.name.slice(0, 56))} at ${pick.el.x + Math.round(pick.el.width / 2)},${pick.el.y + Math.round(pick.el.height / 2)}`,
        );
        if (typeof target === "object" && "near" in target && target.near)
          notes.push(
            `several elements share this name; addressed by the text next to it (${JSON.stringify(target.near)}), which holds even if their order changes`,
          );
        if (pick.alternatives.length)
          notes.push(
            `also matching (pick with --nth): ${pick.alternatives
              .slice(0, 4)
              .map((e, i) => `${i + 2}: ${e.role} ${JSON.stringify(e.name.slice(0, 36))}`)
              .join("  ")}`,
          );
        if (pick.el.disabled) notes.push("warning: this element is disabled");
        if (verb === "click" && !native) {
          const cover = yield* coveredBy(page, pick.el);
          if (cover)
            notes.push(
              `note: ${cover} sits on top of it and receives the click, as it would for a person`,
            );
        }
        return target;
      });

      const buildStep = Effect.fnUntraced(function* (
        req: DoRequest,
        obs: Observation,
        notes: string[],
      ): Effect.fn.Return<Step, StepError | BrowserError> {
        const [a, b] = req.args ?? [];
        const need = (v: string | undefined, what: string) =>
          v === undefined || v === ""
            ? Effect.fail(misstep(req.verb, `screenplay do ${req.verb} needs ${what}.`))
            : Effect.succeed(v);
        const verb = req.verb;
        // Kept a String in the schema, so an unknown verb gets this sentence and not a decode error.
        if (!isDoVerb(verb))
          return yield* misstep(verb, `Unknown verb "${verb}". Verbs: ${DO_VERBS.join(" ")}.`);
        switch (verb) {
          case "goto": {
            const url = yield* need(a, "a URL or path");
            if (/^https?:/.test(url)) return { verb: "goto", url };
            if (!/^https?:/.test(page.url()))
              return yield* misstep(req.verb, "Pass a full URL: the session is not on a page yet.");
            return { verb: "goto", url: new URL(url, page.url()).href };
          }
          case "click":
          case "hover":
          case "zoom":
            return {
              verb,
              target: yield* resolveQuery(obs, yield* need(a, "a target"), verb, req, notes),
            };
          case "scroll-to":
            return {
              verb: "scrollTo",
              target: yield* resolveQuery(obs, yield* need(a, "a target"), "scrollTo", req, notes),
            };
          case "type":
            if (b === undefined)
              return { verb: "type", target: null, text: yield* need(a, "text") };
            return {
              verb: "type",
              target: yield* resolveQuery(obs, a, "type", req, notes),
              text: b,
            };
          case "press":
            return { verb: "press", key: yield* need(a, "a key, e.g. Enter or Control+K") };
          case "scroll":
            return { verb: "scroll", dy: Number(yield* need(a, "a pixel delta, e.g. 600")) };
          case "wait":
            return { verb: "wait", ms: Number(yield* need(a, "milliseconds")) };
          case "zoom-out":
            return { verb: "zoomOut" };
          case "spotlight":
            return {
              verb: "spotlight",
              target: yield* resolveQuery(obs, yield* need(a, "a target"), "zoom", req, notes),
            };
          case "spotlight-off":
            return { verb: "spotlightOff" };
          case "redact":
            return {
              verb: "redact",
              target: yield* resolveQuery(
                obs,
                yield* need(a, "a target, e.g. css=.customer-name or text=Acme"),
                "zoom",
                req,
                notes,
              ),
            };
          case "unredact":
            return a === undefined || a === ""
              ? { verb: "unredact" }
              : { verb: "unredact", target: yield* resolveQuery(obs, a, "zoom", req, notes) };
          case "callout": {
            const target = yield* resolveQuery(obs, yield* need(a, "a target"), "zoom", req, notes);
            return { verb: "callout", target, text: yield* need(b, "the label's text") };
          }
          case "callout-off":
            return a === undefined || a === ""
              ? { verb: "calloutOff" }
              : { verb: "calloutOff", target: yield* resolveQuery(obs, a, "zoom", req, notes) };
          case "caption":
            // No text clears the caption on screen.
            return { verb: "caption", text: a === undefined || a === "" ? null : a };
          case "say":
            return { verb: "say", text: yield* need(a, "the words to speak") };
          case "sound":
            return { verb: "sound", file: yield* need(a, "a sound file") };
          case "mark": {
            const name = yield* need(a, "a name");
            // The recording's bounds inside a time-lapse would split it between two phases.
            if (openGroup && /^(setup|start)$/i.test(name))
              return yield* misstep(
                verb,
                `mark ${name} cannot go inside #${openGroup.id} ${openGroup.code}. \`screenplay do end\` closes it first.`,
              );
            return { verb: "mark", name };
          }
          case "wait-url":
            return {
              verb: "waitUrl",
              pattern: yield* need(a, "a URL pattern (regular expression)"),
              timeout: req.timeout,
            };
          case "dblclick":
            return {
              verb,
              target: yield* resolveQuery(obs, yield* need(a, "a target"), verb, req, notes),
            };
          case "right-click":
            return {
              verb: "rightClick",
              target: yield* resolveQuery(obs, yield* need(a, "a target"), "click", req, notes),
            };
          case "menu": {
            if (!app && !native)
              return yield* misstep(
                verb,
                "menu picks from a desktop app's native menus, and this session runs a browser. Start one on an app: `screenplay session start --app <path>`.",
              );
            // Each arg is a label, or one arg holds them all: "File > Save".
            const labels = (req.args ?? []).flatMap((x) => parseMenuLabels(x));
            if (!labels.length)
              return yield* misstep(
                verb,
                'screenplay do menu needs the item\'s labels, such as "File > Save", or "Copy" in an open context menu.',
              );
            return { verb: "menu", labels };
          }
          case "set-value": {
            const target = yield* resolveQuery(obs, yield* need(a, "a target"), "type", req, notes);
            return { verb: "setValue", target, value: yield* need(b, "a value") };
          }
          case "select-all":
            return {
              verb: "selectAll",
              target: yield* resolveQuery(
                obs,
                yield* need(a, "a text field target"),
                "type",
                req,
                notes,
              ),
            };
          case "set-range": {
            const target = yield* resolveQuery(
              obs,
              yield* need(a, "a slider target"),
              "zoom",
              req,
              notes,
            );
            const raw = yield* need(b, "a number");
            const value = Number(raw);
            if (!Number.isFinite(value))
              return yield* misstep(
                verb,
                `set-range value must be a number, got ${JSON.stringify(raw)}.`,
              );
            return { verb: "setRange", target, value };
          }
          case "increment":
            return {
              verb: "increment",
              target: yield* resolveQuery(
                obs,
                yield* need(a, "a slider or stepper target"),
                "zoom",
                req,
                notes,
              ),
            };
          case "decrement":
            return {
              verb: "decrement",
              target: yield* resolveQuery(
                obs,
                yield* need(a, "a slider or stepper target"),
                "zoom",
                req,
                notes,
              ),
            };
          case "drag": {
            const from = yield* resolveQuery(
              obs,
              yield* need(a, "where the drag starts"),
              "drag",
              req,
              notes,
            );
            const end = {
              ...req,
              element: req.toElement,
              target: req.toTarget,
              role: undefined,
              nth: undefined,
            };
            return {
              verb: "drag",
              from,
              to: yield* resolveQuery(
                obs,
                yield* need(b, "where the drag ends"),
                "drag",
                end,
                notes,
              ),
            };
          }
          case "select": {
            const target = yield* resolveQuery(
              obs,
              yield* need(a, "a select"),
              "select",
              req,
              notes,
            );
            return {
              verb: "select",
              target,
              option:
                req.option ??
                optionOf(
                  yield* need(b, "the option: its value or label, or label=…, value=…, index=N"),
                ),
            };
          }
          case "upload": {
            // The client sends absolute paths; one that is not is read from where the session started.
            const files = (req.args ?? []).slice(1).map((f) => resolve(f));
            if (!files.length)
              return yield* misstep(
                verb,
                "screenplay do upload needs a target, then one or more files.",
              );
            const missing = files.filter((f) => !existsSync(f));
            if (missing.length) return yield* misstep(verb, `No file at ${missing.join(", ")}.`);
            return {
              verb: "upload",
              target: yield* resolveQuery(obs, yield* need(a, "a target"), "upload", req, notes),
              files,
            };
          }
          case "lapse":
          case "trim": {
            if (openGroup)
              return yield* misstep(
                verb,
                `#${openGroup.id} ${openGroup.code} is still open, and groups do not nest. \`screenplay do end\` closes it.`,
              );
            if (verb === "trim") return { verb: "trim" };
            const factor = Number(yield* need(a, "how many times faster, e.g. 8"));
            if (!Number.isFinite(factor) || factor <= 1)
              return yield* misstep(
                verb,
                `lapse takes a factor above 1, such as 8: the waits inside play that many times faster. Not ${JSON.stringify(a)}.`,
              );
            return { verb: "lapse", factor };
          }
          case "end":
            // doCommand answers `end` itself; it is not a step.
            return yield* misstep(verb, "end closes a lapse or a trim, and is not a step.");
          case "wait-for": {
            // The thing being waited for is usually not on the page yet, so it cannot be picked
            // from the current elements. Treat a bare phrase as visible text.
            const q = yield* need(a, "text or a target");
            const explicit = parseExplicit(q);
            const target: PlainTarget = req.target
              ? { ...req.target }
              : (explicit.target ??
                (explicit.role
                  ? { role: explicit.role, name: explicit.phrase, exact: false }
                  : { text: q, exact: false }));
            return { verb: "waitFor", target, gone: req.gone, timeout: req.timeout };
          }
          default:
            // Every verb in DO_VERBS has its case, so this does not compile when one is missing.
            return absurd(verb);
        }
      });

      // A command that runs out of time is interrupted where it is, so it acts no further: it does
      // not write the journal or replace the view the next command's numbers refer to.
      const doCommand = Effect.fn("SessionDaemon.do")(function* (req: DoRequest) {
        if (health.crashed())
          return {
            ok: false,
            lines: ["The page crashed earlier. Run `screenplay session stop` and start again."],
          } satisfies Reply;
        if (req.verb === "end") return endGroup();
        let notes: string[] = [];
        const initial = yield* lookCached(page, DO_OBS_CACHE_TTL_MS);
        let before = initial.obs;
        const step = yield* buildStep(req, before, notes).pipe(
          Effect.catchTag("StepError", (err) => {
            if (!initial.fromCache) return Effect.fail(err);
            notes = [];
            return Effect.flatMap(lookFresh(page), (fresh) => {
              before = fresh.obs;
              return buildStep(req, before, notes);
            });
          }),
        );
        const code = stepToCode(step);
        const entry: JournalEntry = {
          id: (journal.at(-1)?.id ?? 0) + 1,
          step,
          code,
          urlBefore: before.url,
          urlAfter: before.url,
          stateBefore: before.fingerprint,
          stateAfter: before.fingerprint,
          ok: false,
        };

        // A page the session loads starts at the time a take's does, however long the session has run.
        if (step.verb === "goto") yield* restartCleanClock(page, cfg);
        const camera = isCameraStep(step);
        if (!camera) invalidateObsCache();
        const t0 = Date.now();
        const ran = yield* Effect.result(runStep(live, step));
        const failure = Result.isFailure(ran) ? ran.failure.message : undefined;
        for (const n of live.drainNotes()) notes.push(`warning: ${n}`);
        const zoomed =
          step.verb === "zoom" && !failure
            ? [...live.events].reverse().find((e) => e.type === "zoom")
            : undefined;
        if (zoomed?.type === "zoom")
          notes.push(
            `camera: x${zoomed.target.scale.toFixed(2)} centred on ${Math.round(zoomed.target.cx)},${Math.round(zoomed.target.cy)}`,
          );
        const skipSettle = camera || req.settle === false;
        let settled = skipSettle ? true : yield* settle();
        let { obs: after, rev: afterRev } = camera
          ? yield* lookCached(page)
          : yield* lookFresh(page);
        // A click or key whose effect is late (a slow client-side navigation) looks like nothing
        // happened. Give it a short window before saying so, checking the cheap DOM revision counter
        // before running a full observe() walk on each tick.
        // Focus moving to the clicked button changes the fingerprint but nothing the viewer sees, so
        // this asks whether anything visible changed.
        const unchanged = () =>
          after.fingerprint === before.fingerprint || !diffObservations(before, after).length;
        if (
          !skipSettle &&
          !failure &&
          (step.verb === "click" || step.verb === "press") &&
          unchanged()
        ) {
          const until = Date.now() + 900;
          let pollRev = afterRev;
          let pollUrl = after.url;
          let observedLastTick = false;
          while (Date.now() < until && unchanged()) {
            observedLastTick = false;
            yield* Effect.sleep(100);
            if (!native && pollRev >= 0) {
              const currentUrl = page.url();
              const currentRev = yield* readDomRev(page);
              if (currentUrl === pollUrl && currentRev === pollRev) continue;
              pollUrl = currentUrl;
              pollRev = currentRev;
            }
            const polled = yield* lookFresh(page);
            after = polled.obs;
            afterRev = polled.rev;
            observedLastTick = true;
          }
          // Always perform a final fresh observation before declaring an action unchanged, so
          // CSS-only or closed-shadow changes are never missed solely based on __spDomRev.
          if (unchanged() && !observedLastTick) {
            const finalLook = yield* lookFresh(page);
            after = finalLook.obs;
            afterRev = finalLook.rev;
          }
          if (!unchanged()) {
            settled = yield* settle();
            const refreshed = yield* lookFresh(page);
            after = refreshed.obs;
            afterRev = refreshed.rev;
          }
        }
        entry.ok = !failure;
        entry.urlAfter = after.url;
        entry.stateAfter = after.fingerprint;
        if (opensGroup(step)) {
          if (!failure) openGroup = entry;
          notes.push(
            `the steps that follow go inside it until \`screenplay do end\`. In the video their waits ${step.verb === "lapse" ? `play ${step.factor}x faster` : "are shortened to idleTrim.keep"}`,
          );
        } else if (openGroup) {
          // A step joins the group, and takes the decision made on it so far.
          entry.group = { id: openGroup.id, open: openGroup.code };
          if (openGroup.drop || openGroup.keep || openGroup.setup)
            Object.assign(entry, {
              drop: openGroup.drop,
              keep: openGroup.keep,
              setup: openGroup.setup,
            });
        }
        journal.push(entry);
        saveJournal();
        yield* sessionFile.publish();

        const lines: string[] = [];
        lines.push(`${failure ? "✗" : "✓"} #${entry.id} ${code}`);
        for (const n of notes) lines.push(`  ${n}`);
        if (failure) lines.push(...failure.split("\n").map((l) => `  ${l}`));
        const menuOpen = nativeMenu();
        lines.push(...menuOpen);
        let view: string | undefined;
        if (!camera) {
          const waited = step.verb === "waitFor" || step.verb === "waitUrl";
          if (waited && !failure) lines.push(`met after ${((Date.now() - t0) / 1000).toFixed(1)}s`);
          const newPage = before.url.split(/[?#]/)[0] !== after.url.split(/[?#]/)[0];
          const dialogOpened = !!after.dialog && after.dialog.name !== before.dialog?.name;
          if (newPage || dialogOpened) {
            // A new page or a dialog is a new view: show all of it, numbered, instead of a diff.
            if (newPage) lines.push(`url: ${pathOf(before.url)} -> ${pathOf(after.url)}`);
            lines.push(...formatObservation(after));
          } else {
            const diff = diffObservations(before, after);
            if (diff.length) lines.push(...diff);
            else if (!failure && !waited && !menuOpen.length)
              lines.push(
                step.verb === "click" || step.verb === "press"
                  ? "no visible change: the page is in the same state as before (wrong element, or nothing to do?)"
                  : "no visible change",
              );
          }
          if (!settled)
            lines.push(
              "the page was still changing after 5s; `screenplay look` again, or `screenplay do wait-for <text>`",
            );
          if (req.view === false) {
            // Keep element numbering aligned with the latest state even when screenshot is skipped.
            lastView = after;
          } else {
            view = yield* showView(after, `step${entry.id}`);
            if (view) lines.push(viewLine(view));
          }
        }
        if (entry.detour && !failure && !camera && journal.length > 1)
          lines.push(
            "(journal: back at an earlier state, so the steps since then are marked as a detour)",
          );
        lines.push(...health.drain());
        return { ok: !failure, lines, view } satisfies Reply;
      });

      /** `end`: the steps from here on are outside the open lapse or trim. */
      const endGroup = (): Reply => {
        if (!openGroup)
          return {
            ok: false,
            lines: [
              "✗ No lapse or trim is open. `screenplay do lapse 8` or `screenplay do trim` opens one.",
            ],
          };
        const group = openGroup;
        openGroup = undefined;
        const inside = journal.filter((e) => e.group?.id === group.id && e.ok).length;
        return {
          ok: true,
          lines: [
            `✓ }); ends #${group.id} ${group.code.replace(/async \(\) => \{$/, "…)")}, with ${inside} step${inside === 1 ? "" : "s"} inside`,
          ],
        };
      };

      const lookCommand = Effect.fn("SessionDaemon.look")(function* (req: LookRequest) {
        const { obs } = yield* lookCached(page);
        if (req.view === false) {
          // The numbers the caller now holds are this observation's, drawn or not.
          lastView = obs;
          return {
            ok: true,
            lines: formatObservation(obs, req),
            page: pageData(obs, req),
          } satisfies LookReply;
        }
        const view = yield* showView(obs, "look");
        return {
          ok: true,
          lines: [
            ...formatObservation(obs, req),
            ...nativeMenu(),
            ...(view ? [viewLine(view)] : []),
            ...health.drain(),
          ],
          view,
          page: pageData(obs, req),
        } satisfies LookReply;
      });

      const journalCommand = (req: JournalRequest) =>
        Effect.sync(() => {
          if (req.action === "clear") {
            journal = [];
            openGroup = undefined;
          } else if (req.action) {
            const ids = new Set(req.ids ?? []);
            // A decision on a lapse or trim is a decision on every step inside it. One on a step inside
            // is that step's alone, and the group is still written around the others.
            for (const e of journal) if (e.group && ids.has(e.group.id)) ids.add(e.id);
            const missing = [...ids].filter((id) => !journal.some((e) => e.id === id));
            if (missing.length)
              return {
                ok: false,
                lines: [`No journal step ${missing.map((m) => `#${m}`).join(", ")}.`],
              } satisfies Reply;
            for (const e of journal) {
              if (!ids.has(e.id)) continue;
              e.keep = req.action === "keep";
              e.drop = req.action === "drop";
              e.setup = req.action === "setup";
            }
          }
          saveJournal();
          const lines = formatJournal(journal);
          return {
            ok: true,
            lines: lines.length
              ? lines
              : ["The journal is empty. Steps taken with `screenplay do` land here."],
            entries: journalLines(journal),
          } satisfies JournalReply;
        }).pipe(Effect.withSpan("SessionDaemon.journal"));

      /**
       * Replay the kept steps in a fresh tab of the same logged-in browser. An app's are replayed in a
       * fresh copy of the app, as a take starts from one; it quits once the replay is done.
       */
      const verify = Effect.fnUntraced(function* (startAt: string, entries: JournalEntry[]) {
        const fresh = app
          ? yield* Effect.flatMap(
              Effect.promise(() => import("../electron/launch.js")),
              ({ acquireApp }) =>
                acquireApp(cfg, cfg.viewport, () => {}, {
                  prepare: (c) => applyClean(c, cfg),
                }),
            ).pipe(
              // The session started from this config, so it can't fail it now; if it does, it says why.
              Effect.catchTag("ConfigError", (e) =>
                Effect.fail(new BrowserError({ message: e.message, cause: e })),
              ),
              Effect.map((open) => ({ tab: open.page, app: open.app })),
            )
          : undefined;
        // The tab closes however the replay ends, including when it runs out of time.
        const tab =
          fresh?.tab ??
          (yield* Effect.acquireRelease(
            browserCall(() => context.newPage()),
            (tab) =>
              browserCall(() => tab.close()).pipe(
                // A replay tab that will not close went with its browser.
                Effect.catchTag("BrowserError", () => Effect.void),
              ),
          ));
        health.watch(tab);
        const t0 = Date.now();
        const s = new Session(tab, cfg, () => Date.now() - t0, {
          dry: true,
          fast: true,
          app: fresh?.app,
        });
        if (!fresh) {
          yield* applyClean(tab, cfg);
          yield* browserCall(() => tab.goto(startAt, { waitUntil: "domcontentloaded" }));
        }
        yield* browserCall(() => s.ready());
        for (const e of entries) {
          const urlWas = tab.url();
          const ran = yield* Effect.result(runStep(s, e.step));
          if (Result.isFailure(ran)) {
            const g = yield* look(tab).pipe(
              // The gist only helps place the failure; a tab with nothing to observe has none.
              Effect.catchTag("BrowserError", () => Effect.succeed(null)),
            );
            return [
              `✗ verify failed at #${e.id} ${e.code}`,
              ...ran.failure.message.split("\n").map((l) => `  ${l}`),
              ...(g ? [formatGist(g.url, g)] : []),
              "  A kept step probably depends on a dropped one (`screenplay journal keep <id>`), or the rehearsal changed server state (a name now taken, an item already created).",
            ];
          }
          if (!isCameraStep(e.step)) {
            if (tab.url() !== urlWas)
              yield* browserCall(() => s.ready()).pipe(
                // A page that never gets ready fails the next step, which says what it could not find.
                Effect.catchTag("BrowserError", () => Effect.void),
              );
            else
              yield* browserCall(() => tab.evaluate(pageQuiet, { quiet: 40, max: 150 })).pipe(
                Effect.catchTag("BrowserError", () => Effect.sleep(50)),
              );
          }
        }
        return [
          `✓ verified: ${entries.length} steps replay cleanly from ${app ? `a fresh copy of ${app.binary.name}` : pathOf(startAt)} (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
        ];
      }, Effect.scoped);

      const exportCommand = Effect.fn("SessionDaemon.export")(function* (req: ExportRequest) {
        saveJournal();
        const kept = keptEntries(journal);
        // A take can be only captions, spotlights and waits over the page it starts on. A beat's
        // mark on its own is only a comment in the file.
        if (!kept.record.some((e) => e.step.verb !== "mark"))
          return {
            ok: false,
            lines: [
              "Nothing to export: no recorded steps. `screenplay journal` shows where each step landed.",
            ],
          } satisfies Reply;
        const all = [...kept.setup, ...kept.record];
        // With no step that acts on the page, the take starts where its first overlay was drawn.
        const first = all.find((e) => !isCameraStep(e.step)) ?? all[0];
        // A leading goto is the start URL itself.
        const startAt = first.step.verb === "goto" ? first.step.url : first.urlBefore;
        const setupSteps = kept.setup.filter((e) => e !== first || first.step.verb !== "goto");
        const body = kept.record.filter((e) => e !== first || first.step.verb !== "goto");
        const lines: string[] = [];
        let ok = true;
        if (req.verify !== false) {
          if (native) {
            lines.push(
              `✓ native app scenario ready (native background mode attaches to an open window rather than launching a fresh copy; run \`screenplay dry-run ${relative(process.cwd(), resolve(req.file))}\` to verify)`,
            );
          } else {
            const v = yield* verify(startAt, [...setupSteps, ...body]);
            ok = v[0].startsWith("✓");
            lines.push(...v);
          }
        }
        const file = resolve(req.file);
        const from = req.from ?? setupFile;
        let importFrom: string | undefined;
        let hasSetup = false;
        if (from && existsSync(from)) {
          const rel = relative(dirname(file), resolve(from));
          importFrom = (rel.startsWith(".") ? rel : `./${rel}`).replace(/\.ts$/, ".js");
          hasSetup = /setup\s*:/.test(readFileSync(from, "utf8"));
        }
        // An upload's files are written relative to the scenario, which reads them from its own folder.
        const relocated = (entries: JournalEntry[]) =>
          entries.map((e) =>
            e.step.verb === "upload"
              ? { ...e, code: stepToCode(e.step, { dir: dirname(file) }) }
              : e,
          );
        const block = stepsBlock(setupSteps.at(-1)?.urlAfter ?? startAt, relocated(body));
        const setupBlock = setupSteps.length
          ? stepsBlock(startAt, relocated(setupSteps), "setup")
          : undefined;
        const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
        let updated = false;
        let out: string | undefined;
        if (existing.trim()) {
          // Look before overwriting: only the steps block is ours to replace. With `force`, a
          // hand-edited block inside markers is cleanly replaced while preserving surrounding code.
          const merged = replaceStepsBlock(existing, block, "steps", { force: req.force });
          if (merged.source) {
            out = merged.source;
            if (setupBlock) {
              const withSetup = replaceStepsBlock(out, setupBlock, "setup", { force: req.force });
              if (!withSetup.source)
                return {
                  ok: false,
                  lines: [
                    ...lines,
                    `✗ Did not write ${relative(process.cwd(), file)}: ${withSetup.refused}.`,
                  ],
                } satisfies Reply;
              out = withSetup.source;
            }
            updated = true;
            if (!existing.includes(JSON.stringify(startAt)))
              lines.push(
                `note: the path now starts at ${pathOf(startAt)}, but the file's own goto was left as it is. Check it.`,
              );
          } else if (!req.force) {
            return {
              ok: false,
              lines: [
                ...lines,
                `✗ Did not write ${relative(process.cwd(), file)}: ${merged.refused}.`,
                "  Export to a new file name, or pass --force to overwrite the whole file.",
              ],
            } satisfies Reply;
          }
        }
        if (out === undefined) {
          if (req.force && from && resolve(from) === file)
            return {
              ok: false,
              lines: [
                ...lines,
                `✗ ${relative(process.cwd(), file)} holds the login this session uses; --force would delete it. Add the two steps markers to it instead, or export to a new file.`,
              ],
            } satisfies Reply;
          out = exportScenario({
            name: req.name ?? "recording",
            startUrl: startAt,
            block,
            setupBlock,
            importFrom,
            hasSetup,
            pkg: req.pkg,
            viewport: cfg.viewport,
            app: cfg.app,
          });
        }
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, out);
        lines.push(
          `${updated ? "Updated the steps block in" : ok ? "Wrote" : "Wrote (unverified path)"} ${relative(process.cwd(), file)}: ${setupSteps.length ? `${setupSteps.length} setup + ` : ""}${body.length} recorded steps from ${pathOf(startAt)}`,
        );
        lines.push(`Next: screenplay record ${relative(process.cwd(), file)}`);
        return {
          ok,
          lines,
          written: {
            file,
            setup: setupSteps.length,
            steps: body.length,
            verified: ok && req.verify !== false,
          },
        } satisfies ExportReply;
      });

      /**
       * One at a time, within its budget. Whatever else stops it short is its reply, as `✗` and the
       * reason. Running out of time interrupts it, and the queue answers that.
       */
      const queued = (
        what: string,
        budgetMs: number,
        command: Effect.Effect<Reply, BrowserError | StepError>,
      ) => {
        const failed = (message: string) =>
          Effect.succeed<Reply>({ ok: false, lines: [`✗ ${message}`, ...health.drain()] });
        return queue.run(
          what,
          budgetMs,
          command.pipe(
            Effect.catch((e) => failed(e.message)),
            Effect.catchDefect((defect) => failed(messageOf(defect))),
          ),
        );
      };

      // -------------------------------------------------------------------------
      // Capture: screencasts of record tabs, by id. `screenplay record` drives a tab of this browser
      // over its own connection and asks for the capture here, where frames come over the pipe.
      // -------------------------------------------------------------------------

      const captures = new Map<string, FrameCapture>();
      let captureIds = 0;
      // A take still recording when the daemon stops keeps the frames written so far.
      yield* Effect.addFinalizer(() =>
        Effect.forEach(captures.values(), (cap) =>
          browserCall(() => cap.stop()).pipe(
            // The browser closes next anyway, which ends any screencast that will not stop.
            Effect.catchTag("BrowserError", () => Effect.void),
          ),
        ),
      );

      const captureOf = (id: string) => {
        const cap = captures.get(id);
        return cap
          ? Effect.succeed(cap)
          : Effect.fail(new BrowserError({ message: `No capture ${id}.` }));
      };

      return SessionRpcs.of({
        Health: () => Effect.succeed({ ok: true }),
        Shutdown: () =>
          Effect.sync(() => {
            // On Windows process.kill(SIGTERM) terminates Node without running finalizers.
            // Answer first, then use the runtime's own signal listener to release every scope.
            setTimeout(() => process.emit("SIGTERM"), 100).unref();
          }),
        Do: (req) => queued(req.verb, budgetOf(req), doCommand(req)),
        Mark: (req) =>
          queued(
            "mark",
            budgetOf(req),
            doCommand({ verb: "mark", args: [req.name], budget: req.budget }),
          ),
        Look: (req) => queued("look", budgetOf(req), lookCommand(req)),
        Journal: (req) => queued("journal", budgetOf(req), journalCommand(req)),
        Export: (req) => queued("export", budgetOf(req), exportCommand(req)),
        // Capture runs beside commands: a take records while `do` and `look` stay usable.
        CaptureStart: Effect.fnUntraced(function* (req) {
          // The take made the tab over its own connection, so this one may not have listed it yet.
          const tab = yield* tabOfTarget(context, req.target);
          if (!tab)
            return yield* new BrowserError({
              message: `No tab ${req.target} in the session browser.`,
            });
          const cap = new FrameCapture(tab, req.dir, req.cfg ?? cfg.capture);
          yield* browserCall(() => cap.start());
          const id = String(++captureIds);
          captures.set(id, cap);
          const services = yield* Effect.context();
          // A take that dies without stopping still closes its tab, which ends the capture.
          tab.once("close", () => {
            captures.delete(id);
            Effect.runForkWith(services)(
              browserCall(() => cap.stop()).pipe(
                // Its tab is gone, and the screencast with it; there is nothing left to stop.
                Effect.catchTag("BrowserError", () => Effect.void),
              ),
            );
          });
          return { id, origin: cap.originTime };
        }),
        CaptureSetWriting: (req) =>
          Effect.map(captureOf(req.id), (cap) => {
            cap.setWriting(req.on);
          }),
        CaptureActivity: (req) =>
          Effect.map(captureOf(req.id), (cap) => ({
            lastFrameWallMs: cap.lastFrameWallMs,
          })),
        CaptureWritten: (req) =>
          Effect.map(captureOf(req.id), (cap) => ({ frames: cap.written() })),
        CaptureStop: (req) =>
          Effect.gen(function* () {
            const cap = yield* captureOf(req.id);
            captures.delete(req.id);
            const frames = yield* browserCall(() => cap.stop());
            return { frames, frameSize: cap.frameSize };
          }),
      });
    }),
  );

// ---------------------------------------------------------------------------
// Login setup, once the commands are served
// ---------------------------------------------------------------------------

const SetupLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const { cfg, context, page, native } = yield* DaemonBrowser;
    const sessionFile = yield* SessionFile;
    yield* sessionFile.publish();
    if (native) {
      process.stdout.write(`session ready on native://${native.label}\n`);
      yield* sessionFile.publish({ ready: true });
      return;
    }
    const reason = (e: { readonly message: string }) => Effect.succeed(e.message.split("\n")[0]);
    const loginError = yield* Effect.gen(function* () {
      // A persistent context takes no storageState option, so the file is loaded before the login
      // setup. Playwright replaces the profile's cookies, and the storage of each origin in the file.
      const state = cfg.browser.storageState;
      if (state) yield* browserCall(() => context.setStorageState(state as PlaywrightStorageState));
      if (setupFile) {
        // A scenario with no explore.setup gives the session its browser config and nothing to log in with.
        const setup = yield* loadSessionSetup(setupFile);
        if (setup)
          yield* Effect.tryPromise({
            try: () => setup(page),
            catch: (cause) =>
              new StepError({
                step: "explore.setup",
                message: `explore.setup in ${relative(process.cwd(), setupFile)} threw: ${messageOf(cause)}`,
                cause,
              }),
          });
      }
    }).pipe(
      Effect.as(undefined),
      // A failed login still leaves a usable browser. The session file says why, and `record`
      // declines the session for it.
      Effect.catch(reason),
    );
    // Opened after a failed login too. The start already says the login failed, and the page the
    // setup stopped on, often about:blank, is not the one anybody asked for.
    const urlError = startUrl
      ? yield* browserCall(() => page.goto(startUrl, { waitUntil: "domcontentloaded" })).pipe(
          Effect.as(undefined),
          // A page that does not open fails the start the way a failed login does, as it always has,
          // so a session never looks started on a page it did not open.
          Effect.catch(reason),
        )
      : undefined;
    const setupError = loginError ?? urlError;
    if (setupError) process.stderr.write(`session setup failed: ${setupError}\n`);
    else process.stdout.write(`session ready on ${page.url()}\n`);
    yield* sessionFile.publish({ ready: true, setupError });
  }),
);

// Each layer is built after the one it is provided with, and released before it.
const DaemonLive = SetupLive.pipe(
  Layer.provide(
    layerServe.pipe(
      Layer.provideMerge(makeCommandsLive()),
      Layer.provideMerge(QueueLive),
      Layer.provideMerge(SessionFile.layer),
      Layer.provideMerge(layerHttp),
      Layer.provideMerge(Layer.mergeAll(PageHealth.layer, Views.layer(port))),
      Layer.provideMerge(DaemonBrowser.layer),
    ),
  ),
);

const isMainEntry = () => {
  if (process.env.SCREENPLAY_SESSION_DAEMON === "1") return true;
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
};

// Stay up until interrupted. Nobody reads this process's output: a failure to start is in the
// session file, and the exit code says the rest.
if (isMainEntry()) NodeRuntime.runMain(Layer.launch(DaemonLive), { disableErrorReporting: true });
