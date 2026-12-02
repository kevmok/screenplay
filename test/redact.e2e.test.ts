import { test, beforeAll, afterAll, describe } from "vitest";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { Effect } from "effect";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas, Image } from "@napi-rs/canvas";
import { Session } from "../src/runner/session.js";
import { measureNow, trackRules } from "../src/runner/track.js";
import { dryRunScenario } from "../src/runner/index.js";
import { defineScenario } from "../src/scenario.js";
import { resolveConfig } from "../src/config.js";
import { planKeyToasts } from "../src/compositor/plan.js";
import { typingHidden } from "../src/compositor/redact.js";
import { silentKeys } from "../src/keys.js";
import type { RecordedEvent, UserScenarioConfig } from "../src/types.js";
import { manifest } from "./helpers.js";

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

async function session(
  opts: { fast?: boolean; config?: UserScenarioConfig; clock?: Date } = {},
): Promise<{ s: Session; page: Page }> {
  const cfg = resolveConfig(
    { viewport: { deviceScaleFactor: 1 }, motion: { scrollDuration: 500 } },
    opts.config,
  );
  const page = await browser!.newPage({
    viewport: { width: cfg.viewport.width, height: cfg.viewport.height },
  });
  // A clock of the page's own, as `clean.clock` installs.
  if (opts.clock) await page.clock.install({ time: opts.clock });
  // tsx wraps named functions in a __name() helper, which the page does not have.
  await page.addInitScript("globalThis.__name = (f) => f");
  const t0 = Date.now();
  const s = new Session(page, cfg, () => Date.now() - t0, { dry: true, fast: opts.fast ?? true });
  await s.goto(app);
  return { s, page };
}

type Track = Extract<RecordedEvent, { type: "track" }>;
const tracks = (s: Session, id: string) =>
  s.events.filter((e): e is Track => e.type === "track" && e.id === id);
const idOf = (s: Session, type: "redact" | "callout") =>
  (s.events.filter((e) => e.type === type).at(-1) as { id: string }).id;

test("a selector redaction covers every match and follows them through a scroll, frame by frame", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session({ fast: false });
  await s.redact(".list li");
  const id = idOf(s, "redact");
  const first = tracks(s, id).at(-1)!;
  // Every row on screen, not only the first.
  assert.ok(first.rects.length > 5, `${first.rects.length} rows covered`);
  const before = tracks(s, id).length;
  await s.scroll({ dy: 300 });
  const during = tracks(s, id).slice(before);
  // The page reported the rows as they moved, not only once the scroll was over.
  assert.ok(during.length >= 10, `${during.length} reports during a 500 ms scroll`);
  const top = (e: Track) => Math.min(...e.rects.map((r) => r.y));
  const steps = during.map(top);
  assert.ok(
    steps.some((y) => y < steps[0] - 50 && y > steps[0] - 250),
    `an in-between position among ${steps.join(", ")}`,
  );
  await page.close();
});

test("a selector redaction covers an element that appears after it", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session();
  await s.redact("[role=status]");
  assert.match(s.drainNotes().join("\n"), /nothing matching \[role=status\] is on screen yet/);
  await s.type({ role: "textbox", name: "Project name" }, "acme-prod");
  await s.click({ role: "button", name: "Create project" });
  await s.waitFor({ text: "Created acme-prod" });
  await s.wait(100);
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
  const shown = tracks(s, idOf(s, "redact")).filter((e) => e.rects.length);
  assert.ok(shown.length >= 1, "the status line was reported once it appeared");
  await page.close();
});

test("a text and a role redaction cover their elements; unredact stops following them", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session();
  await s.redact({ text: "Project 7" });
  const text = idOf(s, "redact");
  // A string hides a longer text that holds it, any case: Project 7 is not Project 70, but there is none.
  assert.equal(tracks(s, text).at(-1)!.rects.length, 1);
  await s.redact({ role: "button", name: "deploy" });
  const role = idOf(s, "redact");
  const r = tracks(s, role).at(-1)!.rects[0];
  const box = (await page.getByRole("button", { name: "Deploy" }).boundingBox())!;
  assert.ok(
    Math.abs(r.x - box.x) < 1 && Math.abs(r.width - box.width) < 1,
    `covered ${JSON.stringify(r)}, the button is ${JSON.stringify(box)}`,
  );
  await s.unredact({ text: "Project 7" });
  assert.ok(s.events.some((e) => e.type === "unredact" && e.id === text));
  // What a screenshot now hides: the button only.
  assert.equal((await Effect.runPromise(s.redactedRectsEffect())).length, 1);
  const n = tracks(s, text).length;
  await s.scroll({ dy: 200 });
  assert.equal(tracks(s, text).length, n, "an ended redaction is not followed");
  await page.close();
});

test("the config's redactions cover the page from its first load, and a new document again", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session({
    config: { redact: ["h1", { role: "button", name: "Create project" }] },
  });
  const ids = s.events.filter((e) => e.type === "redact").map((e) => (e as { id: string }).id);
  assert.equal(ids.length, 2);
  await s.goto(app + "?again");
  await s.click({ role: "link", name: "Projects" });
  for (const id of ids)
    assert.ok(tracks(s, id).at(-1)!.rects.length === 1, `${id} is followed on the new document`);
  // A config redaction lasts the whole take: unredact() with no target leaves it.
  await s.unredact();
  assert.ok(!s.events.some((e) => e.type === "unredact"));
  assert.equal(s.redacting, true);
  await page.close();
});

test("a screenshot's redaction fails when the page cannot be measured, rather than hiding nothing", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session();
  await s.redact("h1");
  assert.equal((await Effect.runPromise(s.redactedRectsEffect())).length, 1);
  await page.close();
  await assert.rejects(
    Effect.runPromise(s.redactedRectsEffect()),
    (e: Error) => (e as { _tag?: string })._tag === "BrowserError",
  );
});

test("a callout follows its element and goes with calloutOff", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session({ fast: false });
  await s.callout({ text: "Project 12" }, "This one", { side: "right" });
  await s.callout({ role: "button", name: "Deploy" }, "Ships it");
  const [a, b] = s.events.filter((e) => e.type === "callout") as Extract<
    RecordedEvent,
    { type: "callout" }
  >[];
  assert.equal(a.text, "This one");
  assert.equal(a.side, "right");
  const y0 = tracks(s, a.id).at(-1)!.rects[0].y;
  await s.scroll({ dy: 200 });
  const y1 = tracks(s, a.id).at(-1)!.rects[0].y;
  assert.ok(Math.abs(y0 - y1 - 200) < 2, `moved from ${y0} to ${y1}`);
  await s.calloutOff({ text: "Project 12" });
  assert.ok(s.events.some((e) => e.type === "calloutOff" && e.id === a.id));
  assert.ok(!s.events.some((e) => e.type === "calloutOff" && e.id === b.id));
  await s.calloutOff();
  assert.ok(s.events.some((e) => e.type === "calloutOff" && e.id === b.id));
  await page.close();
});

test("a point cannot be redacted, and a rect is hidden where it is", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session();
  await assert.rejects(s.redact({ x: 10, y: 10 }), /is a point, which has nothing to hide/);
  await s.redact({ x: 10, y: 20, width: 300, height: 40 });
  assert.deepEqual(tracks(s, idOf(s, "redact")).at(-1)!.rects, [
    { x: 10, y: 20, width: 300, height: 40 },
  ]);
  // A screenshot hides it too, until unredact().
  assert.deepEqual(await Effect.runPromise(s.redactedRectsEffect()), [
    { x: 10, y: 20, width: 300, height: 40 },
  ]);
  await s.unredact();
  assert.deepEqual(await Effect.runPromise(s.redactedRectsEffect()), []);
  await page.close();
});

test("a css= redaction is matched by the page itself, so an element that appears later is hidden from its first frame", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session();
  await s.redact("css=.secret");
  const prefixed = idOf(s, "redact");
  await s.redact(".secret");
  const bare = idOf(s, "redact");
  await page.evaluate(() => {
    const el = document.createElement("div");
    el.className = "secret";
    el.textContent = "4242 4242 4242 4242";
    document.body.prepend(el);
  });
  // What the page finds on its own, with nothing handed in from Node since the element appeared.
  const found = await Effect.runPromise(measureNow(page));
  assert.equal(found[prefixed]?.length, 1, `css=.secret found ${JSON.stringify(found[prefixed])}`);
  assert.deepEqual(found[prefixed], found[bare]);
  await page.close();
});

test("a text redaction covers a text split across elements, matched by the page from the frame it appears in", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session();
  await s.redact("text=Jane Smith");
  const prefixed = idOf(s, "redact");
  await s.redact({ text: "Jane Smith", exact: true });
  const exact = idOf(s, "redact");
  await page.evaluate(() =>
    document.body.insertAdjacentHTML("afterbegin", `<div id="split"><span>Jane</span> Smith</div>`),
  );
  // What the page finds on its own, with nothing handed in from Node since the element appeared.
  const found = await Effect.runPromise(measureNow(page));
  const box = (await page.locator("#split").boundingBox())!;
  for (const id of [prefixed, exact]) {
    assert.equal(found[id]?.length, 1, `${id} found ${JSON.stringify(found[id])}`);
    const r = found[id][0];
    assert.ok(
      Math.abs(r.y - box.y) < 1 && Math.abs(r.height - box.height) < 1,
      `covered ${JSON.stringify(r)}, the text is ${JSON.stringify(box)}`,
    );
  }
  await page.close();
});

test("the page finds a text as getByText does: across children, in the smallest element, there before, added later or changed in place", async (t) => {
  if (skip) return t.skip(skip);
  const page = await browser!.newPage({ viewport: { width: 800, height: 600 } });
  await page.addInitScript("globalThis.__name = (f) => f");
  await page.setContent(`<main>
    <p id="split"><b>Jane</b>
      <i>Smith</i></p>
    <p id="twice">Mail <b>Jane</b> Smith or <i>Jane Smith</i></p>
    <p id="hyphen">Jane Sm&shy;ith</p>
    <p id="edit"><span>Jane</span> <span>Doe</span></p>
    <p id="caps">ALİ</p>
    <script>"Jane Smith"</script>
  </main>`);
  const rules = [
    { id: "any", text: { value: "jane smith" } },
    { id: "exact", text: { value: "Jane Smith", exact: true } },
    { id: "re", text: { source: "Jane\\s+Smith", flags: "" } },
    // İ lower-cases to an i and a dot, so getByText finds "ali" in it.
    { id: "dotted", text: { value: "ali" } },
  ];
  await Effect.runPromise(trackRules(page, rules, () => {}));
  // Boxes as the page reports them, rounded to half a px, so they can be told apart by element.
  const key = (r: { x: number; y: number; width: number; height: number }) =>
    [r.x, r.y, r.width, r.height].map((n) => Math.round(n * 2) / 2).join(",");
  const boxes = (sels: string[]) =>
    page
      .evaluate(
        (sels) => sels.map((sel) => document.querySelector(sel)!.getBoundingClientRect().toJSON()),
        sels,
      )
      .then((rs) => rs.map(key).sort());
  const found = async () => {
    const now = await Effect.runPromise(measureNow(page));
    return Object.fromEntries(rules.map(({ id }) => [id, (now[id] ?? []).map(key).sort()]));
  };
  // Not main: each of its matches is in one of its paragraphs, and the script's text is no text.
  // #twice has a match split across its own children as well as the one in <i>, so both are kept.
  // A regex is tested on the text as it is, so the soft hyphen splits it.
  assert.deepEqual(await found(), {
    any: await boxes(["#split", "#twice", "#twice i", "#hyphen"]),
    exact: await boxes(["#split", "#twice i", "#hyphen"]),
    re: await boxes(["#split", "#twice", "#twice i"]),
    dotted: await boxes(["#caps"]),
  });
  await page.evaluate(() => {
    const main = document.querySelector("main")!;
    main.insertAdjacentHTML("beforeend", `<div id="later"><span>Jane</span> Smith</div>`);
    (document.querySelector("#edit span:last-child")!.firstChild as Text).data = "Smith";
    // Text in a shadow root is its host's.
    const host = document.createElement("p");
    host.id = "shadow";
    host.attachShadow({ mode: "open" }).innerHTML = "<b>Jane</b> Smith";
    main.append(host);
  });
  assert.deepEqual(await found(), {
    any: await boxes(["#split", "#twice", "#twice i", "#hyphen", "#edit", "#later", "#shadow"]),
    exact: await boxes(["#split", "#twice i", "#hyphen", "#edit", "#later", "#shadow"]),
    re: await boxes(["#split", "#twice", "#twice i", "#edit", "#later", "#shadow"]),
    dotted: await boxes(["#caps"]),
  });
  await page.close();
});

test("a selector the page cannot follow on its own fails the redaction, rather than leaving an element showing", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session();
  await assert.rejects(s.redact(".list >> li"), /the page cannot follow on its own/);
  await assert.rejects(s.redact("xpath=//h1"), /the page cannot follow on its own/);
  await assert.rejects(s.redact("h1["), /not a CSS selector the page can match/);
  assert.equal(s.redacting, false);
  // text= is matched by the page as { text } is, and its words stay out of the log.
  await s.redact("text=Project 7");
  assert.equal(tracks(s, idOf(s, "redact")).at(-1)!.rects.length, 1);
  assert.equal(
    (s.events.filter((e) => e.type === "redact").at(-1) as { target: string }).target,
    "text=•••",
  );
  await s.unredact("text=Project 7");
  assert.ok(s.events.some((e) => e.type === "unredact" && e.id === idOf(s, "redact")));
  await page.close();
});

test("the config's redaction of a selector the page cannot follow fails the first step", async (t) => {
  if (skip) return t.skip(skip);
  const cfg = resolveConfig({ viewport: { deviceScaleFactor: 1 }, redact: [".list >> li"] });
  const page = await browser!.newPage({
    viewport: { width: cfg.viewport.width, height: cfg.viewport.height },
  });
  await page.addInitScript("globalThis.__name = (f) => f");
  const s = new Session(page, cfg, () => 0, { dry: true, fast: true });
  await assert.rejects(s.goto(app), /the page cannot follow on its own/);
  // Again on the next step: a take never runs without the redactions its config asked for.
  await assert.rejects(s.startRecording(), /the page cannot follow on its own/);
  await page.close();
});

test("typing while anything is redacted reaches the page, but not the key overlay or the step's text", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session({ fast: false, config: { keys: { mode: "all" } } });
  await s.redact("h1");
  await s.type("#name", "SECRET", { wpm: 1200, settle: 0 });
  await s.press("x", { settle: 0 });
  assert.equal(await page.inputValue("#name"), "SECRETx");
  const keys = s.events.filter(
    (e): e is Extract<RecordedEvent, { type: "key" }> => e.type === "key",
  );
  assert.deepEqual(
    keys.map((e) => [e.key, e.show]),
    [...Array(7)].map(() => ["•", false]),
  );
  const steps = s.events.filter(
    (e): e is Extract<RecordedEvent, { type: "step" }> => e.type === "step",
  );
  assert.deepEqual(
    steps.slice(-2).map((e) => e.detail),
    ["•••", "•"],
  );
  // A shortcut is no secret typed: it still shows.
  await s.press("Enter", { settle: 0 });
  const last = <T extends RecordedEvent["type"]>(type: T) =>
    s.events.filter((e): e is Extract<RecordedEvent, { type: T }> => e.type === type).at(-1)!;
  assert.equal(last("key").key, "Enter");
  // Once nothing is redacted, typing shows again.
  await s.unredact();
  await s.type(null, "ok", { wpm: 1200, settle: 0 });
  assert.equal(last("step").detail, "ok");
  assert.equal(last("key").key, "k");
  await page.close();
});

test("a key pressed by its code while anything is redacted types into the page, but stays off the log, the overlay and the step's text", async (t) => {
  if (skip) return t.skip(skip);
  const { s, page } = await session({ config: { keys: { mode: "all" } } });
  await s.redact("h1");
  await page.focus("#name");
  const codes = [
    "KeyS",
    "KeyE",
    "KeyC",
    "KeyR",
    "KeyE",
    "KeyT",
    "Shift+Digit1",
    "Shift+KeyS",
    "Space",
  ];
  for (const key of codes) await s.press(key, { settle: 0 });
  assert.equal(await page.inputValue("#name"), "secret!S ");
  const keys = s.events.filter(
    (e): e is Extract<RecordedEvent, { type: "key" }> => e.type === "key",
  );
  assert.deepEqual(
    keys.map((e) => [e.key, e.show]),
    codes.map(() => ["•", false]),
  );
  const steps = s.events.filter(
    (e): e is Extract<RecordedEvent, { type: "step" }> => e.type === "step" && e.name === "press",
  );
  assert.deepEqual(
    steps.map((e) => e.detail),
    codes.map(() => "•"),
  );
  const m = manifest(s.events, { config: { keys: { mode: "all" } } });
  assert.deepEqual(planKeyToasts(m.events, m.config, typingHidden(m, m.config)), []);
  // A shortcut is no secret typed: it still shows.
  await s.press("Control+KeyA", { settle: 0 });
  assert.equal(s.events.filter((e) => e.type === "key").at(-1)!.key, "Control+KeyA");
  await page.close();
});

describe("the keys a redaction leaves showing", () => {
  /** Each key that typed something, and what a key that does type typed. */
  let typing: string[] = [];
  let typesS: string | undefined;
  // About 130 presses, each with a read of what it typed: browser work, done before the test reads it.
  beforeAll(async () => {
    if (skip) return;
    const page = await browser!.newPage();
    await page.setContent("<textarea></textarea>");
    // What the page is given to insert as text, as a key that types a character gives it.
    await page.evaluate(() => {
      document.body.dataset.typed = "";
      document.querySelector("textarea")!.addEventListener("beforeinput", (e) => {
        if (e.inputType === "insertText") document.body.dataset.typed += e.data ?? "";
      });
    });
    const typed = async (key: string) => {
      await page.focus("textarea");
      await page.keyboard.press(key);
      return page.evaluate(() => {
        const text = document.body.dataset.typed;
        document.body.dataset.typed = "";
        return text;
      });
    };
    const chords = ["Control", "Alt", "Meta", "ControlOrMeta"].flatMap((m) =>
      ["KeyS", "Digit1", "Space", "Slash"].map((k) => `${m}+${k}`),
    );
    for (const key of [...[...silentKeys].flatMap((k) => [k, `Shift+${k}`]), ...chords]) {
      const text = await typed(key);
      if (text) typing.push(`${key} typed ${JSON.stringify(text)}`);
    }
    typesS = await typed("Shift+KeyS");
    await page.close();
  }, 60_000);

  test("every key the session leaves showing while anything is redacted types nothing in Playwright, alone or with Shift", (t) => {
    if (skip) return t.skip(skip);
    assert.deepEqual(typing, []);
    // The check sees a key that does type.
    assert.equal(typesS, "S");
  });
});

test("a dry run's screenshot of the failure hides what the scenario redacts, as its other screenshots do", async (t) => {
  if (skip) return t.skip(skip);
  const out = mkdtempSync(join(tmpdir(), "screenplay-redact-"));
  try {
    // Black and white stripes: anything left of them spans the whole range.
    const html = join(out, "secret.html");
    writeFileSync(
      html,
      `<body style="margin:0;background:#fff"><div class="secret" style="position:absolute;left:100px;top:100px;width:400px;height:120px;background:repeating-linear-gradient(90deg,#000 0 8px,#fff 8px 16px)"></div></body>`,
    );
    const scenario = defineScenario(
      { redact: { style: "solid", targets: [".secret"] }, viewport: { width: 1280, height: 720 } },
      async (s) => {
        await s.goto(pathToFileURL(html).href);
        await s.mark("shown");
        throw new Error("a deliberate failure");
      },
    );
    const res = await dryRunScenario(scenario, { outDir: out, fast: true });
    assert.match(res.error ?? "", /a deliberate failure/);
    const spread = (file: string) => {
      const img = new Image();
      img.src = readFileSync(join(out, "dry-run", file));
      const k = img.width / 1280;
      const g = createCanvas(img.width, img.height).getContext("2d");
      g.drawImage(img, 0, 0);
      const px = g.getImageData(
        Math.round(120 * k),
        Math.round(120 * k),
        Math.round(360 * k),
        Math.round(80 * k),
      ).data;
      let lo = 255,
        hi = 0;
      for (let i = 0; i < px.length; i += 4) {
        lo = Math.min(lo, px[i]);
        hi = Math.max(hi, px[i]);
      }
      return hi - lo;
    };
    const shown = res.steps.find((st) => st.name === "mark")!;
    const failed = res.steps.find((st) => st.name === "error")!;
    assert.ok(spread(shown.file) < 30, `the step's screenshot spans ${spread(shown.file)}`);
    assert.ok(spread(failed.file) < 30, `the failure's screenshot spans ${spread(failed.file)}`);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("a dry run's screenshots hide what the scenario redacts", async (t) => {
  if (skip) return t.skip(skip);
  const out = mkdtempSync(join(tmpdir(), "screenplay-redact-"));
  try {
    const scenario = defineScenario(
      { redact: [".list li"], viewport: { width: 1280, height: 720 } },
      async (s) => {
        await s.goto(app);
        await s.mark("shown");
      },
    );
    const res = await dryRunScenario(scenario, { outDir: out, fast: true });
    assert.equal(res.error, undefined);
    const page = await browser!.newPage({ viewport: { width: 1280, height: 720 } });
    await page.goto(app);
    const box = (await page.locator(".list li").nth(1).boundingBox())!;
    await page.close();
    const img = new Image();
    img.src = readFileSync(join(out, "dry-run", res.steps[0].file));
    const k = img.width / 1280;
    const g = createCanvas(img.width, img.height).getContext("2d");
    g.drawImage(img, 0, 0);
    const px = g.getImageData(
      Math.round(box.x * k),
      Math.round((box.y + 10) * k),
      Math.round(70 * k),
      Math.max(1, Math.round((box.height - 20) * k)),
    ).data;
    let lo = 255,
      hi = 0;
    for (let i = 0; i < px.length; i += 4) {
      lo = Math.min(lo, px[i]);
      hi = Math.max(hi, px[i]);
    }
    assert.ok(hi - lo < 110, `the row's text spans ${lo} to ${hi}`);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("on a page with a clock of its own, where a redacted element was is timed on the take's clock", async (t) => {
  if (skip) return t.skip(skip);
  const { s } = await session({ fast: false, clock: new Date("2026-06-09T09:30:00Z") });
  await s.redact(".list li");
  const id = idOf(s, "redact");
  await s.scroll({ dy: 300 });
  const end = s.events.at(-1)!.t;
  // Each report lands inside the take, so a frame hides where the rows were as it was captured.
  for (const e of tracks(s, id))
    assert.ok(e.t >= 0 && e.t <= end + 50, `a report at ${e.t} ms in a take of ${end} ms`);
});
