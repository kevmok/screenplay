import { assert, describe, it } from "@effect/vitest";
import { afterAll, beforeAll } from "vitest";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { chromium, type Browser } from "playwright";
import { resolveConfig } from "../src/config.js";
import { StepError } from "../src/errors.js";
import { Session, type Target } from "../src/runner/session.js";

const app = pathToFileURL(resolve("test/fixtures/app.html")).href;
const noChromium = !existsSync(chromium.executablePath());
let browser: Browser | undefined;

beforeAll(async () => {
  if (!noChromium) browser = await chromium.launch({ headless: true });
});
afterAll(async () => browser?.close());

/** A rehearsal session on the fixture app, in a tab closed with the test's scope. */
const session = (html?: string, indexPath?: string) =>
  Effect.gen(function* () {
    const cfg = resolveConfig({ viewport: { deviceScaleFactor: 1 }, indexPath });
    const page = yield* Effect.acquireRelease(
      Effect.promise(() =>
        browser!.newPage({ viewport: { width: cfg.viewport.width, height: cfg.viewport.height } }),
      ),
      (page) => Effect.promise(() => page.close()),
    );
    // tsx wraps named functions in a __name() helper, which the page does not have.
    yield* Effect.promise(() => page.addInitScript("globalThis.__name = (f) => f"));
    yield* Effect.promise(() => (html === undefined ? page.goto(app) : page.setContent(html)));
    return new Session(page, cfg, () => Date.now(), { dry: true, fast: true, rehearsal: true });
  });

describe.skipIf(noChromium)("a step that cannot go ahead", () => {
  it.effect(
    "a target that never appears fails the step, with the closest elements on the page",
    () =>
      Effect.gen(function* () {
        const s = yield* session();
        const fiber = yield* Effect.forkChild(
          Effect.flip(s.clickEffect({ role: "button", name: "Launch rocket" })),
        );
        // The browser timeout passes on the test clock: the lookup gives up on its next miss.
        yield* TestClock.adjust(s.config.browser.timeout);
        const error = yield* Fiber.join(fiber);
        assert.instanceOf(error, StepError);
        assert.strictEqual(error.step, 'click role=button name="Launch rocket"');
        assert.match(
          error.message,
          /^No element matched getByRole\(button, \/Launch rocket\/i\)\.\n  Closest elements on file:\S+app\.html:\n/,
        );
        assert.include(error.message, 'button "Create project"');
        assert.include(error.message, 'button "Deploy"');
      }),
  );

  it.effect(
    "a handle that is its own address and matches nothing fails once the timeout passes",
    () =>
      Effect.gen(function* () {
        // How explore files an element with no name: its handle is the only address it has.
        const indexPath = join(mkdtempSync(join(tmpdir(), "screenplay-index-")), "index.json");
        const meter = {
          handle: "@e90",
          url: app,
          role: "meter",
          name: "",
          nameFrom: "contents",
          nth: 1,
          target: "@e90",
          x: 0,
          y: 0,
          width: 10,
          height: 10,
        };
        writeFileSync(
          indexPath,
          JSON.stringify({
            version: 1,
            createdAt: "2026-12-01T00:00:00.000Z",
            pages: [{ url: app, title: "App", elements: [meter] }],
          }),
        );
        const s = yield* session(undefined, indexPath);
        const fiber = yield* Effect.forkChild(Effect.flip(s.clickEffect("@e90")));
        yield* TestClock.adjust(s.config.browser.timeout);
        const error = yield* Fiber.join(fiber);
        assert.instanceOf(error, StepError);
        assert.strictEqual(
          error.message,
          `@e90 is not in the inventory for ${app}. Run \`screenplay explore\` to refresh it, or address the element by role+name instead.`,
        );
      }),
  );

  it.live("a wait that runs out says what was on the page, and still counts as idle time", () =>
    Effect.gen(function* () {
      const s = yield* session();
      const error = yield* Effect.flip(s.waitForEffect({ text: "Deployed" }, { timeout: 600 }));
      assert.strictEqual(error.step, 'waitFor text="Deployed"');
      assert.match(
        error.message,
        /^waitFor text="Deployed" failed: No visible element matched getByText\(\/Deployed\/i\)\.\n  Nothing similar is on file:/,
      );
      const idle = s.events.at(-1);
      assert.strictEqual(idle?.type === "idle" && idle.reason, 'waitFor text="Deployed"');
    }),
  );

  it.live("a page that never settles fails ready", () =>
    Effect.gen(function* () {
      const s = yield* session("<p>Loading…</p>");
      const error = yield* Effect.flip(s.readyForInteractionEffect({ timeout: 1000 }));
      assert.strictEqual(error.step, "ready");
      assert.strictEqual(
        error.message,
        "Page not ready after 1000ms: no interactive element became visible",
      );
    }),
  );

  it.live("the async method rejects with the same StepError", () =>
    Effect.gen(function* () {
      const s = yield* session();
      const error = yield* Effect.promise(() =>
        s.waitFor({ text: "Deployed" }, { timeout: 300 }).then(
          () => undefined,
          (e: unknown) => e,
        ),
      );
      assert.instanceOf(error, StepError);
      assert.match(
        (error as StepError).message,
        /^waitFor text="Deployed" failed: No visible element matched/,
      );
    }),
  );

  it.effect("a role target with no name fails the step and says to add one", () =>
    Effect.gen(function* () {
      const s = yield* session();
      const nameless = { role: "list" } as unknown as Target;
      const said =
        '{ role: "list" } has no name, so there is nothing to find it by. Add the name the view shows ({ role: "list", name: "…" }), or use a CSS selector for an element without one.';
      const zoom = yield* Effect.flip(s.zoomEffect(nameless));
      assert.instanceOf(zoom, StepError);
      assert.strictEqual(zoom.step, 'zoom {"role":"list"}');
      assert.strictEqual(zoom.message, said);
      const wait = yield* Effect.flip(s.waitForEffect(nameless));
      assert.strictEqual(wait.message, `waitFor {"role":"list"} failed: ${said}`);
    }),
  );
});
