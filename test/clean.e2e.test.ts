import { afterAll, beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import { chromium, type Browser, type Page } from "playwright";
import { resolveConfig } from "../src/config.js";
import { observe } from "../src/observe.js";
import { NAME_HELPER_SCRIPT } from "../src/browser.js";
import {
  applyClean,
  cleanClockStart,
  cleanPlan,
  DEFAULT_CLOCK,
  devErrorNote,
  restartCleanClock,
} from "../src/runner/clean.js";
import { decodeUserConfig } from "../src/schema/config.js";
import type { UserScenarioConfig } from "../src/types.js";

const hasChromium = existsSync(chromium.executablePath());
const FIXTURE = pathToFileURL(join(import.meta.dirname, "fixtures", "clean.html")).href;

describe("clean config", () => {
  test("true turns on all four; an object turns on what it does not turn off", () => {
    const at = cleanClockStart(true);
    assert.equal(cleanPlan(resolveConfig()), null);
    assert.equal(cleanPlan(resolveConfig({ clean: false })), null);
    assert.deepEqual(cleanPlan(resolveConfig({ clean: true })), {
      devTools: true,
      cookieBanners: true,
      caret: true,
      clock: at,
    });
    assert.deepEqual(cleanPlan(resolveConfig({ clean: { caret: false, clock: false } })), {
      devTools: true,
      cookieBanners: true,
      caret: false,
      clock: undefined,
    });
    // A later layer's object goes over an earlier `true`, as any value over a non-object does.
    assert.deepEqual(
      cleanPlan(resolveConfig({ clean: true }, { clean: { cookieBanners: false } }))?.cookieBanners,
      false,
    );
  });

  test("a time without a zone is read on the page's clock", () => {
    // New York is on daylight time from 8 March 2026, four hours behind UTC.
    assert.equal(
      cleanClockStart("2026-03-14T09:30:00", "America/New_York"),
      Date.parse("2026-03-14T13:30:00Z"),
    );
    assert.equal(
      cleanClockStart("2026-01-14T09:30", "America/New_York"),
      Date.parse("2026-01-14T14:30:00Z"),
    );
    assert.equal(cleanClockStart("2026-06-09", "Asia/Tokyo"), Date.parse("2026-06-08T15:00:00Z"));
    assert.equal(
      cleanClockStart("2026-03-14T09:30:00Z", "Asia/Tokyo"),
      Date.parse("2026-03-14T09:30:00Z"),
    );
    assert.equal(cleanClockStart("2026-03-14T09:30:00+01:00"), Date.parse("2026-03-14T08:30:00Z"));
    assert.equal(cleanClockStart(true, "UTC"), Date.parse(`${DEFAULT_CLOCK}Z`));
  });

  test("a bad clean value names its key", async () => {
    const error = await Effect.runPromise(
      Effect.flip(decodeUserConfig({ clean: { clock: "tomorrow" } })),
    );
    assert.equal(error.path, "clean.clock");
    assert.match(error.message, /clean\.clock must be .*"2026-03-14T09:30:00"/);
    assert.deepEqual(
      await Effect.runPromise(
        decodeUserConfig({ clean: { clock: "2026-03-14T09:30:00", caret: false } }),
      ),
      {
        clean: { clock: "2026-03-14T09:30:00", caret: false },
      },
    );
  });
});

/** What the fixture shows, read from the page. */
const readPage = (page: Page) =>
  page.evaluate(() => {
    const shown = (sel: string) => {
      const el = document.querySelector(sel);
      // A custom element's host has no box of its own when what it shows is fixed in place.
      return !!el && getComputedStyle(el).display !== "none";
    };
    return {
      nextBadge: shown("nextjs-portal"),
      viteOverlay: shown("vite-error-overlay"),
      banner: shown("#onetrust-banner-sdk"),
      consent: document.body.dataset.consent ?? null,
      caret: getComputedStyle(document.getElementById("search")!).getPropertyValue(
        "caret-animation",
      ),
      updated: document.getElementById("updated")!.textContent,
      clock: document.getElementById("clock")!.textContent,
      ticks: Number(document.getElementById("ticks")!.textContent),
      frames: Number(document.getElementById("frames")!.textContent),
      waited: document.getElementById("waited")!.textContent,
      spin: Number(document.getAnimations()[0]?.currentTime ?? 0),
    };
  });

/** Wait until the fixture's 100 ms timer has ticked `n` times and its Date-timed 500 ms wait is over. */
const ticked = (page: Page, n: number) =>
  page.waitForFunction(
    (n) =>
      Number(document.getElementById("ticks")?.textContent) >= n &&
      document.getElementById("waited")?.textContent === "yes",
    n,
  );

describe.skipIf(!hasChromium)("a clean page", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });

  /**
   * The fixture in a fresh context with `clean` applied, on the context or on the tab, once its
   * timed wait has passed and its timers have ticked 7 times: about 700 ms of the page's time.
   */
  const open = async (clean: UserScenarioConfig["clean"], on: "context" | "page" = "context") => {
    const config = resolveConfig({ clean, browser: { timezoneId: "UTC" } });
    const context = await browser.newContext({
      timezoneId: "UTC",
      viewport: { width: 800, height: 500 },
    });
    await context.addInitScript(NAME_HELPER_SCRIPT);
    const page = await context.newPage();
    await Effect.runPromise(applyClean(on === "context" ? context : page, config));
    await page.goto(FIXTURE);
    await ticked(page, 7);
    return { page, config, close: () => context.close() };
  };

  test("without clean the page shows everything, on today's clock", async () => {
    const { page, close } = await open(undefined);
    const seen = await readPage(page);
    await close();
    assert.equal(seen.nextBadge, true);
    assert.equal(seen.viteOverlay, true);
    assert.equal(seen.banner, true);
    assert.equal(seen.consent, null);
    assert.notEqual(seen.caret.trim(), "manual");
    assert.notEqual(seen.updated, "Updated 3 minutes ago");
  });

  test("clean hides the dev tools and the banner, rejects consent, steadies the caret and starts the clock at 09:30", async () => {
    const { page, config, close } = await open(true);
    // OneTrust's API loads 300 ms in, and is looked for every 250 ms.
    await page.waitForFunction(() => document.body.dataset.consent === "rejected");
    const seen = await readPage(page);
    const view = await observe(page);
    const note = await Effect.runPromise(devErrorNote(page, config, new Set(), "goto"));
    await page.reload();
    await ticked(page, 5);
    const reloaded = await readPage(page);
    await close();

    assert.equal(seen.nextBadge, false);
    assert.equal(seen.viteOverlay, false);
    assert.equal(seen.banner, false);
    // OneTrust's own API said no, so the banner would stay away on the next page too.
    assert.equal(seen.consent, "rejected");
    assert.equal(seen.caret.trim(), "manual");
    assert.equal(seen.updated, "Updated 3 minutes ago");
    assert.equal(seen.clock, "2026-06-09 09:30");
    // The page's own time still runs: timers, frames, a CSS animation and a wait timed with Date.now().
    assert.ok(seen.ticks >= 4, `ticks ${seen.ticks}`);
    assert.ok(seen.frames >= 10, `frames ${seen.frames}`);
    assert.ok(seen.spin >= 300, `animation at ${seen.spin} ms`);
    assert.equal(seen.waited, "yes");
    // The view lists nothing that was hidden.
    const names = view.elements.map((e) => e.name).join(" | ");
    assert.doesNotMatch(names, /cookies|Reject all/i);
    // A dev error overlay is hidden, and said.
    assert.match(
      note ?? "",
      /^clean hid a Vite error overlay after goto, but the page behind it has an error\./,
    );
    // A navigation gets the same clean page; the clock has run on, not started again.
    assert.equal(reloaded.viteOverlay, false);
    assert.equal(reloaded.nextBadge, false);
    assert.equal(reloaded.caret.trim(), "manual");
    assert.equal(reloaded.updated, "Updated 3 minutes ago");
  });

  test("a tab of a shared context gets the same clean page as a context", async () => {
    const { page, close } = await open(
      { cookieBanners: false, clock: "2026-03-14T09:30:00" },
      "page",
    );
    const seen = await readPage(page);
    await close();
    assert.equal(seen.nextBadge, false);
    assert.equal(seen.banner, true);
    assert.equal(seen.clock, "2026-03-14 09:30");
  });

  test("restarting the clock makes the next page load at the pinned moment again, as a take's does", async () => {
    const { page, config, close } = await open({ clock: "2026-03-14T09:30:00" }, "page");
    const start = cleanClockStart("2026-03-14T09:30:00", "UTC");
    // Twelve ticks of a 100 ms timer started at load: at least 1.1 s of the page's time.
    await ticked(page, 12);
    const ranOn = (await page.evaluate(() => Date.now())) - start;
    await Effect.runPromise(restartCleanClock(page, config));
    await page.reload();
    const restarted = (await page.evaluate(() => Date.now())) - start;
    await close();
    assert.ok(ranOn >= 1000, `ran on ${ranOn} ms`);
    assert.ok(restarted < ranOn - 500, `restarted at ${restarted} ms, had run on ${ranOn} ms`);
  });
});
