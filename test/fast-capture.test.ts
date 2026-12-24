import { assert, describe, it } from "@effect/vitest";
import { Clock, Effect, Fiber, Layer } from "effect";
import { EventEmitter } from "node:events";
import { nativeCapture, type NativeAppHandle } from "../src/native/driver.js";
import { SessionRpcs } from "../src/protocol.js";
import { layerHttp, layerServe, serverPort } from "../src/protocol-server.js";
import {
  FrameCapture,
  framesOnDisk,
  screencast,
  sessionScreencast,
} from "../src/runner/capture.js";
import { TestClock } from "effect/testing";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Page } from "playwright";
import { resolveConfig } from "../src/config.js";
import { curvedPath, resolveEasing } from "../src/motion.js";
import { resolveRoleTargetEffect } from "../src/resolver.js";
import { ChapterRecorder, type RecordTab } from "../src/runner/chapters.js";
import { createTimelineClock } from "../src/runner/clock.js";
import { Session, type SessionHooks } from "../src/runner/session.js";
import { stillStretches } from "../src/runner/index.js";
import { planRedactions } from "../src/compositor/redact.js";
import { manifest } from "./helpers.js";

const config = resolveConfig({ clean: false, browser: { timeout: 500 } });
const point = { x: 88, y: 77 };
const box = { ...point, width: 100, height: 50 };

function fixture(
  wall = Date.now,
  pacing: "realtime" | "fast" = "fast",
  overrides = {},
  hooks: SessionHooks = {},
) {
  const moves: { x: number; y: number }[] = [];
  const keys: string[] = [];
  const page = {
    on() {},
    isClosed: () => false,
    url: () => "about:blank",
    mouse: {
      move: async (x: number, y: number) => void moves.push({ x, y }),
      down: async () => {},
      up: async () => {},
    },
    keyboard: {
      type: async (k: string) => void keys.push(k),
      press: async (k: string) => void keys.push(k),
      insertText: async (k: string) => void keys.push(k),
    },
    ...overrides,
  } as unknown as Page;
  const timeline = createTimelineClock(wall(), pacing, wall);
  const session = new Session(page, config, timeline.now, { dry: false, timeline }, hooks);
  return { session, timeline, moves, keys };
}

const wallClock = Effect.map(Clock.Clock, (clock) => () => 10000 + clock.currentTimeMillisUnsafe());

function trackedPage(rects: () => (typeof box)[]) {
  const locator = { evaluateAll: async () => 0 };
  let installed = false;
  return {
    locator: () => locator,
    getByRole: () => locator,
    exposeBinding: async () => {
      installed = true;
    },
    addInitScript: async () => {},
    evaluate: async (_fn: unknown, arg?: unknown) => {
      if (typeof arg === "string") return null;
      if (Array.isArray(arg)) return;
      return installed ? { r1: rects() } : Date.now();
    },
  };
}

describe("fast pacing", () => {
  it("keeps an observed fractional frame before an advance in the same millisecond", () => {
    const clock = createTimelineClock(1000, "fast", () => 1100);
    clock.noteFrame(1100.25);
    clock.advanceVirtual(1000);
    assert.strictEqual(clock.toTake(1100.25), 100.25);
    assert.strictEqual(clock.toTake(1100), 100);
    assert.strictEqual(clock.toTake(1101), 1101);
  });

  it.effect("measures a newly visible secret on the frame held through a virtual wait", () =>
    Effect.gen(function* () {
      const wall = yield* wallClock;
      let visible = false;
      const { session, timeline } = fixture(
        wall,
        "fast",
        trackedPage(() => (visible ? [box] : [])),
      );
      yield* session.redactEffect(".customer-email");
      yield* TestClock.adjust(100);
      visible = true;
      timeline.noteFrame(wall() + 0.25);
      const wait = yield* Effect.forkChild(session.waitEffect(1200));
      yield* TestClock.adjust(200);
      yield* Fiber.join(wait);
      assert.isAbove(timeline.offset(), 900);
      const plan = planRedactions(manifest(session.events), config);
      assert.lengthOf(plan.at(100, 1000), 1);
    }),
  );

  it.effect("keeps a late first reaction frame inside the click settle", () =>
    Effect.gen(function* () {
      const { session, timeline } = fixture(yield* wallClock);
      const click = yield* Effect.forkChild(
        session.clickEffect(session.cursorPosition, { hold: 0 }),
      );
      yield* TestClock.adjust(100);
      timeline.noteFrame();
      yield* TestClock.adjust(50);
      yield* Fiber.join(click);
      assert.strictEqual(timeline.offset(), 0);
      assert.strictEqual(timeline.now(), 150);
    }),
  );

  it.effect(
    "keeps an explicit click hold on the wall clock and waits for delayed activity once",
    () =>
      Effect.gen(function* () {
        const wall = yield* wallClock;
        const { session, timeline } = fixture(wall);
        const click = yield* Effect.forkChild(
          session.clickEffect(session.cursorPosition, { hold: 800, settle: 0 }),
        );
        yield* TestClock.adjust(799);
        assert.isFalse(session.events.some((e) => e.type === "mouseup"));
        yield* TestClock.adjust(1);
        yield* Fiber.join(click);
        assert.strictEqual(timeline.offset(), 0);
        const wait = yield* Effect.forkChild(session.waitEffect(1200));
        yield* TestClock.adjust(350);
        assert.strictEqual(timeline.offset(), 0);
        yield* TestClock.adjust(50);
        yield* Fiber.join(wait);
        assert.isAbove(timeline.offset(), 750);
        yield* session.waitEffect(500);
        assert.isAbove(timeline.offset(), 1250);
      }),
  );

  it.effect("advances compositor steps and quiet waits without sleeping", () =>
    Effect.gen(function* () {
      const wall = yield* wallClock;
      const { session, timeline } = fixture(wall);
      const start = wall();
      yield* session.zoomEffect(box, { duration: 600 });
      yield* session.zoomOutEffect({ duration: 400 });
      yield* session.spotlightEffect(box);
      yield* session.calloutEffect(point, "Here", { wait: 200 });
      yield* session.waitEffect(1500);
      assert.strictEqual(wall(), start);
      assert.strictEqual(timeline.now(), 3000);
      assert.deepStrictEqual(
        session.events.filter((e) => e.type === "step").map((e) => e.t),
        [600, 1000, 1300, 1500],
      );
    }),
  );

  it.effect("moves the real pointer once and draws the curved glide at 120 Hz", () =>
    Effect.gen(function* () {
      const wall = yield* wallClock;
      const { session, moves, timeline } = fixture(wall);
      const from = session.cursorPosition;
      const move = yield* Effect.forkChild(session.moveEffect(point, { duration: 500 }));
      yield* TestClock.adjust(40);
      yield* Fiber.join(move);
      assert.deepStrictEqual(moves, [point]);
      const samples = session.events.filter((e) => e.type === "mouse");
      assert.strictEqual(samples.length, 61);
      const midpoint = curvedPath(from, point)(resolveEasing(config.motion.easing)(0.5));
      assert.closeTo(samples[30].x, midpoint.x, 0.001);
      assert.closeTo(samples[30].y, midpoint.y, 0.001);
      assert.closeTo(samples[30].t, 250, 0.001);
      assert.deepStrictEqual(samples.at(-1), { type: "mouse", t: 500, ...point });
      assert.strictEqual(timeline.offset(), 460);
      assert.strictEqual(timeline.mapRelative(20), 480);
    }),
  );

  it.effect("uses stepped real movement for live glides and the pressed part of a drag", () =>
    Effect.gen(function* () {
      const { session, moves } = fixture(yield* wallClock);
      const action = yield* Effect.forkChild(
        Effect.gen(function* () {
          yield* session.moveEffect(point, { duration: 100, live: true });
          const duringLive = moves.length;
          yield* session.dragEffect(point, { x: 25, y: 30 }, { duration: 100 });
          return duringLive;
        }),
      );
      yield* TestClock.adjust(500);
      const live = yield* Fiber.join(action);
      assert.isAbove(live, 5);
      assert.isAbove(moves.length - live, 5);
    }),
  );

  it.effect("keeps recent repaints in real time before skipping the quiet tail", () =>
    Effect.gen(function* () {
      const wall = yield* wallClock;
      const { session, timeline } = fixture(wall);
      timeline.noteFrame();
      const wait = yield* Effect.forkChild(session.waitEffect(1200));
      yield* TestClock.adjust(75);
      timeline.noteFrame();
      yield* TestClock.adjust(75);
      assert.strictEqual(timeline.offset(), 0);
      yield* TestClock.adjust(25);
      yield* Fiber.join(wait);
      assert.strictEqual(timeline.now(), 1200);
      assert.strictEqual(timeline.mapRelative(110), 110);
    }),
  );

  it.effect("stretches typing and punctuation to human delays and corrects mistakes", () =>
    Effect.gen(function* () {
      const { session, timeline, keys } = fixture(yield* wallClock);
      const typing = yield* Effect.forkChild(
        session.typeEffect(null, "a b.", { wpm: 200, jitter: 0, settle: 0 }),
      );
      yield* TestClock.adjust(48);
      yield* Fiber.join(typing);
      assert.deepStrictEqual(keys, ["a", " ", "b", "."]);
      assert.deepStrictEqual(
        session.events.filter((e) => e.type === "key").map((e) => e.t),
        [0, 60, 156, 216],
      );
      assert.strictEqual(timeline.now(), 312);
      const typo = yield* Effect.forkChild(
        session.typeEffect(null, "a", { mistakes: 1, settle: 0 }),
      );
      yield* TestClock.adjust(36);
      yield* Fiber.join(typo);
      assert.notStrictEqual(keys[4], "a");
      assert.deepStrictEqual(keys.slice(5), ["Backspace", "a"]);
    }),
  );

  it.effect("keeps realtime and live typing on the wall clock", () =>
    Effect.gen(function* () {
      const wall = yield* wallClock;
      const { session, timeline, moves } = fixture(wall, "realtime");
      const action = yield* Effect.forkChild(
        Effect.gen(function* () {
          yield* session.waitEffect(100);
          yield* session.zoomOutEffect({ duration: 100 });
          yield* session.moveEffect(point, { duration: 100 });
        }),
      );
      yield* TestClock.adjust(199);
      assert.strictEqual(moves.length, 0);
      yield* TestClock.adjust(200);
      yield* Fiber.join(action);
      assert.isAbove(moves.length, 5);
      assert.strictEqual(timeline.offset(), 0);
      const fast = fixture(wall);
      const type = yield* Effect.forkChild(
        fast.session.typeEffect(null, "hi", { wpm: 200, jitter: 0, settle: 0, live: true }),
      );
      yield* TestClock.adjust(120);
      yield* Fiber.join(type);
      assert.strictEqual(fast.timeline.offset(), 0);
      assert.strictEqual(fast.timeline.now(), 120);
    }),
  );

  it.effect("ready checks the DOM twice and settles on the video clock", () =>
    Effect.gen(function* () {
      let reads = 0;
      const states: string[] = [];
      const { session, timeline } = fixture(yield* wallClock, "fast", {
        waitForLoadState: async (state: string) => void states.push(state),
        evaluate: async () => {
          reads++;
          return 3;
        },
      });
      const ready = yield* Effect.forkChild(session.readyForInteractionEffect({ settle: 600 }));
      yield* TestClock.adjust(200);
      yield* Fiber.join(ready);
      assert.deepStrictEqual(states, ["domcontentloaded"]);
      assert.strictEqual(reads, 2);
      assert.strictEqual(timeline.now(), 800);
    }),
  );
});

describe("target diagnostics", () => {
  function lookup(appears: number) {
    let looks = 0;
    let inventories = 0;
    const loc = {
      count: async () => (++looks >= appears ? 1 : 0),
      first: () => loc,
      filter: () => loc,
      waitFor: async () => {},
      evaluate: async () => null,
      boundingBox: async () => box,
    };
    const { session } = fixture(Date.now, "fast", {
      getByRole: () => loc,
      getByText: () => loc,
      evaluate: async () => {
        inventories++;
        throw new Error("inventory requested");
      },
    });
    return { session, looks: () => looks, inventories: () => inventories };
  }
  const button = { role: "button", name: /Save/ };
  it.effect("does not inventory intermediate misses or resolve the zoom locator twice", () =>
    Effect.gen(function* () {
      const { session, looks, inventories } = lookup(3);
      const action = yield* Effect.forkChild(session.zoomEffect(button));
      yield* TestClock.adjust(500);
      yield* Fiber.join(action);
      assert.strictEqual(looks(), 3);
      assert.strictEqual(inventories(), 0);
    }),
  );
  it.effect("diagnoses only the final miss in both retry paths and standalone lookups", () =>
    Effect.gen(function* () {
      const { session, looks, inventories } = lookup(Infinity);
      const rect = yield* Effect.forkChild(Effect.flip(session.resolveRectEffect(button)));
      yield* TestClock.adjust(500);
      assert.include((yield* Fiber.join(rect)).message, "inventory requested");
      assert.strictEqual(looks(), 3);
      assert.strictEqual(inventories(), 1);
      const wait = yield* Effect.forkChild(
        Effect.flip(session.waitForEffect({ text: "Save", exact: true })),
      );
      yield* TestClock.adjust(600);
      assert.include((yield* Fiber.join(wait)).message, "inventory requested");
      assert.strictEqual(looks(), 6);
      assert.strictEqual(inventories(), 2);
      yield* Effect.flip(resolveRoleTargetEffect(session.page, button));
      assert.strictEqual(inventories(), 3);
    }),
  );
});

async function parallelFixture(page = () => ({})) {
  const recorder = await Effect.runPromise(
    ChapterRecorder.plan("", undefined, undefined, undefined),
  );
  const hooks: SessionHooks = {};
  const { session, timeline } = fixture(() => 10000, "fast", page(), hooks);
  const tabs: number[] = [];
  const tab: RecordTab = async (index, run) => {
    tabs.push(index);
    const worker = fixture(() => 10000, "fast", page());
    await run(worker.session, worker.timeline.now);
    return {
      dir: String(index),
      events: worker.session.events,
      frames: [],
      frameSize: null,
      review: { steps: [], loadingAtStart: [], pageProblems: [] },
    };
  };
  hooks.chapters = recorder.batchHook(session, timeline.now, () => {}, tab);
  return { recorder, session, timeline, tabs };
}

describe("chapter execution", () => {
  it("replays setup and body without pacing and restores it for the selected chapter", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chapter-replay-"));
    try {
      writeFileSync(
        join(dir, "take.json"),
        JSON.stringify({
          version: 1,
          createdAt: "",
          updatedAt: "",
          config,
          chapters: [
            { name: "A", setup: true, status: "recorded" },
            { name: "B", setup: false, status: "recorded" },
          ],
        }),
      );
      const recorder = await Effect.runPromise(
        ChapterRecorder.plan(dir, { only: ["B"] }, undefined, undefined),
      );
      const hooks: SessionHooks = {};
      const { session, timeline, keys } = fixture(() => 10000, "fast", {}, hooks);
      hooks.chapter = recorder.hook(session, timeline.now, () => {});
      await session.chapter("A", { setup: () => session.wait(5000) }, async () => {
        await session.wait(20000);
        await session.type(null, "search\n");
      });
      assert.strictEqual(timeline.now(), 0);
      assert.deepStrictEqual(keys, [..."search", "Enter"]);
      await session.chapter("B", () => session.wait(2400));
      assert.strictEqual(timeline.now(), 2400);
      assert.deepStrictEqual(
        recorder.runs.map((r) => r.mode),
        ["replay", "record"],
      );
      assert.isTrue(recorder.runs.every((r) => !r.failure));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("arms scenario redactions before setup on each tab and keeps locator-only rules serial", async () => {
    const { recorder, session, tabs } = await parallelFixture(() => trackedPage(() => [box]));
    await session.redact(".customer-email", { style: "solid", amount: 9 });
    await session.redact(box);
    const setup = async (s: Session) => {
      assert.isTrue(s.redacting);
      assert.lengthOf(
        s.events.filter((e) => e.type === "redact"),
        2,
      );
      assert.deepInclude(
        s.events.find((e) => e.type === "redact"),
        { id: "r1", style: "solid", amount: 9 },
      );
      assert.deepInclude(s.events, { type: "track", t: 0, id: "r1", rects: [box] });
      assert.deepInclude(s.events, { type: "track", t: 0, id: "r2", rects: [box] });
    };
    await session.chapters(
      ["A", "B"].map((name) => ({ name, setup, body: async (s) => s.wait(10) })),
    );
    assert.isTrue(
      recorder.runs.every((r) => !r.failure),
      recorder.runs[0].failure?.message,
    );
    await session.redact({ role: "button", name: "private" });
    await session.chapters(
      ["C", "D"].map((name) => ({ name, setup: async () => {}, body: async () => {} })),
    );
    assert.deepStrictEqual(tabs, [1]);
  });

  it("joins parallel cursor glides in declaration order even if the last click finishes first", async () => {
    const { session } = await parallelFixture();
    const finished = Promise.withResolvers<void>();
    const setup = async () => {};
    const next = { x: 21, y: 43 };
    await session.chapters([
      {
        name: "A",
        setup,
        body: async (s) => {
          await finished.promise;
          await s.move(point, { duration: 0 });
        },
      },
      { name: "B", setup, body: async (s) => s.wait(500) },
      {
        name: "C",
        setup,
        body: async (s) => {
          await s.click(next, { duration: 140, hold: 0, settle: 0 });
          finished.resolve();
        },
      },
    ]);
    const moves = session.events.filter((e) => e.type === "mouse");
    assert.deepInclude(moves[0], point);
    assert.deepInclude(moves[1], point);
    assert.deepInclude(moves.at(-1), next);
    assert.deepInclude(
      session.events.find((e) => e.type === "mousedown"),
      next,
    );
    assert.deepInclude(
      session.events.find((e) => e.type === "mouseup"),
      next,
    );
  });

  it("overlaps four setup tabs, routes closures, then continues dependent steps on the final tab", async () => {
    const { recorder, session, timeline } = await parallelFixture();
    const s = recorder.scenarioSession(session);
    const started = new Set<Session>();
    const barrier = Promise.withResolvers<void>();
    let dependent: Session | undefined;
    await s.chapters([
      ...["A", "B", "C", "D"].map((name, i) => ({
        name,
        setup: async (current: Session) => {
          started.add(current);
          if (started.size === 4) barrier.resolve();
          await barrier.promise;
        },
        body: async (current: Session) => {
          assert.strictEqual(s.page, current.page);
          await s.wait((i + 1) * 100);
        },
      })),
      {
        name: "E",
        body: async (current) => {
          dependent = current;
          await current.wait(50);
        },
      },
    ]);
    assert.strictEqual(started.size, 4);
    assert.strictEqual(dependent, session);
    assert.strictEqual(timeline.now(), 450);
    assert.deepStrictEqual(
      recorder.runs.map((r) => r.name),
      ["A", "B", "C", "D", "E"],
    );
    assert.isTrue(recorder.runs.every((r) => !r.failure));
    assert.deepStrictEqual(
      recorder.runs.slice(0, 3).map((r) => r.end),
      [100, 200, 300],
    );
  });
});

it("warns about four seconds of still video, excluding paused time and camera movement", () => {
  const still = manifest([{ type: "step", name: "mark", t: 2500 }], { duration: 4000 });
  still.frames = still.frames.slice(0, 1);
  assert.match(stillStretches(still)[0], /^0:00: 4\.0s with nothing moving/);
  const paused = manifest(
    [
      { type: "recording", state: "pause", t: 1500 },
      { type: "recording", state: "resume", t: 5000 },
    ],
    { duration: 6500 },
  );
  paused.frames = still.frames;
  assert.deepStrictEqual(stillStretches(paused), []);
  const moving = manifest(
    [
      {
        type: "zoom",
        t: 2500,
        duration: 1500,
        target: { cx: 320, cy: 200, scale: 2 },
        easing: "smooth",
        source: "manual",
      },
    ],
    { duration: 6000 },
  );
  moving.frames = still.frames;
  assert.deepStrictEqual(stillStretches(moving), []);
});

const captureDir = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "screenplay-clock-"))),
  (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
);
const jpeg = Buffer.from("ffd8ffc0000b0800c8014001011100ffd9", "hex");
function capturePage() {
  const cdp = Object.assign(new EventEmitter(), {
    send: async () => ({ targetInfo: { targetId: "tab" } }),
    detach: async () => {},
  });
  const page = {
    context: () => ({ newCDPSession: async () => cdp }),
    isClosed: () => false,
  } as unknown as Page;
  return { page, cdp };
}

describe("capture backends", () => {
  it.live(
    "retains fractional daemon timestamps across a virtual boundary, including recovery",
    () =>
      Effect.gen(function* () {
        const { page, cdp } = capturePage();
        const dir = yield* captureDir;
        const daemon = new FrameCapture(page, dir, config.capture);
        yield* Effect.promise(() => daemon.start());
        const origin = daemon.originTime;
        const clock = createTimelineClock(origin, "fast", () => origin + 1010);
        clock.advanceVirtual(500);
        for (const t of [1009.75, 1010.25])
          cdp.emit("Page.screencastFrame", {
            data: jpeg.toString("base64"),
            sessionId: 1,
            metadata: { timestamp: (origin + t) / 1000 },
          });
        const stopped = yield* Effect.promise(() => daemon.stop());
        const disk = yield* framesOnDisk(dir, "jpeg");
        for (const entries of [daemon.written(), stopped, disk.frames]) {
          assert.deepStrictEqual(
            entries.map((f) => Math.round(clock.mapRelative(f.t))),
            [1010, 1510],
          );
        }
      }).pipe(Effect.scoped),
  );

  it.live(
    "keeps frame index order across concurrent writes, equal timestamps and late CDP frames",
    () =>
      Effect.gen(function* () {
        const { page, cdp } = capturePage();
        const dir = yield* captureDir;
        const cast = yield* screencast(page, dir, config.capture);
        const frame = (ms: number) =>
          cdp.emit("Page.screencastFrame", {
            data: jpeg.toString("base64"),
            sessionId: 1,
            metadata: { timestamp: (cast.origin + ms) / 1000 },
          });
        frame(-10);
        cast.timeline!.advanceVirtual(500);
        for (let i = 0; i < 32; i++) frame(10000);
        frame(9000);
        const frames = yield* cast.stop;
        assert.strictEqual(frames.length, 34);
        assert.strictEqual(frames[0].t, -10);
        assert.strictEqual(frames.at(-1)?.t, 10500);
        assert.strictEqual(cast.lastFrameWallMs?.(), cast.origin + 10000);
        assert.deepStrictEqual(
          frames.map((f) => f.file),
          frames.map((f) => f.file).sort(),
        );
        assert.deepStrictEqual(cast.frameSize, { width: 320, height: 200 });
        assert.deepStrictEqual((yield* framesOnDisk(dir, "jpeg")).frames, frames);
      }).pipe(Effect.scoped),
  );

  it.live(
    "sends ordered daemon writes, probes activity and maps both recovered and stopped frames",
    () => {
      const writing: boolean[] = [];
      const origin = Date.now() - 1000;
      const frames = [
        { file: "f000000-t10.jpg", t: 10 },
        { file: "f000001-t10009.75.jpg", t: 10009.75 },
        { file: "f000002-t10010.25.jpg", t: 10010.25 },
      ];
      const handlers = SessionRpcs.toLayer(
        Effect.succeed(
          SessionRpcs.of({
            Health: () => Effect.succeed({ ok: true }),
            Shutdown: () => Effect.void,
            Do: () => Effect.never,
            Look: () => Effect.never,
            Journal: () => Effect.never,
            Export: () => Effect.never,
            Mark: () => Effect.never,
            CaptureStart: () => Effect.succeed({ id: "one", origin }),
            CaptureActivity: () => Effect.succeed({ lastFrameWallMs: origin + 100 }),
            CaptureSetWriting: ({ on }) => Effect.sync(() => void writing.push(on)),
            CaptureStop: () => Effect.succeed({ frames, frameSize: { width: 320, height: 200 } }),
            CaptureWritten: () => Effect.succeed({ frames }),
          }),
        ),
      );
      const server = layerServe.pipe(Layer.provide(handlers), Layer.provideMerge(layerHttp));
      return Effect.gen(function* () {
        const controlPort = yield* serverPort;
        const dir = yield* captureDir;
        for (const f of frames) writeFileSync(join(dir, f.file), jpeg);
        const cast = yield* sessionScreencast(
          {
            pid: process.pid,
            port: 9302,
            cdpUrl: "http://127.0.0.1:9302",
            userDataDir: dir,
            startedAt: new Date().toISOString(),
            controlPort,
          },
          capturePage().page,
          dir,
          config.capture,
        );
        cast.setWriting(false);
        cast.setWriting(true);
        assert.strictEqual(yield* Effect.promise(cast.probeLastFrame!), origin + 100);
        cast.timeline!.noteFrame(origin + 10009.75);
        cast.timeline!.advanceVirtual(750);
        const disk = yield* cast.written;
        assert.deepStrictEqual(
          disk.map((f) => f.t),
          [10, 10010, 10760],
        );
        assert.deepStrictEqual(yield* cast.stop, disk);
        assert.deepStrictEqual(writing, [false, true]);
      }).pipe(Effect.scoped, Effect.provide(server));
    },
  );

  it.live("uses realtime native pacing and restores the newest paused frame on resume", () =>
    Effect.gen(function* () {
      const dir = yield* captureDir;
      const origin = Date.now() - 100;
      const frames: { file: string; t: number }[] = [];
      const handle = {
        window: { windowId: 1 },
        client: {
          captureStart: () => Effect.succeed({ origin, width: 320, height: 200 }),
          captureStop: Effect.succeed({
            frames,
            frameSize: { width: 320, height: 200 },
            dropped: 0,
          }),
        },
      } as unknown as NativeAppHandle;
      const cast = yield* nativeCapture(handle, dir, config.capture);
      cast.setWriting(false);
      const paused = Date.now();
      yield* Effect.sleep(5);
      cast.timeline!.advanceVirtual(500);
      cast.setWriting(true);
      const resumed = Date.now();
      for (const t of [origin + 10, paused, paused + 1, resumed + 10]) {
        const file = `f00000${frames.length}-t${t - origin}.jpg`;
        writeFileSync(join(dir, file), jpeg);
        frames.push({ file, t });
      }
      const disk = yield* cast.written;
      assert.strictEqual(cast.timeline?.pacing, "realtime");
      assert.deepStrictEqual(
        disk.map((f) => f.file),
        [frames[0].file, frames[2].file, frames[3].file],
      );
      assert.closeTo(disk[1].t, resumed - origin, 1);
      assert.strictEqual(disk[2].t, resumed + 10 - origin);
      assert.deepStrictEqual(yield* cast.stop, disk);
    }).pipe(Effect.scoped),
  );
});
