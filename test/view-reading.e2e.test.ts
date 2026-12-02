import { assert, describe, it } from "@effect/vitest";
import { afterAll, beforeAll } from "vitest";
import { existsSync } from "node:fs";
import { Effect } from "effect";
import { chromium, type Browser, type Page } from "playwright";
import { resolveConfig } from "../src/config.js";
import { formatObservation, observe } from "../src/observe.js";
import { addressFor, stepToCode } from "../src/runner/live.js";
import { Session } from "../src/runner/session.js";
import type { RecordedEvent } from "../src/types.js";

const noChromium = !existsSync(chromium.executablePath());
let browser: Browser | undefined;

beforeAll(async () => {
  if (!noChromium) browser = await chromium.launch({ headless: true });
});
afterAll(async () => browser?.close());

/** A page with this markup, in a tab closed with the test's scope. */
const tab = (html: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const page = await browser!.newPage({ viewport: { width: 1280, height: 800 } });
      // tsx wraps named functions in a __name() helper, which the page does not have.
      await page.addInitScript("globalThis.__name = (f) => f");
      await page.setContent(html);
      return page;
    }),
    (page) => Effect.promise(() => page.close()),
  );

const look = (page: Page) => Effect.promise(() => observe(page));
const listed = (o: Awaited<ReturnType<typeof observe>>) => o.elements.filter((e) => e.label);
const codeFor = (page: Page, el: Parameters<typeof addressFor>[1]) =>
  addressFor(page, el).pipe(Effect.map((target) => stepToCode({ verb: "click", target })));

const NAMES = `
<style>.req::before { content: "* "; }</style>
<main>
  <a href="#/p/docs"><span aria-hidden="true">A</span> <span>docs</span> <span>acme/docs</span> <span>Ready</span></a>
  <button><svg aria-hidden="true" width="10" height="10"><title>plus</title></svg>New project<span style="display:none"> (hidden)</span></button>
  <button aria-labelledby="del-label"><span aria-hidden="true">x</span></button><span id="del-label">Delete <span aria-hidden="true">X</span>row</span>
  <a href="#home"><img alt="Harbor" width="10" height="10" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="> Home</a>
  <h2>Deployments <span aria-hidden="true">#</span></h2>
  <input type="submit" value="Go">
  <label>Region <select><option>Frankfurt</option></select></label>
  <input type="search" aria-label="Search projects">
  <input type="number" aria-label="Replicas">
  <button class="req">Name</button>
  <div><select multiple aria-label="Regions"><option>Frankfurt</option><option>Oregon</option></select></div>
</main>`;

const RADIOS = `
<style>
  .seg label { position: relative; display: inline-flex; padding: 8px 16px; }
  .seg input { position: absolute; inset: 0; margin: 0; opacity: 0; }
  .sr { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); }
</style>
<main>
  <fieldset class="seg"><legend>Framework</legend>
    <label><span aria-hidden="true">N</span>Next.js<input type="radio" name="fw" value="next" checked></label>
    <label><span aria-hidden="true">A</span>Astro<input type="radio" name="fw" value="astro"></label>
  </fieldset>
  <label class="remember"><input type="checkbox" class="sr">Remember me</label>
</main>`;

const DIALOG = `
<style>
  body { margin: 0; font: 16px system-ui; }
  header { padding: 16px; }
  h1.middle { position: absolute; top: 380px; left: 0; right: 0; margin: 0; text-align: center; }
  .scrim { position: fixed; inset: 0; z-index: 1; background: rgb(0 0 0 / 0.3); }
  .dialog { position: fixed; left: 50%; top: 50%; translate: -50% -50%; z-index: 2; width: 400px; padding: 20px; background: white; }
  .regions { position: fixed; left: 50%; top: calc(50% + 40px); z-index: 3; width: 200px; background: white; }
  .regions [role=option] { height: 32px; }
</style>
<header><a href="#home">Home</a></header>
<main><h1 class="middle">Projects</h1><button>New project</button></main>
<div class="scrim"></div>
<div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dlg-title">
  <h2 id="dlg-title">Create project <span aria-hidden="true">✦</span></h2>
  <button aria-haspopup="listbox" aria-expanded="true">Region</button> <button>Cancel</button> <button>Create</button>
</div>
<div class="regions" role="listbox" aria-label="Regions">
  <div role="option">Frankfurt</div><div role="option">Oregon</div><div role="option">Tokyo</div><div role="option">Sydney</div>
</div>`;

describe.skipIf(noChromium)("what the view reads off a page", () => {
  it.live("names an element the way getByRole does, without its hidden text", () =>
    Effect.gen(function* () {
      const page = yield* tab(NAMES);
      const els = listed(yield* look(page));
      assert.deepStrictEqual(
        els.map((e) => `${e.role} ${e.name}`),
        [
          "link docs acme/docs Ready",
          "button New project",
          "button Delete row",
          "link Harbor Home",
          "heading Deployments",
          "button Go",
          "combobox Region",
          "searchbox Search projects",
          "spinbutton Replicas",
          "button * Name",
          "listbox Regions",
        ],
      );
      // Each one is the element Playwright finds by that role and name, so a journaled step replays.
      for (const e of els)
        assert.strictEqual(
          yield* Effect.promise(() =>
            page.getByRole(e.role as any, { name: e.name, exact: true }).count(),
          ),
          1,
          `${e.role} ${e.name}`,
        );
    }),
  );

  it.live("journals a found link and a numbered search field by role and name", () =>
    Effect.gen(function* () {
      const page = yield* tab(NAMES);
      const els = listed(yield* look(page));
      const link = els.find((e) => e.role === "link" && e.name.includes("acme/docs"))!;
      assert.strictEqual(
        yield* codeFor(page, link),
        'await s.click({ role: "link", name: "docs acme/docs Ready" });',
      );
      const search = els.find((e) => e.name === "Search projects")!;
      assert.strictEqual(
        yield* codeFor(page, search),
        'await s.click({ role: "searchbox", name: "Search projects" });',
      );
    }),
  );

  it.live("lists a radio or checkbox its label draws, and a click on it lands on the label", () =>
    Effect.gen(function* () {
      const page = yield* tab(RADIOS);
      const els = listed(yield* look(page));
      const labelBox = (selector: string) =>
        Effect.promise(async () => (await page.locator(selector).boundingBox())!);
      const lines = formatObservation(yield* look(page));
      assert.include(lines, '  1 radio "Next.js" [on]');
      assert.include(lines, '  2 radio "Astro" [off]');
      assert.include(lines, '  3 checkbox "Remember me" [off]');
      // Each is where the viewer sees it: the label's box, not the input's.
      for (const [name, selector] of [
        ["Astro", ".seg label:nth-of-type(2)"],
        ["Remember me", "label.remember"],
      ]) {
        const el = els.find((e) => e.name === name)!;
        const box = yield* labelBox(selector);
        assert.deepStrictEqual(
          [el.x, el.y, el.width, el.height],
          [box.x, box.y, box.width, box.height].map(Math.round),
          name,
        );
      }
      assert.strictEqual(
        yield* codeFor(
          page,
          els.find((e) => e.name === "Remember me")!,
        ),
        'await s.click({ role: "checkbox", name: "Remember me" });',
      );

      const s = new Session(
        page,
        resolveConfig({ viewport: { deviceScaleFactor: 1 } }),
        () => Date.now(),
        { dry: true, fast: true, rehearsal: true },
      );
      const pressedAt = () =>
        [...s.events]
          .reverse()
          .find((e): e is Extract<RecordedEvent, { type: "mousedown" }> => e.type === "mousedown")!;
      for (const [name, role, selector, input] of [
        ["Astro", "radio", ".seg label:nth-of-type(2)", "input[value=astro]"],
        ["Remember me", "checkbox", "label.remember", "input.sr"],
      ]) {
        yield* s.clickEffect({ role, name });
        assert.isTrue(
          yield* Effect.promise(() => page.locator(input).isChecked()),
          `${name} is checked`,
        );
        const box = yield* labelBox(selector);
        const at = pressedAt();
        assert.deepStrictEqual(
          [Math.round(at.x), Math.round(at.y)],
          [Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)],
          `${name} was clicked on its label`,
        );
      }
    }),
  );

  it.live(
    "with a dialog open, lists what is in it or on top of it, and says the rest is left out",
    () =>
      Effect.gen(function* () {
        const page = yield* tab(DIALOG);
        const obs = yield* look(page);
        assert.strictEqual(obs.dialog?.name, "Create project");
        const lines = formatObservation(obs);
        assert.deepStrictEqual(lines.slice(1), [
          `dialog open: "Create project". What is behind it is left out (${obs.behind} elements).`,
          'dialog "Create project"',
          '  1 heading "Create project"',
          '  2 button "Region" [expanded] (opens listbox)',
          '  3 button "Cancel"',
          '  4 button "Create"',
          'listbox "Regions"',
          '  5 option "Frankfurt"',
          '  6 option "Oregon"',
          '  7 option "Tokyo"',
          '  8 option "Sydney"',
        ]);
        // The page's link, heading and button, all under the scrim. The heading sits in the middle,
        // under the dialog's own box.
        assert.strictEqual(obs.behind, 3);
      }),
  );
});
