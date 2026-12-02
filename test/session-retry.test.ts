import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { resolveConfig } from "../src/config.js";
import { TargetAmbiguous, TargetNotFound } from "../src/errors.js";
import { decodeIndex, readIndex } from "../src/resolver.js";
import { Session, untilPresent } from "../src/runner/session.js";

const missing = new TargetNotFound({ message: 'No element matched getByRole(button, "Deploy").' });

/** A lookup that finds its target on the `n`th look, counting the looks. */
function appearsOnLook(n: number) {
  let looks = 0;
  const resolve = Effect.suspend(() =>
    ++looks >= n ? Effect.succeed("found") : Effect.fail(missing),
  );
  return { resolve, looks: () => looks };
}

describe("untilPresent", () => {
  it.effect("looks again every 250 ms until the target shows up", () =>
    Effect.gen(function* () {
      const lookup = appearsOnLook(3);
      const fiber = yield* Effect.forkChild(untilPresent(lookup.resolve, 15_000));
      yield* Effect.yieldNow;
      assert.strictEqual(lookup.looks(), 1);
      yield* TestClock.adjust(249);
      assert.strictEqual(lookup.looks(), 1);
      yield* TestClock.adjust(1);
      assert.strictEqual(lookup.looks(), 2);
      yield* TestClock.adjust(250);
      assert.strictEqual(yield* Fiber.join(fiber), "found");
      assert.strictEqual(lookup.looks(), 3);
    }),
  );

  it.effect("gives up once the timeout has passed, with the last miss", () =>
    Effect.gen(function* () {
      const lookup = appearsOnLook(Infinity);
      const fiber = yield* Effect.forkChild(Effect.flip(untilPresent(lookup.resolve, 1000)));
      yield* TestClock.adjust(2000);
      const error = yield* Fiber.join(fiber);
      assert.strictEqual(error, missing);
      // At 0, 250, 500, 750 and 1000 ms. The miss at 1000 ms is at the deadline, so it is the last.
      assert.strictEqual(lookup.looks(), 5);
    }),
  );

  it.effect("does not wait on ambiguity, which more time will not fix", () =>
    Effect.gen(function* () {
      let looks = 0;
      const ambiguous = new TargetAmbiguous({
        message: 'getByRole(button, "Delete") matched 3 elements.',
        count: 3,
      });
      const error = yield* Effect.flip(
        untilPresent(
          Effect.suspend(() => (looks++, Effect.fail(ambiguous))),
          15_000,
        ),
      );
      assert.strictEqual(error, ambiguous);
      assert.strictEqual(looks, 1);
    }),
  );
});

describe("the inventory index", () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-index-"));
  // Session only asks the page for its address and its navigations to read an index.
  const page = { on() {}, url: () => "http://localhost/" } as unknown as Page;
  const sessionWith = (indexPath: string) =>
    new Session(page, resolveConfig({ indexPath }), () => 0);

  it("no file is not an error", () => {
    const s = sessionWith(join(dir, "none.json"));
    assert.deepStrictEqual(s.handles(), []);
    assert.deepStrictEqual(s.drainNotes(), []);
  });

  it("a file that is not JSON says so once, and handles do not resolve", () => {
    const file = join(dir, "broken.json");
    writeFileSync(file, "{");
    const s = sessionWith(file);
    assert.deepStrictEqual(s.handles(), []);
    assert.deepStrictEqual(s.handles(), []);
    const notes = s.drainNotes();
    assert.strictEqual(notes.length, 1);
    assert.match(
      notes[0],
      /broken\.json could not be used, so @eNN handles do not resolve: it is not JSON \(.+\)\. Run `screenplay explore` to write it again/,
    );
  });

  it.effect("an index that is not one screenplay wrote names the key", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        decodeIndex(
          {
            version: 1,
            createdAt: "",
            pages: [{ url: "/", title: "", elements: [{ handle: "@e1" }] }],
          },
          "inventory.json",
        ),
      );
      assert.strictEqual(error._tag, "InventoryError");
      assert.match(
        error.message,
        /^inventory\.json could not be used, so @eNN handles do not resolve: it is not an index screenplay wrote \(pages\[0\]\.elements\[0\]\.url is missing/,
      );
    }),
  );

  it.effect("an index from before targets were kept gets them filled in", () =>
    Effect.gen(function* () {
      const file = join(dir, "old.json");
      const element = {
        handle: "@e1",
        url: "/",
        role: "status",
        name: "Saved",
        nameFrom: "text",
        nth: 1,
        x: 0,
        y: 0,
        width: 10,
        height: 10,
      };
      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          createdAt: "",
          pages: [{ url: "/", title: "", elements: [element] }],
        }),
      );
      const index = yield* readIndex(file);
      assert.deepStrictEqual(index?.pages[0].elements[0].target, { text: "Saved" });
    }),
  );
});
