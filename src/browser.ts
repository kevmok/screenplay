import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { Context, Effect, Exit, Scope } from "effect";
import { BrowserError, ConfigError, messageOf } from "./errors.js";
import type { BrowserConfig, ViewportConfig } from "./types.js";

/** A Playwright call. Its rejection becomes a `BrowserError` carrying Playwright's own message. */
export const tryBrowser = <A>(f: () => Promise<A>): Effect.Effect<A, BrowserError> =>
  Effect.tryPromise({ try: f, catch: (cause) => new BrowserError({ message: messageOf(cause), cause }) });

/** The Chromium to run instead of Playwright's own: `browser.executablePath`, or SCREENPLAY_CHROMIUM_PATH. */
export const executablePath = Effect.fnUntraced(function* (cfg: BrowserConfig): Effect.fn.Return<string | undefined, BrowserError> {
  const p = cfg.executablePath ?? process.env.SCREENPLAY_CHROMIUM_PATH;
  if (!p) return undefined;
  if (!existsSync(p)) return yield* new BrowserError({ message: `Chromium executable not found at ${p}` });
  return p;
});

/** {@link executablePath} for code outside Effect. Throws the `BrowserError`. */
export const resolveExecutablePath = (cfg: BrowserConfig): string | undefined => Effect.runSync(executablePath(cfg));

/** Make sure the Playwright-managed Chromium exists, downloading it if needed. */
export const installChromium = Effect.fnUntraced(function* (cfg: BrowserConfig, log: (s: string) => void = () => {}): Effect.fn.Return<void, BrowserError> {
  if (yield* executablePath(cfg)) return;
  const managed = chromium.executablePath();
  if (managed && existsSync(managed)) return;
  log("Chromium not found, downloading via Playwright (one time)...");
  // Synchronous, with Playwright's progress on the terminal: it happens once, and
  // `ensureChromium` stays synchronous for the callers that check before they spawn.
  const res = spawnSync(process.execPath, [playwrightCli(), "install", "chromium"], { stdio: "inherit" });
  if (res.status !== 0) return yield* new BrowserError({ message: "Failed to install Chromium. Run `npx playwright install chromium` manually or set browser.executablePath." });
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
  if (!has("--force-device-scale-factor")) out.push(`--force-device-scale-factor=${deviceScaleFactor}`);
  if (process.platform === "darwin" && !has("--use-angle") && !has("--use-gl") && !has("--disable-gpu")) out.push("--use-angle=metal", "--enable-gpu");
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

export interface LaunchedBrowser extends OpenBrowser {
  close: () => Promise<void>;
}

/**
 * The storage state file, resolved from the folder screenplay was run in. A missing file stops
 * the run: going on without it would rehearse or record the app logged out.
 */
export const storageStateFile = Effect.fnUntraced(function* (cfg: BrowserConfig): Effect.fn.Return<string | undefined, ConfigError> {
  const state = cfg.storageState;
  if (!state) return undefined;
  const file = resolve(state);
  if (!existsSync(file))
    return yield* new ConfigError({
      message: `Storage state file not found at ${file}. Save a login with \`screenplay login --url <app> -o ${state}\`, or point browser.storageState at an existing file.`,
      path: "browser.storageState",
    });
  return file;
});

/** {@link storageStateFile} for code outside Effect. Throws the `ConfigError`. */
export const resolveStorageState = (cfg: BrowserConfig): string | undefined => Effect.runSync(storageStateFile(cfg));

/**
 * Whether Playwright closes the browsers it launched on Ctrl-C (exiting the process) and on
 * SIGTERM. An entry point that turns those signals into interruption sets it to false, so the
 * scope closes the browser after the finalizers that still need it, such as the one that saves a
 * take's manifest. Left on, Playwright closes the browser under them and exits first.
 */
export const PlaywrightSignals = Context.Reference<boolean>("screenplay/browser/PlaywrightSignals", { defaultValue: () => true });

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
): Effect.fn.Return<OpenBrowser, BrowserError | ConfigError, Scope.Scope> {
  yield* installChromium(cfg, log);
  const exe = yield* executablePath(cfg);
  const storageState = yield* storageStateFile(cfg);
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
  const launchOptions = { headless: cfg.headless, executablePath: exe, args, handleSIGINT: signals, handleSIGTERM: signals };
  const contextOptions = {
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: viewport.deviceScaleFactor,
    locale: cfg.locale,
    timezoneId: cfg.timezoneId,
    colorScheme: cfg.colorScheme,
    ignoreHTTPSErrors: true,
  };

  const { userDataDir } = cfg;
  if (userDataDir) {
    const context = yield* Effect.acquireRelease(
      tryBrowser(() => chromium.launchPersistentContext(userDataDir, { ...launchOptions, ...contextOptions })),
      (context) => Effect.promise(() => context.close()),
    );
    // A persistent context takes no storageState option, so the file is loaded after launch.
    // Playwright replaces the profile's cookies, and the storage of each origin in the file.
    if (storageState) yield* tryBrowser(() => context.setStorageState(storageState));
    yield* prepareContext(context, cfg);
    return { context };
  }

  const browser = yield* Effect.acquireRelease(tryBrowser(() => chromium.launch(launchOptions)), (browser) => Effect.promise(() => browser.close()));
  const context = yield* Effect.acquireRelease(
    tryBrowser(() => browser.newContext({ ...contextOptions, storageState })),
    (context) => Effect.promise(() => context.close()),
  );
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
  const browser = yield* Effect.acquireRelease(tryBrowser(() => chromium.connectOverCDP(`http://127.0.0.1:${port}`)), (browser) => Effect.promise(() => browser.close()));
  const context = browser.contexts()[0];
  if (!context) return yield* new BrowserError({ message: `Session on port ${port} has no browser context.` });
  context.setDefaultTimeout(cfg.timeout);
  return { browser, context };
});

/**
 * A new tab in the session's browser, sized for this scenario: same login, same warm cache as
 * the rehearsal, no browser to start. Closing the scope closes only the tab.
 */
export const acquireSessionTab = Effect.fn("Browser.acquireSessionTab")(function* (
  cdpUrl: string,
  cfg: BrowserConfig,
  viewport: ViewportConfig,
): Effect.fn.Return<OpenBrowser & { page: Page }, BrowserError, Scope.Scope> {
  // Released last, this disconnects; the session daemon owns the browser.
  const browser = yield* Effect.acquireRelease(tryBrowser(() => chromium.connectOverCDP(cdpUrl)), (browser) => Effect.promise(() => browser.close()));
  const context = browser.contexts()[0];
  if (!context) return yield* new BrowserError({ message: `The session browser at ${cdpUrl} has no context.` });
  const page = yield* Effect.acquireRelease(tryBrowser(() => context.newPage()), (page) => Effect.promise(() => page.close()));
  yield* tryBrowser(async () => {
    // The tab starts at the session's size; viewport and device scale are per tab, so set this one's.
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.deviceScaleFactor, mobile: false,
      screenWidth: viewport.width, screenHeight: viewport.height,
    });
    page.setDefaultTimeout(cfg.timeout);
    page.setDefaultNavigationTimeout(cfg.timeout);
    await page.addInitScript(NAME_HELPER_SCRIPT);
    if (cfg.sameTabLinks) await page.addInitScript(SAME_TAB_SCRIPT);
    await page.bringToFront();
  });
  return { browser, context, page };
});

/**
 * A scoped browser as a handle whose `close()` closes the scope, for callers outside Effect. A
 * failure part way closes what was already open.
 */
const asHandle = <A extends OpenBrowser, E>(acquire: Effect.Effect<A, E, Scope.Scope>): Promise<A & { close: () => Promise<void> }> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const open = yield* acquire.pipe(Scope.provide(scope), Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))));
      return { ...open, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
    }),
  );

/** {@link acquireBrowser} for code outside Effect. */
export const launchBrowser = (cfg: BrowserConfig, viewport: ViewportConfig, log?: (s: string) => void): Promise<LaunchedBrowser> =>
  asHandle(acquireBrowser(cfg, viewport, log));

/** {@link acquireSessionBrowser} for code outside Effect. The handle never closes the browser. */
export const connectToSession = (port: number, cfg: BrowserConfig): Promise<LaunchedBrowser> => asHandle(acquireSessionBrowser(port, cfg));

/** {@link acquireSessionTab} for code outside Effect. Closing the handle closes only the tab. */
export const openSessionTab = (cdpUrl: string, cfg: BrowserConfig, viewport: ViewportConfig): Promise<LaunchedBrowser & { page: Page }> =>
  asHandle(acquireSessionTab(cdpUrl, cfg, viewport));

export function chromiumInfo(cfg: BrowserConfig): { path: string; version?: string } {
  const path = resolveExecutablePath(cfg) ?? chromium.executablePath();
  const version = Effect.runSync(
    Effect.try({
      try: () => execFileSync(path, ["--version"], { encoding: "utf8", timeout: 5000 }).trim(),
      catch: (cause) => new BrowserError({ message: messageOf(cause), cause }),
    }).pipe(
      // The version is only shown. Whether this Chromium starts is what `screenplay setup`
      // checks, by launching it.
      Effect.catchTag("BrowserError", () => Effect.succeed(undefined)),
    ),
  );
  return { path, version };
}
