/**
 * The daemon runs each `screenplay do` step through its command queue, within a budget. A step
 * that runs out of it is answered and stopped, and the next command starts. Stopped must mean
 * stopped: a wait still polling the page behind the next command would act on a page the next
 * command is changing, and its late result would land in the journal out of order.
 */
import { assert, beforeAll, describe, it } from "@effect/vitest";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import { chromium, type Page } from "playwright";
import { resolveConfig } from "../src/config.js";
import { CommandQueue } from "../src/protocol-server.js";
import { runStep, type Step } from "../src/runner/live.js";
import { Session } from "../src/runner/session.js";

const hasChromium = existsSync(chromium.executablePath());
const app = pathToFileURL(resolve("test/fixtures/app.html")).href;

/** A page on the fixture app, with a rehearsal session on it as the daemon has, and a log of each time a wait looked for text. */
const rehearsal = Effect.gen(function* () {
  const browser = yield* Effect.acquireRelease(
    Effect.promise(() => chromium.launch({ headless: true })),
    (b) => Effect.promise(() => b.close()),
  );
  const cfg = resolveConfig({ viewport: { deviceScaleFactor: 1 } });
  const page = yield* Effect.promise(() =>
    browser.newPage({ viewport: { width: cfg.viewport.width, height: cfg.viewport.height } }),
  );
  // tsx wraps named functions in a __name() helper, which the page does not have.
  yield* Effect.promise(() => page.addInitScript("globalThis.__name = (f) => f"));
  yield* Effect.promise(() => page.goto(app));
  // Each round of a text wait starts by asking the page for the text.
  const looks: number[] = [];
  const getByText = page.getByText.bind(page);
  page.getByText = ((...args: Parameters<Page["getByText"]>) => {
    looks.push(Date.now());
    return getByText(...args);
  }) as Page["getByText"];
  const t0 = Date.now();
  const s = new Session(page, cfg, () => Date.now() - t0, {
    dry: true,
    fast: true,
    rehearsal: true,
  });
  return { s, looks };
});

const queue = CommandQueue.layer(
  (what, budgetMs) => `✗ ${what} ran out of time after ${budgetMs}ms and was stopped.`,
);

/**
 * A wait that never finds its text, run with a 600 ms budget, then a 1 s step after it, then a
 * little longer than one round of the wait, in case one was still due: what each moment saw.
 */
const overrun = Effect.gen(function* () {
  const { s, looks } = yield* rehearsal;
  const commands = yield* CommandQueue;
  const never: Step = {
    verb: "waitFor",
    target: { text: "Nothing on the page says this", exact: false },
    timeout: 30_000,
  };

  const error = yield* Effect.flip(commands.run("wait-for", 600, runStep(s, never)));
  const stoppedAt = Date.now();
  const looked = looks.length;

  // The next command: a step that takes a while, during which the stopped wait must not look again.
  let nextStarted = 0;
  yield* commands.run(
    "wait",
    5_000,
    Effect.suspend(() => ((nextStarted = Date.now()), runStep(s, { verb: "wait", ms: 1_000 }))),
  );
  yield* Effect.sleep(700);
  return { error, stoppedAt, looked, nextStarted, looks: [...looks] };
}).pipe(Effect.provide(queue), Effect.scoped);

describe.skipIf(!hasChromium)("a step that runs out of its budget", () => {
  let seen: Effect.Success<typeof overrun>;
  beforeAll(async () => {
    seen = await Effect.runPromise(overrun);
  }, 60_000);

  it("stops polling, and the next command runs after it, alone", () => {
    const { error, stoppedAt, looked, nextStarted, looks } = seen;
    assert.strictEqual(error._tag, "SessionError");
    if (error._tag !== "SessionError") return;
    assert.strictEqual(error.reason._tag, "SessionTimeout");
    assert.isAbove(looked, 0, "the wait never looked at the page");
    assert.isAtLeast(nextStarted, stoppedAt);
    assert.strictEqual(
      looks.length,
      looked,
      `the wait looked ${looks.length - looked} more times after it was stopped`,
    );
    assert.isTrue(looks.every((t) => t <= stoppedAt));
  });
});
