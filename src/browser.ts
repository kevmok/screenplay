import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
} from "playwright";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { Effect, Option, Queue, Scope } from "effect";
import { BrowserError, ConfigError, messageOf } from "./errors.js";
import { PlaywrightSignals } from "./signals.js";
import type { BrowserConfig, ViewportConfig } from "./types.js";

/** A Playwright call. Its rejection becomes a `BrowserError` carrying Playwright's own message. */
export const tryBrowser = <A>(f: () => Promise<A>): Effect.Effect<A, BrowserError> =>
  Effect.tryPromise({
    try: f,
    catch: (cause) => new BrowserError({ message: messageOf(cause), cause }),
  });

/** The Chromium to run instead of Playwright's own: `browser.executablePath`, or SCREENPLAY_CHROMIUM_PATH. */
export const executablePath = Effect.fnUntraced(function* (
  cfg: BrowserConfig,
): Effect.fn.Return<string | undefined, BrowserError> {
  const p = cfg.executablePath ?? process.env.SCREENPLAY_CHROMIUM_PATH;
  if (!p) return undefined;
  if (!existsSync(p))
    return yield* new BrowserError({ message: `Chromium executable not found at ${p}` });
  return p;
});

/** {@link executablePath} for code outside Effect. Throws the `BrowserError`. */
export const resolveExecutablePath = (cfg: BrowserConfig): string | undefined =>
  Effect.runSync(executablePath(cfg));

/** Make sure the Playwright-managed Chromium exists, downloading it if needed. */
export const installChromium = Effect.fnUntraced(function* (
  cfg: BrowserConfig,
  log: (s: string) => void = () => {},
): Effect.fn.Return<void, BrowserError> {
  if (yield* executablePath(cfg)) return;
  const managed = chromium.executablePath();
  if (managed && existsSync(managed)) return;
  log("Chromium not found, downloading via Playwright (one time)...");
  // Synchronous, with Playwright's progress on the terminal: it happens once, and
  // `ensureChromium` stays synchronous for the callers that check before they spawn.
  const res = spawnSync(process.execPath, [playwrightCli(), "install", "chromium"], {
    stdio: "inherit",
  });
  if (res.status !== 0)
    return yield* new BrowserError({
      message:
        "Failed to install Chromium. Run `npx playwright install chromium` manually or set browser.executablePath.",
    });
});

/** {@link installChromium} for code outside Effect. Throws the `BrowserError`. */
export function ensureChromium(cfg: BrowserConfig, log: (s: string) => void = () => {}) {
  Effect.runSync(installChromium(cfg, log));
}

const require = createRequire(import.meta.url);

/** Playwright's own CLI. Its package exports do not include "./cli", so find it next to package.json. */
export function playwrightCli(): string {
  return join(dirname(require.resolve("playwright/package.json")), "cli.js");
}

/**
 * Chromium flags for capture at full resolution and frame rate.
 *
 * Emulating a device scale factor changes what the page sees (devicePixelRatio), but the
 * headless screencast still arrives at CSS-pixel size: a 2x recording was captured at 1x and
 * upscaled when zoomed. Forcing the scale on the browser makes the frames real device pixels.
 *
 * Four times the pixels is too much for headless Chromium's software compositor, which drops a
 * 1080p@2x scroll to about 40 fps. On macOS the GPU (Metal, through ANGLE) holds it at 60.
 * Elsewhere there may be no GPU, so software stays; a Linux box with one can pass its own flags.
 */
export function captureArgs(deviceScaleFactor: number, extra: string[] = []): string[] {
  const has = (flag: string) => extra.some((a) => a.startsWith(flag));
  const out: string[] = [];
  if (!has("--force-device-scale-factor"))
    out.push(`--force-device-scale-factor=${deviceScaleFactor}`);
  if (
    process.platform === "darwin" &&
    !has("--use-angle") &&
    !has("--use-gl") &&
    !has("--disable-gpu")
  )
    out.push("--use-angle=metal", "--enable-gpu");
  return out;
}

/** Keeps target=_blank links and window.open in the recorded tab. */
export const SAME_TAB_SCRIPT = `document.addEventListener('click', (e) => {
    const a = e.target && e.target.closest ? e.target.closest('a[target="_blank"]') : null;
    if (a) a.target = '_self';
  }, true); window.open = (u) => { if (u) location.href = String(u); return window; };`;

/**
 * Scenario files are compiled by tsx, whose esbuild settings wrap every named function in
 * a `__name()` call. A function passed to `page.evaluate` is serialized without that
 * helper, so the page needs its own copy or the call throws `__name is not defined`.
 */
export const NAME_HELPER_SCRIPT = `globalThis.__name ??= (fn) => fn;`;

/** A browser to run in: one launched for the run, or a connection to the session's. */
export interface OpenBrowser {
  browser?: Browser;
  context: BrowserContext;
  /** The tab to use, when it is not simply the context's first page. */
  page?: Page;
}

/** What Playwright takes as a storage state: a file's path or the state itself. */
export type PlaywrightStorageState = NonNullable<BrowserContextOptions["storageState"]>;

/**
 * The storage state to load: a file, resolved from the folder screenplay was run in, or the state
 * given as an object. A missing file stops the run: going on without it would rehearse or record
 * the app logged out.
 */
export const resolveStorageState = Effect.fnUntraced(function* (
  cfg: BrowserConfig,
): Effect.fn.Return<PlaywrightStorageState | undefined, ConfigError> {
  const state = cfg.storageState;
  if (!state) return undefined;
  // Its cookies and origins were not checked; Playwright says what is wrong with them.
  if (typeof state !== "string") return state as PlaywrightStorageState;
  const file = resolve(state);
  if (!existsSync(file))
    return yield* new ConfigError({
      message: `Storage state file not found at ${file}. Save a login with \`screenplay login --url <app> -o ${state}\`, or point browser.storageState at an existing file.`,
      path: "browser.storageState",
    });
  return file;
});

/**
 * How long a browser, context or tab has to close. Closing takes well under a second; one that has
 * not closed in 2s has stopped answering, and the run waiting on it could not end, Ctrl-C included.
 * A browser we launched is then left to the process's exit, where Playwright kills the browsers it
 * launched. The session's browser is the daemon's, and stays.
 */
const RELEASE_MS = 2_000;

/** A close that gives up after {@link RELEASE_MS}. Succeeds with whether it closed in time. */
const closeWithin = (close: () => Promise<void>) =>
  Effect.promise(close).pipe(Effect.timeoutOption(RELEASE_MS), Effect.map(Option.isSome));

const prepareContext = (context: BrowserContext, cfg: BrowserConfig) =>
  tryBrowser(async () => {
    context.setDefaultTimeout(cfg.timeout);
    await context.addInitScript(NAME_HELPER_SCRIPT);
    if (cfg.sameTabLinks) await context.addInitScript(SAME_TAB_SCRIPT);
  });

/** Chromium launched for one run. Closing the scope closes it. */
export const acquireBrowser = Effect.fn("Browser.acquireBrowser")(function* (
  cfg: BrowserConfig,
  viewport: ViewportConfig,
  log?: (s: string) => void,
  blockWorkers = false,
): Effect.fn.Return<OpenBrowser, BrowserError | ConfigError, Scope.Scope> {
  yield* installChromium(cfg, log);
  const exe = yield* executablePath(cfg);
  const storageState = yield* resolveStorageState(cfg);
  const signals = yield* PlaywrightSignals;
  // No --disable-features here: Chromium keeps only the last one, so it would replace
  // Playwright's own list (which already includes Translate) instead of adding to it.
  const args = [
    "--disable-blink-features=AutomationControlled",
    "--hide-scrollbars",
    "--disable-smooth-scrolling",
    "--font-render-hinting=none",
    "--autoplay-policy=no-user-gesture-required",
    ...captureArgs(viewport.deviceScaleFactor, cfg.args),
    ...(cfg.args ?? []),
  ];
  const launchOptions = {
    headless: cfg.headless,
    executablePath: exe,
    args,
    handleSIGINT: signals,
    handleSIGTERM: signals,
  };
  const contextOptions = {
    ...(blockWorkers ? { serviceWorkers: "block" as const } : {}),
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: viewport.deviceScaleFactor,
    isMobile: viewport.isMobile ?? false,
    hasTouch: viewport.hasTouch ?? false,
    locale: cfg.locale,
    timezoneId: cfg.timezoneId,
    colorScheme: cfg.colorScheme,
    ignoreHTTPSErrors: true,
  };

  const { userDataDir } = cfg;
  if (userDataDir) {
    const context = yield* Effect.acquireRelease(
      tryBrowser(() =>
        chromium.launchPersistentContext(userDataDir, { ...launchOptions, ...contextOptions }),
      ),
      (context) => closeWithin(() => context.close()),
    );
    // A persistent context takes no storageState option, so the file is loaded after launch.
    // Playwright replaces the profile's cookies, and the storage of each origin in the file.
    if (storageState) yield* tryBrowser(() => context.setStorageState(storageState));
    yield* prepareContext(context, cfg);
    return { context };
  }

  // Closing the browser closes its context too, so one close, within one time limit, does both.
  const browser = yield* Effect.acquireRelease(
    tryBrowser(() => chromium.launch(launchOptions)),
    (browser) => closeWithin(() => browser.close()),
  );
  const context = yield* tryBrowser(() => browser.newContext({ ...contextOptions, storageState }));
  yield* prepareContext(context, cfg);
  return { browser, context };
});

/**
 * The browser started by `screenplay session start`, connected to instead of launched. Closing
 * the scope disconnects and leaves the browser running: the daemon owns its lifetime.
 */
export const acquireSessionBrowser = Effect.fn("Browser.acquireSessionBrowser")(function* (
  port: number,
  cfg: BrowserConfig,
): Effect.fn.Return<OpenBrowser, BrowserError, Scope.Scope> {
  const browser = yield* Effect.acquireRelease(
    tryBrowser(() => chromium.connectOverCDP(`http://127.0.0.1:${port}`)),
    (browser) => closeWithin(() => browser.close()),
  );
  const context = browser.contexts()[0];
  if (!context)
    return yield* new BrowserError({ message: `Session on port ${port} has no browser context.` });
  context.setDefaultTimeout(cfg.timeout);
  return { browser, context };
});

/** The id Chromium knows a tab by, or undefined for a tab that closes while it is asked. */
const targetIdOf = Effect.fnUntraced(function* (context: BrowserContext, page: Page) {
  // A tab that closes while it is looked at is not the one asked for.
  const cdp = yield* tryBrowser(() => context.newCDPSession(page)).pipe(
    Effect.catchTag("BrowserError", () => Effect.succeed(null)),
  );
  if (!cdp) return undefined;
  const info = yield* tryBrowser(() => cdp.send("Target.getTargetInfo")).pipe(
    Effect.catchTag("BrowserError", () => Effect.succeed(null)),
  );
  // A session whose tab went away has detached itself.
  yield* tryBrowser(() => cdp.detach()).pipe(Effect.catchTag("BrowserError", () => Effect.void));
  return info?.targetInfo.targetId;
});

/**
 * How long a tab made over another connection has to be listed in this one. Playwright lists it
 * once it has set the tab up, which takes a few round trips to Chromium: on a busy machine, the
 * client that made the tab can ask for it first.
 */
const TAB_LISTED_MS = 10_000;

/**
 * The tab of `context` that Chromium knows as `targetId`, or undefined when no such tab is
 * listed within `within` ms. The daemon finds a take's tab this way: `screenplay record` makes
 * it over a connection of its own, then asks the daemon for its screencast.
 */
export const tabOfTarget = Effect.fnUntraced(function* (
  context: BrowserContext,
  targetId: string,
  within: number = TAB_LISTED_MS,
) {
  // Listening before looking, so a tab listed in between is not missed.
  const listed = yield* Queue.unbounded<Page>();
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const onPage = (page: Page) => void Queue.offerUnsafe(listed, page);
      context.on("page", onPage);
      return onPage;
    }),
    (onPage) => Effect.sync(() => void context.off("page", onPage)),
  );
  for (const page of context.pages())
    if ((yield* targetIdOf(context, page)) === targetId) return page;
  const next: Effect.Effect<Page> = Effect.flatMap(Queue.take(listed), (page) =>
    Effect.flatMap(targetIdOf(context, page), (id) =>
      id === targetId ? Effect.succeed(page) : next,
    ),
  );
  return Option.getOrUndefined(yield* Effect.timeoutOption(next, within));
}, Effect.scoped);

/**
 * A new tab in the session's browser, sized for this scenario: same login, same warm cache as
 * the rehearsal, no browser to start. Closing the scope closes only the tab.
 */
export const acquireSessionTab = Effect.fn("Browser.acquireSessionTab")(function* (
  cdpUrl: string,
  cfg: BrowserConfig,
  viewport: ViewportConfig,
): Effect.fn.Return<OpenBrowser & { page: Page }, BrowserError, Scope.Scope> {
  let answering = true;
  // Released last, this disconnects; the session daemon owns the browser. A browser that did not
  // close the tab in time will not answer the disconnect either: it is sent, and nothing waits on
  // it, or on its failure, which could only say the connection is gone.
  const browser = yield* Effect.acquireRelease(
    tryBrowser(() => chromium.connectOverCDP(cdpUrl)),
    (browser) =>
      answering
        ? closeWithin(() => browser.close())
        : Effect.tryPromise(() => browser.close()).pipe(
            Effect.ignore,
            Effect.forkDetach,
            Effect.asVoid,
          ),
  );
  const context = browser.contexts()[0];
  if (!context)
    return yield* new BrowserError({ message: `The session browser at ${cdpUrl} has no context.` });
  const page = yield* Effect.acquireRelease(
    tryBrowser(() => context.newPage()),
    (page) =>
      closeWithin(() => page.close()).pipe(Effect.map((closed) => void (answering = closed))),
  );
  yield* tryBrowser(async () => {
    // The tab starts at the session's size; viewport and device scale are per tab, so set this one's.
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: viewport.deviceScaleFactor,
      mobile: viewport.isMobile ?? false,
      screenWidth: viewport.width,
      screenHeight: viewport.height,
    });
    // Touch, too, is per tab: a phone take in a desktop session's tab still gets a touch screen.
    if (viewport.hasTouch)
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    page.setDefaultTimeout(cfg.timeout);
    page.setDefaultNavigationTimeout(cfg.timeout);
    await page.addInitScript(NAME_HELPER_SCRIPT);
    if (cfg.sameTabLinks) await page.addInitScript(SAME_TAB_SCRIPT);
    await page.bringToFront();
  });
  return { browser, context, page };
});

export function chromiumInfo(cfg: BrowserConfig): { path: string; version?: string } {
  const path = resolveExecutablePath(cfg) ?? chromium.executablePath();
  const version = Effect.runSync(
    Effect.try({
      try: () => execFileSync(path, ["--version"], { encoding: "utf8", timeout: 5000 }).trim(),
      catch: (cause) => new BrowserError({ message: messageOf(cause), cause }),
    }).pipe(
      // The version is only shown. Whether this Chromium starts is what `screenplay setup`
      // checks, by launching it.
      Effect.catchTag("BrowserError", () => Effect.undefined),
    ),
  );
  return { path, version };
}
