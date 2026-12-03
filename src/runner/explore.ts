/**
 * `screenplay explore`: visit pages once, inventory every interactive element, and write an
 * index that scenarios can point at by handle. One browser launch instead of one per probe.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { errors as playwrightErrors, type Page } from "playwright";
import { Effect, type Scope } from "effect";
import { collectInventory, type InventoryBundle, type InventoryPage } from "../inventory.js";
import { indexFromPages, readIndex, type AvrIndex } from "../resolver.js";
import {
  acquireBrowser,
  acquireSessionBrowser,
  tabOfTarget,
  tryBrowser,
  type OpenBrowser,
} from "../browser.js";
import { applyClean } from "./clean.js";
import { currentSession, isSessionAlive } from "./session-store.js";
import { resolveConfig } from "../config.js";
import { contactSheet } from "../contact-sheet.js";
import { BrowserError, ConfigError, RenderError, StepError, messageOf } from "../errors.js";
import type { ScenarioConfig, UserScenarioConfig } from "../types.js";

export interface ExplorePageSpec {
  /**
   * Path or absolute URL to visit. Use `"auto"` for wherever the browser already is,
   * which is what a login redirect lands on. Avoids hardcoding organization or project IDs.
   */
  path: string;
  /** Optional label used in the artifact. Defaults to the page title. */
  label?: string;
  /** Wait for this locator before inventorying, so late-rendered UI is included. */
  waitFor?: string;
  /** Extra settle time after load, ms. */
  settle?: number;
  /** Actions to run on this page before inventorying it (clicking into a sub-view). */
  prepare?: (page: Page) => Promise<void>;
}

export interface ExploreOptions {
  /** Pages to visit, in order. */
  pages: ExplorePageSpec[];
  outDir: string;
  /** Base URL prepended to relative paths. */
  baseUrl?: string;
  /** Login/setup run once before the walk. Receives the page. */
  setup?: (page: Page) => Promise<void>;
  config?: UserScenarioConfig;
  log?: (msg: string) => void;
  /** Also write an HTML page listing handles next to screenshots. Default true. */
  html?: boolean;
  /** Ignore a live `screenplay session` and launch a fresh browser. */
  noSession?: boolean;
}

export interface ExploreResult {
  outDir: string;
  indexPath: string;
  index: AvrIndex;
  bundle: InventoryBundle;
  sheets: string[];
  html?: string;
}

/** One thing the walk does to the page. Its failure names it, with Playwright's or the plan's own message. */
const pageStep = <A>(step: string, f: () => Promise<A>) =>
  Effect.tryPromise({
    try: f,
    catch: (cause) => new StepError({ step, message: messageOf(cause), cause }),
  });

/** Visit each page in the plan and inventory it, in a browser the scope closes. */
const walk = Effect.fnUntraced(function* (
  opts: ExploreOptions,
  config: ScenarioConfig,
  shotsDir: string,
  log: (msg: string) => void,
): Effect.fn.Return<
  { pages: InventoryPage[]; rawShots: { file: string; label: string }[] },
  BrowserError | ConfigError | StepError,
  Scope.Scope
> {
  // Attach to a live `screenplay session` when there is one: the login already happened, so the
  // walk costs nothing per page.
  const session = yield* currentSession();
  const useSession = !opts.noSession && session !== null && (yield* isSessionAlive(session));
  let open: OpenBrowser;
  if (useSession) {
    log(`Attaching to session ${session!.cdpUrl} (already logged in)`);
    open = yield* acquireSessionBrowser(session!.port, config.browser);
  } else if (config.app) {
    const { acquireApp } = yield* Effect.promise(() => import("../electron/launch.js"));
    open = yield* acquireApp(config, config.viewport, log, {
      prepare: (context) => applyClean(context, config),
    });
  } else {
    log(`Launching Chromium (${config.viewport.width}x${config.viewport.height})`);
    open = yield* acquireBrowser(config.browser, config.viewport, log);
  }
  const { context } = open;
  // An app's session is its window, which it knows by its DevTools id.
  const appWindow =
    useSession && session?.app ? yield* tabOfTarget(context, session.app.target) : undefined;
  if (useSession && session?.app && !appWindow)
    return yield* new BrowserError({
      message: `The session's ${session.app.name} window is gone. \`screenplay session stop\`, then start it again.`,
    });
  const page =
    appWindow ?? open.page ?? context.pages()[0] ?? (yield* tryBrowser(() => context.newPage()));
  // An app's window is inventoried as it is: its pages are not addresses to go to.
  const isApp = !!appWindow || (!useSession && !!config.app);
  const away = isApp ? opts.pages.find((p) => p.path !== "auto") : undefined;
  if (away)
    return yield* new StepError({
      step: `goto ${away.path}`,
      message: `An app's window is inventoried as it is, so its explore pages take path "auto", not ${JSON.stringify(away.path)}. Use prepare to open a view first.`,
    });

  const pages: InventoryPage[] = [];
  const rawShots: { file: string; label: string }[] = [];

  if (opts.setup && !useSession) {
    log("Running setup (login etc.)");
    const setup = opts.setup;
    yield* pageStep("setup", () => setup(page));
  } else if (opts.setup && useSession) {
    log("Session already logged in; skipping setup");
  }

  let i = 0;
  for (const spec of opts.pages) {
    i++;
    if (spec.path === "auto") {
      // Stay where the setup left us: the post-login landing page.
      log(`[${i}/${opts.pages.length}] ${page.url()} (auto)`);
    } else {
      const url = /^https?:/.test(spec.path) ? spec.path : `${opts.baseUrl ?? ""}${spec.path}`;
      log(`[${i}/${opts.pages.length}] ${url}`);
      yield* pageStep(`goto ${url}`, () => page.goto(url, { waitUntil: "domcontentloaded" }));
    }
    const { waitFor, prepare } = spec;
    if (waitFor)
      yield* pageStep(`wait-for ${waitFor}`, () =>
        page
          .locator(waitFor)
          .first()
          .waitFor({ state: "visible", timeout: config.browser.timeout }),
      );
    // SPAs render after load: wait for the element count to stop growing instead of
    // guessing a settle time, so a slow hydration never yields an empty inventory.
    yield* waitForStableInventory(page, config, spec.settle, log);
    if (prepare) {
      yield* pageStep("prepare", () => prepare(page));
      yield* waitForStableInventory(page, config, spec.settle, log);
    }

    const inv = (yield* pageStep("inventory", () =>
      page.evaluate(collectInventory, {
        max: config.explore.max,
        scroll: config.explore.scroll,
      }),
    )) as InventoryPage;
    inv.url = page.url();
    pages.push(inv);
    log(
      `  ${inv.elements.length} elements${inv.truncated ? " (truncated)" : ""}, ${inv.ambiguous.length} ambiguous`,
    );

    const shot = join(shotsDir, `page-${String(i).padStart(2, "0")}.jpg`);
    yield* tryBrowser(() =>
      page.screenshot({ path: shot, type: "jpeg", quality: 82, timeout: 10000 }),
    ).pipe(
      Effect.map(
        () =>
          void rawShots.push({ file: shot, label: `${i}. ${spec.label ?? inv.title ?? inv.url}` }),
      ),
      // A heavy page can time out the screenshot. The inventory is the product; keep it.
      Effect.catchTag("BrowserError", (e) =>
        Effect.sync(() => log(`  (no screenshot for this page: ${e.message.split("\n")[0]})`)),
      ),
    );
  }
  return { pages, rawShots };
});

export const explore = Effect.fn("Explore.explore")(function* (
  opts: ExploreOptions,
): Effect.fn.Return<ExploreResult, BrowserError | ConfigError | StepError | RenderError> {
  const log = opts.log ?? (() => {});
  const config: ScenarioConfig = resolveConfig(opts.config);
  const outDir = resolve(opts.outDir);
  const shotsDir = join(outDir, "pages");
  mkdirSync(shotsDir, { recursive: true });

  const { pages, rawShots } = yield* Effect.scoped(walk(opts, config, shotsDir, log));
  const sheets: { url: string; file: string }[] = [];

  const bundle: InventoryBundle = {
    version: 1,
    createdAt: new Date().toISOString(),
    pages,
    sheets,
  };
  const index = indexFromPages(pages);

  // The index is what scenarios resolve handles against. Keep entries for pages we
  // did not visit this run so their handles stay resolvable.
  const indexPath = resolve(config.explore.index);
  mkdirSync(dirname(indexPath), { recursive: true });
  const merged = yield* mergeIndex(indexPath, index, log);
  writeFileSync(indexPath, JSON.stringify(merged, null, 2));
  writeFileSync(join(outDir, "inventory.json"), JSON.stringify(bundle, null, 2));
  log(`Index -> ${indexPath}`);

  let sheetPath: string | undefined;
  if (rawShots.length) {
    const file = join(outDir, "pages.jpg");
    sheetPath = file;
    yield* contactSheet(rawShots, file, {
      columns: 2,
      cellWidth: Math.round(config.viewport.width * 0.42),
      aspect: config.viewport.width / config.viewport.height,
    }).pipe(Effect.mapError((cause) => new RenderError({ message: cause.message, cause })));
    log(`Page sheet -> ${sheetPath}`);
  }

  let htmlPath: string | undefined;
  if (opts.html !== false) {
    htmlPath = join(outDir, "inventory.html");
    writeFileSync(htmlPath, renderHtml(bundle, merged, outDir, rawShots));
  }

  return { outDir, indexPath, index, bundle, sheets: sheetPath ? [sheetPath] : [], html: htmlPath };
});

/** {@link explore} for code outside Effect. */
export const exploreScenario = (opts: ExploreOptions): Promise<ExploreResult> =>
  Effect.runPromise(explore(opts));

/** Runs inside the page. How many interactive elements and headings are on screen. */
const countVisible = () => {
  let n = 0;
  for (const el of document.querySelectorAll(
    "a[href], button, input, select, textarea, [role], summary, h1, h2, h3",
  )) {
    const r = el.getBoundingClientRect();
    if (r.width >= 1 && r.height >= 1) n++;
  }
  return n;
};

/**
 * Poll the inventory until the element count stops changing, so late-hydrating SPAs are
 * captured whole without an arbitrary wait. `settle` acts as a floor, not the mechanism.
 */
const waitForStableInventory = Effect.fnUntraced(function* (
  page: Page,
  config: ScenarioConfig,
  settle: number | undefined,
  log: (msg: string) => void,
): Effect.fn.Return<void, BrowserError> {
  const minWait = settle ?? 800;
  const deadline = Date.now() + config.browser.timeout;
  // A loading skeleton is a stable DOM, so waiting for network activity to end is what
  // actually distinguishes "rendered" from "about to render". Realtime/websocket pages
  // may never go idle, so a timeout here is expected and not an error.
  yield* tryBrowser(() =>
    page.waitForLoadState("networkidle", { timeout: Math.min(config.browser.timeout, 20000) }),
  ).pipe(
    Effect.catchIf(
      (e) => e.cause instanceof playwrightErrors.TimeoutError,
      () => Effect.void,
    ),
  );
  yield* Effect.sleep(Math.min(minWait, 1500));
  let prev = -1;
  let stable = 0;
  while (Date.now() < deadline) {
    const count = yield* tryBrowser(() => page.evaluate(countVisible)).pipe(
      // A page that navigates while it settles has no document for a moment: the count holds.
      Effect.catchIf(
        () => !page.isClosed(),
        () => Effect.succeed(prev),
      ),
    );
    if (count === prev) stable++;
    else {
      stable = 0;
      prev = count;
    }
    if (stable >= 2) {
      if (settle && Date.now() < deadline) yield* Effect.sleep(Math.max(0, minWait - 1500));
      return;
    }
    yield* Effect.sleep(400);
  }
  log("  (inventory did not fully stabilize; using the last reading)");
});

/** Keep handles resolvable for pages that were inventoried in an earlier run. */
const mergeIndex = (
  indexPath: string,
  fresh: AvrIndex,
  log: (msg: string) => void,
): Effect.Effect<AvrIndex> =>
  readIndex(indexPath).pipe(
    Effect.map((prev) => {
      if (!prev) return fresh;
      const freshUrls = new Set(fresh.pages.map((p) => p.url));
      const kept = prev.pages.filter((p) => !freshUrls.has(p.url));
      if (!kept.length) return fresh;
      return {
        version: 1 as const,
        createdAt: new Date().toISOString(),
        pages: [...kept, ...fresh.pages],
      };
    }),
    // A corrupt index is not fatal: the fresh one replaces it, and the log says so.
    Effect.catchTag("InventoryError", (e) =>
      Effect.sync(() => {
        log(
          `  (the index at ${indexPath} could not be read, so this run's replaces it: ${e.message})`,
        );
        return fresh;
      }),
    ),
  );

function renderHtml(
  bundle: InventoryBundle,
  index: AvrIndex,
  outDir: string,
  shots: { file: string; label: string }[],
): string {
  const sections = bundle.pages
    .map((p, i) => {
      const shot = shots.find((sh) => sh.label.startsWith(`${i + 1}. `));
      const rel = shot ? shot.file.replace(outDir + "/", "") : "";
      const entry = (e: any) =>
        index?.pages.flatMap((q) => q.elements).find((q) => q.handle === e.handle);
      const rows = p.elements
        .map((e) => {
          const t = (entry(e) as any)?.target;
          return (
            `<tr><td class="h">${esc(e.handle)}</td><td>${esc(e.role)}</td><td>${esc(e.name)}</td>` +
            `<td>${e.x},${e.y}</td><td>${e.width}x${e.height}</td>` +
            `<td class="m">${esc(t ? JSON.stringify(t) : "")}</td></tr>`
          );
        })
        .join("");
      const amb = p.ambiguous.length
        ? `<details><summary>${p.ambiguous.length} ambiguous</summary><ul>${p.ambiguous
            .map(
              (a) =>
                `<li>${esc(a.handle)} ${esc(a.role)} "${esc(a.name)}" -> <code>${esc(a.suggestion)}</code></li>`,
            )
            .join("")}</ul></details>`
        : "";
      return `<section><h2>${i + 1}. ${esc(p.title || p.url)}</h2><p class="u">${esc(p.url)}</p>
${rel ? `<img src="${esc(rel)}" alt="">` : ""}
${amb}
<table><thead><tr><th>handle</th><th>role</th><th>name</th><th>at</th><th>size</th><th>target</th></tr></thead><tbody>${rows}</tbody></table></section>`;
    })
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>screenplay inventory</title><style>
body{font:14px ui-sans-serif,system-ui,sans-serif;margin:0;padding:24px;background:#0f1115;color:#e6e6e6}
h1{margin-top:0}h2{margin:28px 0 4px}.u{color:#8b95a5;margin:0 0 12px;font-size:12px}
img{max-width:100%;border-radius:8px;display:block;margin:0 0 12px}
table{border-collapse:collapse;width:100%;font-size:12.5px}
th,td{text-align:left;padding:5px 10px;border-bottom:1px solid #23262e}
th{color:#9aa4b2;font-weight:600}
.h{font-family:ui-monospace,monospace;color:#7dd3fc}
.m{color:#8b95a5;font-family:ui-monospace,monospace}
code{background:#1b1f27;padding:1px 5px;border-radius:4px}
details{margin:8px 0}
</style></head><body><h1>Element inventory</h1><p class="u">generated ${esc(bundle.createdAt)}</p>${sections}</body></html>`;
}

function esc(s: string): string {
  return String(s).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!,
  );
}
