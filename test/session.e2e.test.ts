import { test, beforeAll, afterAll } from "vitest";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { Session } from "../src/runner/session.js";
import { resolveConfig } from "../src/config.js";
import type { RecordedEvent } from "../src/types.js";

const app = pathToFileURL(resolve("test/fixtures/app.html")).href;
let browser: Browser | undefined;
let skip: string | false = false;

beforeAll(async () => {
  try {
    browser = await chromium.launch({ headless: true });
  } catch (e) {
    skip = `Chromium is not installed: ${(e as Error).message.split("\n")[0]}`;
  }
});
afterAll(async () => browser?.close());

async function session(fast: boolean, rehearsal = fast): Promise<{ s: Session; page: Page }> {
  const cfg = resolveConfig({ viewport: { deviceScaleFactor: 1 } });
  const page = await browser!.newPage({ viewport: { width: cfg.viewport.width, height: cfg.viewport.height } });
  // tsx wraps named functions in a __name() helper, which the page does not have. The built package is plain tsc output.
  await page.addInitScript("globalThis.__name = (f) => f");
  const t0 = Date.now();
  const s = new Session(page, cfg, () => Date.now() - t0, { dry: true, fast, rehearsal });
  await page.goto(app);
  return { s, page };
}

const last = <T extends RecordedEvent["type"]>(events: RecordedEvent[], type: T) =>
  [...events].reverse().find((e) => e.type === type) as Extract<RecordedEvent, { type: T }> | undefined;

test("zooming onto a full-width paragraph frames its text, not its box", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session(true);
  await s.type({ role: "textbox", name: "Project name" }, "acme-prod");
  await s.click({ role: "button", name: "Create project" });
  await s.waitFor({ text: "Created acme-prod" });
  await s.zoom({ text: "Created acme-prod" });
  const z = last(s.events, "zoom")!;
  assert.ok(z.target.scale > 1.5, `zoomed x${z.target.scale}`);
  // Centred on the words at the left, not the middle of the full-width box.
  assert.ok(z.target.cx < 400, `centred at x=${z.target.cx}`);
  assert.deepEqual(s.drainNotes(), []);
  await page.close();
});

test("zooming onto something too big to fit warns and uses the usual scale", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session(true);
  await s.zoom("main");
  assert.equal(last(s.events, "zoom")!.target.scale, resolveConfig().zoom.autoScale);
  assert.match(s.drainNotes().join("\n"), /too big to zoom onto whole/);
  await page.close();
});

test("typing into something that is not a text field fails a rehearsal", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session(true);
  await assert.rejects(s.type({ role: "heading", name: "Create a project" }, "x"), /is not a text field/);
  await page.close();
});

test("a recording keeps going and warns instead", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session(false);
  await s.type({ role: "heading", name: "Create a project" }, "x", { wpm: 2000 });
  assert.match(s.drainNotes().join("\n"), /is not a text field/);
  await page.close();
});

test("a fast dry run keeps going like a recording", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session(true, false);
  await s.type({ role: "heading", name: "Create a project" }, "x");
  assert.match(s.drainNotes().join("\n"), /is not a text field/);
  await page.close();
});

test("a spotlight follows its element when the page scrolls", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session(true);
  await s.spotlight({ text: "Project 12" });
  const before = last(s.events, "spotlight")!.rect!;
  await s.scroll({ dy: 300 });
  const after = last(s.events, "spotlight")!.rect!;
  assert.ok(Math.abs(before.y - after.y - 300) < 2, `moved from ${before.y} to ${after.y}`);
  await page.close();
});

test("a spotlight on a button covers the whole button", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session(true);
  await s.spotlight({ role: "button", name: "Create project" });
  const box = await page.getByRole("button", { name: "Create project" }).boundingBox();
  const r = last(s.events, "spotlight")!.rect!;
  assert.ok(Math.abs(r.width - box!.width) < 1 && Math.abs(r.height - box!.height) < 1);
  await page.close();
});

test("spotlights, captions and the address are logged for the renderer", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session(true);
  await s.startRecording();
  await s.spotlight({ role: "button", name: "Create project" });
  await s.caption("Create a project");
  await s.spotlightOff();
  await page.evaluate(() => history.pushState({}, "", "#projects"));
  const spot = s.events.find((e) => e.type === "spotlight") as Extract<RecordedEvent, { type: "spotlight" }>;
  assert.ok(spot.rect && spot.rect.width > 20 && spot.rect.width < 300);
  assert.equal(last(s.events, "spotlight")!.rect, null);
  assert.equal(last(s.events, "caption")!.text, "Create a project");
  const urls = s.events.filter((e) => e.type === "url").map((e) => (e as { url: string }).url);
  assert.ok(urls[0].endsWith("app.html"));
  assert.ok(urls.at(-1)!.endsWith("#projects"));
  await page.close();
});
