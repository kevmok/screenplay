import { test, beforeAll, afterAll } from "vitest";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { Session, fitScale } from "../src/runner/session.js";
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
  const page = await browser!.newPage({
    viewport: { width: cfg.viewport.width, height: cfg.viewport.height },
  });
  // tsx wraps named functions in a __name() helper, which the page does not have. The built package is plain tsc output.
  await page.addInitScript("globalThis.__name = (f) => f");
  const t0 = Date.now();
  const s = new Session(page, cfg, () => Date.now() - t0, { dry: true, fast, rehearsal });
  await page.goto(app);
  return { s, page };
}

const last = <T extends RecordedEvent["type"]>(events: RecordedEvent[], type: T) =>
  [...events].reverse().find((e) => e.type === type) as
    | Extract<RecordedEvent, { type: T }>
    | undefined;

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
  await assert.rejects(
    s.type({ role: "heading", name: "Create a project" }, "x"),
    /is not a text field/,
  );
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
  const spot = s.events.find((e) => e.type === "spotlight") as Extract<
    RecordedEvent,
    { type: "spotlight" }
  >;
  assert.ok(spot.rect && spot.rect.width > 20 && spot.rect.width < 300);
  assert.equal(last(s.events, "spotlight")!.rect, null);
  assert.equal(last(s.events, "caption")!.text, "Create a project");
  const urls = s.events.filter((e) => e.type === "url").map((e) => (e as { url: string }).url);
  assert.ok(urls[0].endsWith("app.html"));
  assert.ok(urls.at(-1)!.endsWith("#projects"));
  await page.close();
});

/** Cards, filled, outlined and shadowed, in a full-width row that draws nothing itself, a divided list row, and a paragraph by an accent bar. */
const cards = `<!doctype html><body style="margin:0;font:16px system-ui,sans-serif;background:#f1f3f8">
  <div id="cards" style="display:flex;gap:16px;padding:40px">
    <a href="#" style="width:220px;padding:24px;background:#fff;border-radius:12px;color:#111;text-decoration:none"><b>docs</b><div>acme/docs</div></a>
    <div style="width:220px;padding:24px;border:1px solid #d0d4dc;border-radius:12px"><b>api</b></div>
    <div style="width:220px;padding:24px;box-shadow:0 1px 3px rgb(0 0 0 / 0.2);border-radius:12px"><b>web</b></div>
    <div style="width:220px;padding:24px;background:#000;color:#fff;border-radius:12px"><b>cli</b></div>
  </div>
  <ul id="rows" style="list-style:none;margin:0;padding:0 40px"><li style="padding:14px 0;border-bottom:1px solid #ddd">Project 12</li></ul>
  <div id="note" style="padding:24px 40px"><div style="border-left:3px solid #36f;background:rgb(255 255 255 / 0)"><p style="margin:0;padding-left:12px">Short words.</p></div></div>
</body>`;

const union = (rs: { x: number; y: number; width: number; height: number }[]) => {
  const x = Math.min(...rs.map((r) => r.x)),
    y = Math.min(...rs.map((r) => r.y));
  return {
    x,
    y,
    width: Math.max(...rs.map((r) => r.x + r.width)) - x,
    height: Math.max(...rs.map((r) => r.y + r.height)) - y,
  };
};

test("a spotlight and a zoom on a row of cards take in the cards' edges", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session(true);
  await page.setContent(cards);
  const want = union(
    await page
      .locator("#cards > *")
      .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON())),
  );
  await s.spotlight("#cards");
  const r = last(s.events, "spotlight")!.rect!;
  for (const k of ["x", "y", "width", "height"] as const)
    assert.ok(Math.abs(r[k] - want[k]) < 1, `spotlight ${k} ${r[k]}, the cards ${want[k]}`);
  await s.zoom("#cards");
  const z = last(s.events, "zoom")!.target;
  assert.ok(
    Math.abs(z.cx - (want.x + want.width / 2)) < 1 &&
      Math.abs(z.cy - (want.y + want.height / 2)) < 1,
    `zoom centred at ${z.cx},${z.cy}`,
  );
  assert.ok(
    Math.abs(z.scale - fitScale(want, s.config.viewport, s.config.zoom.margin)) < 1e-6,
    `zoom x${z.scale}`,
  );
  await page.close();
});

test("a divider, an accent bar or a clear background does not widen what is framed", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session(true);
  await page.setContent(cards);
  for (const target of ["#rows", "#note"]) {
    await s.spotlight(target);
    const r = last(s.events, "spotlight")!.rect!;
    assert.ok(r.width < 200, `${target} framed ${r.width}px wide, more than its words`);
  }
  await page.close();
});

test("a manual zoom follows the cursor only when asked to", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session(true);
  await s.zoom({ role: "button", name: "Create project" });
  assert.equal(last(s.events, "zoom")!.follow, false);
  await s.zoom({ role: "button", name: "Deploy" }, { follow: true });
  assert.equal(last(s.events, "zoom")!.follow, true);
  await page.close();
});
