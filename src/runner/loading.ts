/**
 * Loading indicators on screen during a take, logged as spans the render can speed up.
 *
 * Checking once per step would miss a load that starts and ends between two steps, and would time
 * one that it caught only to the step. So the page watches for itself, in a requestAnimationFrame
 * loop, and reports each change with its wall-clock time, the clock the screencast stamps frames
 * with, as the redaction tracker does (track.ts). The elements that could be indicators are found
 * again only when the DOM changes; each frame only checks whether one of them shows, which takes
 * microseconds. The loop paints nothing, so Chromium sends no extra frames for it.
 *
 * The page's clock is this machine's, unless `clean.clock` gave it one of its own, which starts at
 * a set moment and runs on in real time. Its `Date`, `performance` and requestAnimationFrame are all
 * that clock then, so the watch measures how far it is from this process's and takes it off.
 */
import type { Page } from "playwright";
import { Clock, Effect } from "effect";
import type { RecordedEvent } from "../types.js";
import { tryPage } from "../resolver.js";

/** The binding the page reports through. {@link installLoadingWatch} writes the name out. */
const BINDING = "__screenplayLoading";

/**
 * Runs inside the page, at document start and once on the page already open. Installs the watcher
 * once per document. `find()` is also what the take review asks after each step.
 *
 * An indicator counts while it shows: on screen, at least 4 px each way, not hidden by
 * `visibility`, `display` or an opacity under 0.1 on it or on an ancestor. A progress bar with a
 * value has finished once the value reaches its maximum, and is left on screen as often as not. One
 * with no value is indeterminate, so it is still loading.
 */
export const installLoadingWatch = () => {
  // Init scripts run in every frame. An iframe's spinner is reported by nothing: its boxes are in
  // its own coordinates, and only the top document reports, as the redaction tracker does.
  if (window.top !== window) return;
  type Watch = { find: () => string | null };
  // The binding's name is written out: this runs in the page, where nothing of this module is.
  const w = window as unknown as {
    __screenplayLoadingWatch?: Watch;
    __screenplayLoading?: (json: string) => void;
  };
  if (w.__screenplayLoadingWatch) return;
  const SEL =
    '[aria-busy="true"], [role="progressbar"], progress, .spinner, .loading, .skeleton, [class*="skeleton" i], [class*="spinner" i]';
  let candidates: Element[] = [];
  let dirty = true;
  const describe = (el: Element): string | null => {
    if (!el.isConnected) return null;
    const r = el.getBoundingClientRect();
    if (
      r.width < 4 ||
      r.height < 4 ||
      r.bottom < 0 ||
      r.top > innerHeight ||
      r.right < 0 ||
      r.left > innerWidth
    )
      return null;
    // An ancestor at opacity 0 or hidden hides it too; its own opacity mid-fade counts below 0.1.
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return null;
    if (Number(getComputedStyle(el).opacity) < 0.1) return null;
    const role = el.getAttribute("role");
    const busy = el.getAttribute("aria-busy") === "true";
    if (!busy && el instanceof HTMLProgressElement) {
      // `position` is the value over the maximum, or -1 with no value.
      if (el.position >= 1) return null;
    } else if (!busy && role === "progressbar") {
      // ARIA's default maximum for a progress bar is 100.
      const max = parseFloat(el.getAttribute("aria-valuemax") ?? "");
      if (parseFloat(el.getAttribute("aria-valuenow") ?? "") >= (Number.isNaN(max) ? 100 : max))
        return null;
    }
    return role
      ? `role=${role}`
      : busy
        ? "aria-busy"
        : el instanceof HTMLProgressElement
          ? "<progress>"
          : `.${(el.getAttribute("class") ?? "").trim().split(/\s+/)[0]}`;
  };
  const shown = () => {
    if (dirty) {
      dirty = false;
      candidates = Array.from(document.querySelectorAll(SEL));
    }
    for (const el of candidates) {
      const what = describe(el);
      if (what) return what;
    }
    return null;
  };
  // Undefined until the first report, so a new document always says where it stands.
  let sent: string | null | undefined;
  const report = (what: string | null) => {
    if (what === sent) return;
    sent = what;
    w.__screenplayLoading?.(JSON.stringify({ t: Date.now(), what }));
  };
  const tick = () => {
    report(shown());
    requestAnimationFrame(tick);
  };
  w.__screenplayLoadingWatch = {
    find: () => {
      dirty = true;
      return shown();
    },
  };
  // Any change to the DOM may add or remove an indicator, so they are found again on the next frame.
  new MutationObserver(() => (dirty = true)).observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
  });
  // A document on its way out takes its spinner with it. What the next one shows, it reports itself.
  addEventListener("pagehide", () => report(null));
  requestAnimationFrame(tick);
};

/** The loading indicator on screen now, by the watcher's own test. Null when there is none, or the page cannot be asked. */
export const loadingNow = (page: Page): Effect.Effect<string | null> =>
  tryPage(() =>
    page.evaluate(
      () =>
        (
          window as unknown as { __screenplayLoadingWatch?: { find: () => string | null } }
        ).__screenplayLoadingWatch?.find() ?? null,
    ),
  ).pipe(
    // A page mid-navigation has no document to look at. The note is advice, and the next step looks again.
    Effect.catchTag("BrowserError", () => Effect.succeed(null)),
  );

/** The spans a take logs: those that ended, and the one on screen now, if any. */
export interface LoadingLog {
  /** The spans so far, with one still on screen ending at `at`, on the take's clock. */
  spans(at: number): Extract<RecordedEvent, { type: "loading" }>[];
  /** True while a loading indicator (spinner, skeleton, aria-busy, progress) is currently visible. */
  active(): boolean;
}

/**
 * How far the page's clock is ahead of this process's, in ms. Measured across a call to the page,
 * it is known to half the call's round trip, a few ms, so anything under a second is the same
 * clock: the machine's. This process's clock is the Clock's, which a deterministic take sets to
 * its page time, the time that take's page reads too.
 */
export const clockSkew = (page: Page): Effect.Effect<number> =>
  Effect.gen(function* () {
    const sent = yield* Clock.currentTimeMillis;
    const there = yield* tryPage(() => page.evaluate(() => Date.now()));
    const skew = there - (sent + (yield* Clock.currentTimeMillis)) / 2;
    return Math.abs(skew) < 1000 ? 0 : skew;
  }).pipe(
    // A page mid-navigation is measured again once its new document has loaded.
    Effect.catchTag("BrowserError", () => Effect.succeed(0)),
  );

/**
 * Watch a page for loading indicators for the rest of the take. `toTake` turns this process's
 * wall-clock time into the take's. Every document the page loads runs the watcher from its start.
 */
export const watchLoading = Effect.fnUntraced(function* (
  page: Page,
  toTake: (wall: number) => number,
) {
  const done: Extract<RecordedEvent, { type: "loading" }>[] = [];
  let open: { t: number; what: string } | null = null;
  const end = (t: number) => {
    // Each document stamps its own reports, so one that loaded mid-span may stamp its first a
    // little before the last of the old one's; a span never ends before it starts.
    if (open) done.push({ type: "loading", t: open.t, end: Math.max(open.t, t), what: open.what });
    open = null;
  };
  let skew = yield* clockSkew(page);
  // A page clock of its own may be set to another moment as a page loads (a session tab's is).
  const services = yield* Effect.context();
  page.on(
    "domcontentloaded",
    () => void Effect.runPromiseWith(services)(clockSkew(page)).then((s) => (skew = s)),
  );
  yield* tryPage(() =>
    page.exposeBinding(BINDING, (source, json: string) => {
      if (source.frame !== page.mainFrame()) return;
      const { t: wall, what } = JSON.parse(json) as { t: number; what: string | null };
      const t = toTake(wall - skew);
      // One span for as long as anything is loading, however the indicator changes on the way.
      if (what && !open) open = { t, what };
      else if (!what) end(t);
    }),
  );
  yield* tryPage(() => page.addInitScript(installLoadingWatch));
  yield* tryPage(() => page.evaluate(installLoadingWatch)).pipe(
    // A page mid-navigation runs the init script as its new document starts.
    Effect.catchTag("BrowserError", () => Effect.void),
  );
  const log: LoadingLog = {
    spans: (at) =>
      open
        ? [...done, { type: "loading", t: open.t, end: Math.max(open.t, at), what: open.what }]
        : [...done],
    active: () => open !== null,
  };
  return log;
});
