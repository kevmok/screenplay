import { assert, describe, it } from "@effect/vitest";
import { afterAll, beforeAll } from "vitest";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Effect } from "effect";
import { chromium, type Browser } from "playwright";
import { findIn } from "../src/code-mode/api.js";
import { formatObservation, observe } from "../src/observe.js";
import { goneMessage, pageData, refind } from "../src/page-data.js";
import { addressFor, stepToCode } from "../src/runner/live.js";

const builds = pathToFileURL(resolve("test/fixtures/builds.html")).href;
const noChromium = !existsSync(chromium.executablePath());
let browser: Browser | undefined;

beforeAll(async () => {
  if (!noChromium) browser = await chromium.launch({ headless: true });
});
afterAll(async () => browser?.close());

const tab = Effect.acquireRelease(
  Effect.promise(async () => {
    const page = await browser!.newPage({ viewport: { width: 1280, height: 800 } });
    // tsx wraps named functions in a __name() helper, which the page does not have.
    await page.addInitScript("globalThis.__name = (f) => f");
    await page.goto(builds);
    return page;
  }),
  (page) => Effect.promise(() => page.close()),
);

describe.skipIf(noChromium)("a structured look on a real page", () => {
  it.live("numbers and names every element the way the view text does", () =>
    Effect.gen(function* () {
      const page = yield* tab;
      const obs = yield* Effect.promise(() => observe(page));
      const data = pageData(obs);
      const text = formatObservation(obs, { all: true });
      for (const e of data.elements)
        assert.ok(
          text.some((l) => l.startsWith(`  ${e.number} ${e.role} ${JSON.stringify(e.name)}`)),
          `${e.number} ${e.name}`,
        );
      assert.deepStrictEqual(
        findIn(data.elements, "row", /failed/i).map((r) => r.name),
        ["Build 102 Failed Retry", "Build 104 Failed Retry"],
      );
    }),
  );

  it.live(
    "a found element is journaled by role and name after the page changes, and fails once it is gone",
    () =>
      Effect.gen(function* () {
        const page = yield* tab;
        const before = pageData(yield* Effect.promise(() => observe(page)));
        const row = findIn(before.elements, "row", /104 failed/i)[0];
        const retry = findIn(before.elements, "button", "Retry", { within: row })[0];
        const was = { role: retry.role, name: retry.name, x: retry.box.x, y: retry.box.y };

        // Another row's retry changes the page, and so the numbers, before the step runs.
        yield* Effect.promise(() =>
          page
            .getByRole("row", { name: /Build 102/ })
            .getByRole("button")
            .click(),
        );
        yield* Effect.promise(() => page.getByText("Build 102 passed on retry").waitFor());
        const now = yield* Effect.promise(() => observe(page));
        const [el] = refind(now, was);
        assert.strictEqual(el.label, retry.number);
        const code = stepToCode({ verb: "click", target: yield* addressFor(page, el) });
        assert.strictEqual(
          code,
          'await s.click({ role: "button", name: "Retry", near: "Build 104" });',
        );

        // The row's own name changes with its status, so the row the script found is gone.
        yield* Effect.promise(() =>
          page
            .getByRole("row", { name: /Build 104/ })
            .getByRole("button")
            .click(),
        );
        yield* Effect.promise(() => page.getByText("Build 104 passed on retry").waitFor());
        const after = yield* Effect.promise(() => observe(page));
        const gone = { role: row.role, name: row.name, x: row.box.x, y: row.box.y };
        assert.deepStrictEqual(refind(after, gone), []);
        const message = goneMessage(after, gone);
        assert.match(
          message,
          /^The row "Build 104 Failed Retry" the script found is not on the page now\.\n {2}Closest:\n/,
        );
        assert.include(message, '    row "Build 104 Passed Retry"');
        assert.include(
          message,
          "  `screenplay look`, or `s.look()` in a script, lists everything on the page.",
        );
      }),
  );
});
