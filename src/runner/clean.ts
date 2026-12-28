/**
 * The `clean` option: the page as a viewer should see it, the same in every take. Framework dev
 * badges and overlays and consent banners are hidden, the caret stops blinking, and the page's
 * clock starts at a fixed moment.
 *
 * All of it goes in before the page's own code runs (an init script, and Playwright's clock), so
 * the first frame is already clean, and init scripts run again in every document a navigation
 * loads. A fresh browser gets it on its context; a tab of the session's browser gets it on the tab,
 * because the session's context belongs to the session daemon, whose page has its own.
 *
 * Virtual time: Playwright's clock replaces Date, performance.now, the timers and
 * requestAnimationFrame in the page's JavaScript. A capture that drives the page with CDP virtual
 * time (Emulation.setVirtualTimePolicy) fakes the same things from inside Blink, and the two must
 * not both run: such a capture should start virtual time at {@link cleanClockStart} through
 * `initialVirtualTime` (seconds) and skip {@link applyClean}'s clock, keeping the rest.
 */
import type { BrowserContext, Page } from "playwright";
import { Effect } from "effect";
import { seedScript } from "../privacy/seed.js";
import type { BrowserError } from "../errors.js";
import type { ScenarioConfig } from "../types.js";
import { browserCall } from "./browser-call.js";

/**
 * Where `clock: true` starts the page's clock, on the page's own clock. A Tuesday morning in the
 * middle of a month in the middle of the year: no daylight saving change within weeks either side
 * in either hemisphere, so an hour reads the same everywhere it is shown; "today", "this week" and
 * "this month" groupings show their ordinary case, not an edge; and a take of any length ends
 * long before midnight.
 */
export const DEFAULT_CLOCK = "2026-06-09T09:30:00";

/** What `clean` turns on, filled out. */
export interface CleanPlan {
  devTools: boolean;
  cookieBanners: boolean;
  caret: boolean;
  /** The moment the page's clock starts at, as epoch ms, or undefined to leave the clock alone. */
  clock?: number;
}

/** The config's `clean`, filled out: `true` is everything, an object everything it does not turn off. Null when it is off. */
export function cleanPlan(config: Pick<ScenarioConfig, "clean" | "browser">): CleanPlan | null {
  const c = config.clean;
  if (!c) return null;
  const on = c === true ? {} : c;
  const clock = on.clock ?? true;
  return {
    devTools: on.devTools ?? true,
    cookieBanners: on.cookieBanners ?? true,
    caret: on.caret ?? true,
    clock: clock === false ? undefined : cleanClockStart(clock, config.browser.timezoneId),
  };
}

/** A zone's offset from UTC at an instant, in ms. Undefined is this machine's zone, which is the browser's too. */
function zoneOffset(timeZone: string | undefined, at: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(at));
  const n = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value);
  return (
    Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second")) -
    Math.floor(at / 1000) * 1000
  );
}

/**
 * The instant a `clock` setting names, as epoch ms. A date and time without a zone is read on the
 * page's clock, `browser.timezoneId` or this machine's, so `"09:30"` is what the page shows.
 */
export function cleanClockStart(clock: true | string, timezoneId?: string): number {
  const s = clock === true ? DEFAULT_CLOCK : clock;
  if (s.includes("T") && /(Z|[+-]\d{2}:?\d{2})$/.test(s)) return Date.parse(s);
  const [day, time = "00:00"] = s.split("T");
  const wall = Date.parse(`${day}T${time}Z`);
  // Twice, so a moment just across a daylight saving change from its first guess lands right.
  const first = wall - zoneOffset(timezoneId, wall);
  return wall - zoneOffset(timezoneId, first);
}

/**
 * Framework dev tools, by the exact names each framework gives them. Each was read from the
 * framework's published package:
 * - Next.js 16 (next/dist/compiled/next-devtools): the badge, issues toast and error overlay live
 *   in the shadow root of a `nextjs-portal` element; the Pages Router wraps it in
 *   `script[data-nextjs-dev-overlay]`.
 * - Vite 8 (vite/dist/client/client.mjs): `vite-error-overlay`. Astro 7 swaps in its own overlay
 *   class under the same element name; SvelteKit, Nuxt and React Router show Vite's.
 * - Astro 7: `astro-dev-toolbar`.
 * - Nuxt DevTools 1 (`#nuxt-devtools-anchor`) and 2 (`nuxt-devtools-frame`, a custom element).
 * - Vue DevTools 8 (vite-plugin-vue-devtools): `#__vue-devtools-container__`.
 * - Svelte inspector 5 (@sveltejs/vite-plugin-svelte-inspector): `#svelte-inspector-host`.
 * - TanStack Query devtools 5: `.tsqd-parent-container` holds the button and the panel. TanStack
 *   Router devtools and TanStack Devtools: their open buttons, by their aria-label.
 */
export const DEV_TOOLS_SELECTORS = [
  "nextjs-portal",
  "script[data-nextjs-dev-overlay]",
  "vite-error-overlay",
  "astro-dev-toolbar",
  "#nuxt-devtools-anchor",
  "nuxt-devtools-frame",
  "#__vue-devtools-container__",
  "#svelte-inspector-host",
  ".tsqd-parent-container",
  'button[aria-label="Open TanStack Router Devtools"]',
  'button[aria-label="Open TanStack Devtools"]',
];

/**
 * Consent banners, by the root element each platform puts on the page. OneTrust names
 * `#onetrust-consent-sdk` in its JavaScript API docs; the others are the ids and classes their
 * banners are styled by. Each holds only the platform's own banner, preference centre and
 * reopen button.
 */
export const CONSENT_SELECTORS = [
  // OneTrust
  "#onetrust-consent-sdk",
  // Cookiebot
  "#CybotCookiebotDialog",
  "#CybotCookiebotDialogBodyUnderlay",
  "#CookiebotWidget",
  // Osano
  ".osano-cm-window",
  // Didomi
  "#didomi-host",
  // Usercentrics, versions 2 and 3
  "#usercentrics-root",
  "#usercentrics-cmp-ui",
  // TrustArc
  "#truste-consent-track",
  "#consent_blackbar",
  ".truste_overlay",
  ".truste_box_overlay",
  // Quantcast Choice
  "#qc-cmp2-container",
  // Klaro: `elementID` in its config, "klaro" unless changed
  "#klaro",
  // CookieYes
  ".cky-consent-container",
  ".cky-overlay",
  ".cky-btn-revisit-wrapper",
  // Termly
  "#termly-code-snippet-support",
];

/** The style sheet a plan adds to every document, or "" when it adds none. */
function cleanCss(plan: CleanPlan): string {
  const hide = [
    ...(plan.devTools ? DEV_TOOLS_SELECTORS : []),
    ...(plan.cookieBanners ? CONSENT_SELECTORS : []),
  ];
  return [
    hide.length ? `${hide.join(",\n")} { display: none !important; }` : "",
    // `manual` leaves the caret on and lets nothing but the page animate it (CSS UI 4). Chromium
    // has no launch flag or CDP call for the blink, and caret-color would hide where typing goes.
    // Inherited, so a field inside a shadow root follows its host.
    plan.caret ? ":root, * { caret-animation: manual !important; }" : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Runs in every document before the page's own scripts. A constructed style sheet is not part of
 * the DOM, so a framework that replaces `<head>` or `<html>` cannot remove it and no view lists it.
 * The consent platforms are told no where their API allows it: the choice is saved as any
 * visitor's would be, so a session's later pages, and a banner loaded late, stay away.
 */
const cleanPage = (o: { css: string; consent: boolean }) => {
  const w = window as unknown as Record<string, any>;
  // A tab that gets both the session's script and its own runs this once.
  if (w.__screenplayClean) return;
  Object.defineProperty(w, "__screenplayClean", { value: true });
  if (o.css) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(o.css);
    const adopt = () => {
      if (!document.adoptedStyleSheets.includes(sheet))
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    };
    adopt();
    // A page that sets the list itself replaces ours; it goes back on as the page finishes loading.
    document.addEventListener("DOMContentLoaded", adopt);
    w.addEventListener("load", adopt);
  }
  if (!o.consent || w.top !== w) return;
  // Each platform is answered once. The IAB TCF `__tcfapi` has no command that gives or refuses
  // consent, only ones that read it, so CMPs that offer nothing else (Quantcast, TrustArc,
  // CookieYes, Termly) are only hidden.
  const done = new Set<string>();
  const once = (name: string, ready: boolean, act: () => unknown) => {
    if (done.has(name) || !ready) return;
    done.add(name);
    // A platform whose API changed keeps its banner hidden, which is all a take needs; the console
    // says why it was not told no, for anyone looking at the page.
    const failed = (e: unknown) =>
      console.debug(`screenplay clean: ${name} did not take the answer`, e);
    try {
      const r = act();
      if (r && typeof (r as Promise<unknown>).catch === "function")
        (r as Promise<unknown>).catch(failed);
    } catch (e) {
      failed(e);
    }
  };
  w.didomiOnReady = w.didomiOnReady || [];
  w.didomiOnReady.push((D: any) =>
    once(
      "didomi",
      true,
      () => (D.shouldConsentBeCollected?.() ?? true) && D.setUserDisagreeToAll(),
    ),
  );
  const answer = () => {
    const { OneTrust, Cookiebot, __ucCmp, Osano, klaro } = w;
    once(
      "onetrust",
      typeof OneTrust?.RejectAll === "function",
      () => !OneTrust.IsAlertBoxClosed?.() && OneTrust.RejectAll(),
    );
    once(
      "cookiebot",
      typeof Cookiebot?.submitCustomConsent === "function",
      () => !Cookiebot.hasResponse && Cookiebot.submitCustomConsent(false, false, false),
    );
    once("usercentrics", typeof __ucCmp?.denyAllConsents === "function", () =>
      Promise.resolve(__ucCmp.isConsentRequired?.() ?? true).then(
        (required) => required && __ucCmp.denyAllConsents(),
      ),
    );
    // Osano's API can only close its dialog.
    once("osano", typeof Osano?.cm?.hideDialog === "function", () => Osano.cm.hideDialog());
    once("klaro", typeof klaro?.getManager === "function", () => {
      const m = klaro.getManager();
      if (m && !m.confirmed) {
        m.changeAll(false);
        m.saveAndApplyConsents();
      }
    });
  };
  // The platforms load on their own schedule; they are looked for over the page's first 20s.
  const started = Date.now();
  const timer = setInterval(() => {
    answer();
    if (done.size >= 6 || Date.now() - started > 20_000) clearInterval(timer);
  }, 250);
};

/** The init script for a plan, or "" when it needs none. */
export function cleanScript(plan: CleanPlan): string {
  const css = cleanCss(plan);
  if (!css && !plan.cookieBanners) return "";
  return `(${cleanPage.toString()})(${JSON.stringify({ css, consent: plan.cookieBanners })});`;
}

/**
 * Put the config's `clean` on a browser context, for every page in it, or on one tab. Call it before
 * the first navigation: what is already loaded stays as it is, the clock aside.
 */
export const applyClean = Effect.fnUntraced(function* (
  target: BrowserContext | Page,
  config: ScenarioConfig,
): Effect.fn.Return<void, BrowserError> {
  const plan = cleanPlan(config);
  if (!plan) return;
  const seed = typeof config.clean === "object" ? config.clean.seed : undefined;
  const script = (seed === undefined ? "" : seedScript(seed)) + cleanScript(plan);
  if (script) yield* browserCall(() => target.addInitScript(script));
  // `install` and not `setFixedTime`: a fixed Date stops every wait the page times with Date.now()
  // (a debounce, a spinner's minimum time), so the app hangs. Installed, the clock starts at the
  // moment given and runs on in real time, timers and requestAnimationFrame with it.
  const time = plan.clock;
  if (time !== undefined) yield* browserCall(() => target.clock.install({ time }));
});

/**
 * Set a tab's clock back to the moment `clean` starts it at, as a navigation is about to load a
 * page. The session's tab lives for hours; this makes a page it loads read the time a take's does.
 */
export const restartCleanClock = Effect.fnUntraced(function* (
  page: Page,
  config: ScenarioConfig,
): Effect.fn.Return<void, BrowserError> {
  const time = cleanPlan(config)?.clock;
  if (time !== undefined) yield* browserCall(() => page.clock.setSystemTime(time));
});

/**
 * Runs inside the page. The framework whose dev error overlay is up, or null. `clean` hides the
 * overlay; this finds it all the same, since the page behind it has an error.
 */
export const devErrorOverlay = (): string | null => {
  const next = document.querySelector("nextjs-portal")?.shadowRoot;
  if (next?.querySelector("[data-nextjs-dialog-overlay]")) return "Next.js error overlay";
  // Next.js 15 and later show a runtime error as a count on the badge, without opening the overlay.
  if (next?.querySelector('[data-next-badge][data-error="true"]'))
    return "Next.js dev tools issue badge";
  if (document.querySelector("vite-error-overlay")) {
    const by = document.querySelector("astro-dev-toolbar")
      ? "Astro"
      : document.getElementById("__nuxt")
        ? "Nuxt"
        : null;
    return `Vite error overlay${by ? ` (${by})` : ""}`;
  }
  return null;
};

/**
 * A warning when a dev error overlay is on the page, once per overlay in `seen`. Null when there is
 * none, when `clean.devTools` is off (the overlay is then in the video for anyone to see), or when
 * the page cannot be read, as mid-navigation.
 */
export const devErrorNote = (
  page: Page,
  config: ScenarioConfig,
  seen: Set<string>,
  after: string,
): Effect.Effect<string | null> =>
  cleanPlan(config)?.devTools
    ? browserCall(() => page.evaluate(devErrorOverlay)).pipe(
        Effect.map((found) => {
          if (!found || seen.has(found)) return null;
          seen.add(found);
          return `clean hid a ${found} after ${after}, but the page behind it has an error. Fix the error, then record again: the take shows the page the error left.`;
        }),
        // A page mid-navigation has no document to read; the next step looks again.
        Effect.catchTag("BrowserError", () => Effect.succeed(null)),
      )
    : Effect.succeed(null);
