import assert from "node:assert/strict";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, test } from "vitest";
import { resolveConfig, viewports } from "../src/config.js";
import { Session } from "../src/runner/session.js";

describe("mobile multi-touch CDP gestures (e2e)", () => {
  let browser: Browser;
  let page: Page;
  let recorded: Array<{ type: string; count: number; x: number; y: number }>;
  let eventTypes: string[];
  let touchEventsCount: number;
  let maxSimultaneousTouches: number;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      viewport: { width: viewports.phone.width, height: viewports.phone.height },
      deviceScaleFactor: viewports.phone.deviceScaleFactor,
      isMobile: true,
      hasTouch: true,
    });
    page = await context.newPage();
    await page.setContent(`
      <!doctype html>
      <html>
        <body style="margin:0;width:390px;height:844px;overflow:hidden;touch-action:none;">
          <button id="btn" style="position:absolute;left:120px;top:200px;width:150px;height:60px;">Tap me</button>
          <div id="pad" style="position:absolute;left:0;top:300px;width:390px;height:500px;background:#eef;"></div>
          <script>
            window.__touches = [];
            for (const type of ["touchstart", "touchmove", "touchend"]) {
              window.addEventListener(type, (ev) => {
                const t = ev.touches[0] || ev.changedTouches[0];
                window.__touches.push({
                  type,
                  count: ev.touches.length,
                  x: t ? Math.round(t.clientX) : 0,
                  y: t ? Math.round(t.clientY) : 0,
                });
              }, { passive: true });
            }
          </script>
        </body>
      </html>
    `);

    const cfg = resolveConfig({ viewport: viewports.phone });
    const start = Date.now();
    const session = new Session(page, cfg, () => Date.now() - start, { dry: true, fast: true });
    await session.tap("#btn", { duration: 40 });
    await session.swipe({ x: 80, y: 500 }, { x: 310, y: 500 }, { duration: 120, steps: 6 });
    await session.pinch("#pad", { scale: 2, duration: 150, steps: 6, spread: 50 });

    recorded = await page.evaluate(() => {
      return (globalThis as unknown as { __touches: typeof recorded }).__touches;
    });
    eventTypes = session.events.map((e) => e.type);
    const touchEvs = session.events.filter((e) => e.type === "touch");
    touchEventsCount = touchEvs.length;
    maxSimultaneousTouches = touchEvs.reduce(
      (m, e) => (e.type === "touch" ? Math.max(m, e.points.length) : m),
      0,
    );
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
  });

  test("dispatches real CDP touchstart/touchmove/touchend including 2-finger pinch", () => {
    assert.ok(
      recorded.some((e) => e.type === "touchstart"),
      "expected touchstart events",
    );
    assert.ok(
      recorded.some((e) => e.type === "touchmove"),
      "expected touchmove events",
    );
    assert.ok(
      recorded.some((e) => e.type === "touchend"),
      "expected touchend events",
    );
    assert.ok(
      recorded.some((e) => e.type === "touchstart" && e.count >= 2),
      "expected simultaneous 2-finger touchstart from pinch",
    );
    assert.ok(eventTypes.includes("touch"), "expected session manifest touch events");
    assert.ok(touchEventsCount >= 10, `expected >= 10 touch events, got ${touchEventsCount}`);
    assert.equal(maxSimultaneousTouches, 2);
  });
});
