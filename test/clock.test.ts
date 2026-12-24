import { assert, describe, it } from "@effect/vitest";
import { Clock, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { createTimelineClock } from "../src/runner/clock.js";

describe("TimelineClock", () => {
  it("maps historical and post-advance wall timestamps via monotonic ledger", () => {
    let wall = 10_000;
    const clock = createTimelineClock(wall, "fast", () => wall);

    assert.strictEqual(clock.now(), 0);
    wall = 10_050;
    assert.strictEqual(clock.now(), 50);

    // Advance virtual time by 700 ms at wall=10_050.
    clock.advanceVirtual(700);
    assert.strictEqual(clock.offset(), 700);
    assert.strictEqual(clock.now(), 750);

    // An in-flight CDP frame stamped BEFORE the advance stays before it.
    assert.strictEqual(clock.toTake(10_045), 45);
    // A frame stamped AT or AFTER the advance receives the offset.
    assert.strictEqual(clock.toTake(10_050), 750);
    assert.strictEqual(clock.toTake(10_080), 780);
    assert.strictEqual(clock.mapRelative(80), 780);

    // Second advance at wall=10_100.
    wall = 10_100;
    clock.advanceVirtual(500);
    assert.strictEqual(clock.toTake(10_045), 45);
    assert.strictEqual(clock.toTake(10_080), 780);
    assert.strictEqual(clock.toTake(10_120), 1320);
  });

  it("keeps offset at 0 in realtime mode", () => {
    let wall = 5_000;
    const clock = createTimelineClock(wall, "realtime", () => wall);
    wall = 5_100;
    clock.advanceVirtual(900);
    clock.stretch(10, 500);
    assert.strictEqual(clock.offset(), 0);
    assert.strictEqual(clock.now(), 100);
    assert.strictEqual(clock.toTake(5_100), 100);
  });

  it.effect("only compositor beats can skip the reaction window on an already quiet page", () =>
    Effect.gen(function* () {
      const wall = yield* Clock.Clock;
      const clock = createTimelineClock(1000, "fast", () => 1500 + wall.currentTimeMillisUnsafe());
      clock.noteFrame(1100);
      yield* clock.waitQuiet(1400, { quietMs: 0 });
      assert.strictEqual(clock.offset(), 1400);
      const settle = yield* Effect.forkChild(clock.waitQuiet(600, { quietMs: 120 }));
      yield* TestClock.adjust(119);
      assert.strictEqual(clock.offset(), 1400);
      yield* TestClock.adjust(6);
      yield* Fiber.join(settle);
      assert.strictEqual(clock.now(), 2500);
    }),
  );

  it.live("waitQuiet waits for live frames to stop, then teleports remainder", () =>
    Effect.gen(function* () {
      const origin = Date.now();
      const clock = createTimelineClock(origin, "fast");
      clock.noteFrame(Date.now());
      const t0 = Date.now();
      yield* clock.waitQuiet(1200, { quietMs: 80 });
      const elapsed = Date.now() - t0;
      assert.isAtLeast(elapsed, 70);
      assert.isBelow(elapsed, 400);
      assert.isAtLeast(clock.now(), 1150);
    }),
  );

  it.effect("skips ambient continuous CSS pulse bursts on compositor beats unless loading", () =>
    Effect.gen(function* () {
      const wall = yield* Clock.Clock;
      const clock = createTimelineClock(1000, "fast", () => 1000 + wall.currentTimeMillisUnsafe());
      // Simulate an infinite CSS pulse painting every 20 ms for 600 ms.
      for (let t = 1000; t <= 1600; t += 20) clock.noteFrame(t);
      yield* TestClock.adjust(600);
      // Ambient pulse with no loading indicator teleports immediately.
      yield* clock.waitQuiet(1800, { quietMs: 0, keepRealWhile: () => false });
      assert.strictEqual(clock.offset(), 1800);
      // While a real loading indicator is active, waitQuiet stays in real time.
      let loading = true;
      const wait = yield* Effect.forkChild(
        clock.waitQuiet(1000, { quietMs: 0, keepRealWhile: () => loading }),
      );
      yield* TestClock.adjust(200);
      assert.strictEqual(clock.offset(), 1800);
      loading = false;
      yield* TestClock.adjust(25);
      yield* Fiber.join(wait);
      assert.isAtLeast(clock.offset(), 2500);
    }),
  );
});
