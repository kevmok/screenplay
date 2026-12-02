import { afterAll, beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import { captureArgs } from "../src/browser.js";
import { sessionMismatch, type SessionInfo } from "../src/runner/session-store.js";
import { resolveConfig } from "../src/config.js";
import { overlayFontFiles } from "../src/compositor/fonts.js";

const session = (
  browser: Partial<NonNullable<SessionInfo["browser"]>> = {},
  extra: Partial<SessionInfo> = {},
): SessionInfo => ({
  pid: 1,
  port: 9222,
  cdpUrl: "http://127.0.0.1:9222",
  userDataDir: "/tmp/p",
  startedAt: "",
  ready: true,
  browser: { headless: true, args: [], deviceScaleFactor: 2, ...browser },
  ...extra,
});

test("a scenario with default browser settings records in the session", () => {
  assert.equal(sessionMismatch(session(), resolveConfig().browser, 2), null);
});

test("settings fixed at browser start keep a take out of the session", () => {
  const cfg = (b: object) => resolveConfig({ browser: b }).browser;
  assert.match(sessionMismatch(session(), resolveConfig().browser, 3)!, /3x .* 2x/);
  assert.match(
    sessionMismatch(session({ locale: "de-DE" }), cfg({ locale: "en-US" }), 2)!,
    /locale/,
  );
  assert.match(sessionMismatch(session(), cfg({ colorScheme: "dark" }), 2)!, /colour scheme/);
  assert.match(sessionMismatch(session(), cfg({ userDataDir: "/tmp/other" }), 2)!, /profile/);
  assert.match(sessionMismatch(session(), cfg({ args: ["--lang=fr"] }), 2)!, /args/);
  assert.match(sessionMismatch(session(), cfg({ headless: false }), 2)!, /visible/);
  assert.match(sessionMismatch(session({}, { ready: false }), cfg({}), 2)!, /logging in/);
  assert.match(sessionMismatch(session({}, { browser: undefined }), cfg({}), 2)!, /older/);
});

test("a storage state the session already loaded is no reason to launch fresh", () => {
  const state = "auth/state.json";
  const cfg = resolveConfig({ browser: { storageState: state } }).browser;
  assert.equal(sessionMismatch(session({ storageState: resolve(state) }), cfg, 2), null);
  assert.match(sessionMismatch(session(), cfg, 2)!, /storage state/);
});

test("screenshots follow the tab's own scale, so a dry run ignores the browser's", () => {
  assert.equal(sessionMismatch(session(), resolveConfig().browser, undefined), null);
});

test("the browser's device scale is forced unless the scenario sets its own", () => {
  assert.ok(captureArgs(2).includes("--force-device-scale-factor=2"));
  assert.ok(
    !captureArgs(2, ["--force-device-scale-factor=1"]).some((a) =>
      a.startsWith("--force-device-scale-factor"),
    ),
  );
  assert.ok(!captureArgs(2, ["--disable-gpu"]).includes("--enable-gpu"));
});

describe("in a browser started with the capture args", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true, args: captureArgs(2) });
  }, 30_000);
  afterAll(() => browser?.close());

  test("the screencast delivers device pixels with the forced scale", async () => {
    const context = await browser.newContext({
      viewport: { width: 400, height: 300 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    await page.setContent("<body style='background:#08f'>hi</body>");
    const cdp = await context.newCDPSession(page);
    const frame = new Promise<{ data: string }>((r) => cdp.once("Page.screencastFrame", r));
    await cdp.send("Page.startScreencast", { format: "png" });
    await page.evaluate(() => (document.body.style.background = "#f80"));
    const buf = Buffer.from((await frame).data, "base64");
    assert.deepEqual([buf.readUInt32BE(16), buf.readUInt32BE(20)], [800, 600]);
  });
});

test("the overlay font ships with the package", () => {
  const files = overlayFontFiles();
  assert.deepEqual(
    files.map((f) => f.weight),
    ["500", "600", "700"],
  );
  for (const f of files) assert.ok(existsSync(f.path));
});
