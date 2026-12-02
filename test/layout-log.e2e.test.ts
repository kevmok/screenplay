import { assert, describe, it } from "@effect/vitest";
import { afterAll, beforeAll } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { chromium, type Browser } from "playwright";
import { readLayoutLog } from "../src/layout-log.js";
import { layoutReader, layoutWriter } from "../src/runner/layout-writer.js";

const noChromium = !existsSync(chromium.executablePath());
let browser: Browser | undefined;

beforeAll(async () => {
  if (!noChromium) browser = await chromium.launch({ headless: true });
});
afterAll(async () => browser?.close());

const tab = (html: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const page = await browser!.newPage({ viewport: { width: 800, height: 600 } });
      // tsx wraps named functions in a __name() helper, which the page does not have.
      await page.addInitScript("globalThis.__name = (f) => f");
      await page.setContent(html);
      return page;
    }),
    (page) => Effect.promise(() => page.close()),
  );

const PAGE = `
<style>body { margin: 0; font: 14px sans-serif } .card { margin: 20px; padding: 40px; width: 600px } .far { margin-top: 1200px }</style>
<section aria-label="Live deployment" class="card"><p>Live in Washington</p></section>
<div role="group" aria-label="Builds"><button>Promote</button><button>Promote</button></div>
<ul><li>No name, so not kept</li></ul>
<button class="far">Below the fold</button>`;

describe.skipIf(noChromium)("the layout log", () => {
  it.live("keeps the named elements on screen with their boxes, and what of them is drawn", () =>
    Effect.gen(function* () {
      const page = yield* tab(PAGE);
      const read = yield* Effect.promise(() => layoutReader(page)());
      assert.isNotNull(read);
      const els = read!.elements;
      const live = els.find((e) => e.role === "region")!;
      assert.strictEqual(live.name, "Live deployment");
      assert.deepStrictEqual([live.box.x, live.box.y, live.box.width], [20, 20, 680]);
      // It paints nothing, so a zoom frames its text, inside its padding.
      assert.isDefined(live.ink);
      assert.isBelow(live.ink!.width, 600);
      assert.deepStrictEqual(
        els.filter((e) => e.name === "Promote").map((e) => e.nth),
        [1, 2],
      );
      assert.isUndefined(
        els.find((e) => e.name === "Below the fold"),
        "off screen",
      );
      assert.isUndefined(
        els.find((e) => e.role === "list"),
        "no name",
      );
    }),
  );

  it.live("writes only what changed, and nothing for a page as it was", () =>
    Effect.gen(function* () {
      const page = yield* tab(PAGE);
      const dir = mkdtempSync(join(tmpdir(), "layout-"));
      let now = 0;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const log = yield* layoutWriter(page, join(dir, "layout.jsonl"), () => now, {
            width: 800,
            height: 600,
          });
          // A read is timed as it starts, once the reads before it are done.
          log.snapshot("start");
          yield* Effect.sleep("200 millis");
          now = 500;
          log.snapshot("click");
          yield* Effect.sleep("200 millis");
          yield* Effect.promise(() => page.evaluate(() => window.scrollTo(0, 2000)));
          now = 900;
          log.snapshot("scroll");
        }),
      );
      const layout = (yield* readLayoutLog(dir))!;
      assert.deepStrictEqual(
        layout.snapshots.map((s) => [s.t, s.why]),
        [
          [0, "start"],
          [900, "scroll"],
        ],
      );
      assert.deepStrictEqual(
        layout.snapshots[1].elements.map((e) => e.name),
        ["Below the fold"],
      );
    }),
  );
});
