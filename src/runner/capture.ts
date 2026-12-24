import { chromium, type BrowserContext, type Page } from "playwright";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Cause, Clock, Duration, Effect, Exit, Fiber, Option, Queue, Scope, Stream } from "effect";
import type { BrowserConfig, CaptureConfig, FrameIndexEntry } from "../types.js";
import { BrowserError, CaptureError, SessionError, messageOf } from "../errors.js";
import { createTimelineClock, type TimelineClock } from "./clock.js";
import { executablePath, tryBrowser } from "../browser.js";
import { reaching, sessionClient, type SessionInfo } from "./session-store.js";
import type { RpcClientError } from "effect/rpc/RpcClientError";

/** A screencast as code outside Effect drives it: the session daemon's capture command. */
export interface Capture {
  readonly frameSize: { width: number; height: number } | null;
  start(): Promise<void>;
  now(): number;
  setWriting(on: boolean): void;
  written(): FrameIndexEntry[] | Promise<FrameIndexEntry[]>;
  stop(): Promise<FrameIndexEntry[]>;
}

/** A running capture, as the record program drives it. Closing its scope stops it. */
export interface TakeCapture {
  /**
   * The capture origin, as epoch ms: on the wall clock, or for a deterministic take on the page's
   * clock, which `clean` may start on another day. Event timestamps are relative to this.
   */
  readonly origin: number;
  /** The size of the frames: known once one is written, or for a session capture once it stops. */
  readonly frameSize: { width: number; height: number } | null;
  now(): number;
  /**
   * The clock the take's pauses and waits run on, when it is not the wall clock: page time, for a
   * {@link deterministic} capture.
   */
  readonly clock?: Clock.Clock;
  /**
   * Shared virtual-timeline clock for fast-capture pacing. When present and `pacing === "fast"`,
   * synthetic waits, cursor glides, typing cadence, and pure compositor steps advance virtual time
   * instead of sleeping in wall time.
   */
  readonly timeline?: TimelineClock;
  probeLastFrame?(): Promise<number>;
  /** Wall-clock ms (`Date.now()`) when the capture most recently received a frame (0 if none yet). */
  lastFrameWallMs?(): number;
  /** What the take's author should know about the capture, once it has stopped: frames it lost. */
  notes?(): string[];
  /** Skip writing frames to disk (used while recording is paused). */
  setWriting(on: boolean): void;
  /**
   * Frames on disk so far, in time order, without stopping the capture or waiting on anyone: what
   * a take saves when the capture will not stop cleanly, or a second Ctrl-C will not wait for it.
   */
  readonly written: Effect.Effect<FrameIndexEntry[], CaptureError>;
  /**
   * Stop capturing and wait for the frames still being written, for a few seconds at most: a
   * browser or session that stopped answering fails it. Later calls return the same result.
   */
  readonly stop: Effect.Effect<FrameIndexEntry[], BrowserError | CaptureError | SessionError>;
}

/** A local screencast, whose frames on disk can be listed without asking anyone. */
export interface Screencast extends TakeCapture {
  readonly written: Effect.Effect<FrameIndexEntry[]>;
  readonly stop: Effect.Effect<FrameIndexEntry[], BrowserError | CaptureError>;
}

/** A frame waiting to be written. Its name and place in the order were fixed when it arrived. */
interface PendingFrame {
  readonly entry: FrameIndexEntry;
  readonly data: string;
}

const byIndex = new Intl.Collator("en", { numeric: true });
const byTime = (frames: FrameIndexEntry[]) =>
  [...frames].sort((a, b) => a.t - b.t || byIndex.compare(a.file, b.file));

/**
 * A frame's file: its place in the order and its time, so the folder alone can be read back as
 * the index ({@link framesOnDisk}) when the capture that wrote it cannot be asked.
 */
const frameFile = (index: number, t: number, ext: string) =>
  `f${String(index).padStart(6, "0")}-t${t}.${ext}`;
const FRAME_FILE = /^f(\d+)-t(-?\d+(?:\.\d+)?)\.(?:jpg|png)$/;

/**
 * How long Chromium has to stop a screencast, and the writer to finish the frames still queued.
 * Each takes milliseconds. A Chromium that has not answered in 1.5s has stopped answering, and a
 * take that waited on it could not end, Ctrl-C included: the take is saved from the frames
 * already on disk instead.
 */
export const STOP_MS = 1_500;

/**
 * Frames on their way to disk, indexed in arrival order. At 2x one is about 400 KB every
 * 16ms, and the thread that receives them also sends the take's input; written synchronously, a
 * frame held it for 0.3ms at the median and up to 40ms on a busy disk. The writes run in the
 * thread pool instead, eight at a time, and each frame is named and placed when it arrives, so the
 * index stays exact.
 */
const frameWriter = Effect.fnUntraced(function* (
  dir: string,
  cfg: CaptureConfig,
  writingAtStart: boolean,
) {
  const ext = cfg.format === "jpeg" ? "jpg" : "png";
  const pending = yield* Queue.unbounded<PendingFrame, Cause.Done>();
  const frames: FrameIndexEntry[] = [];
  let index = 0;
  let writing = writingAtStart;
  /** The newest frame that arrived while not writing: what is on screen when writing resumes. */
  let held: { data: string; t: number } | null = null;
  let frameSize: { width: number; height: number } | null = null;

  const enqueue = (data: string, t: number) => {
    // A writer that failed takes no more frames, and the capture's stop fails with why. Queued,
    // they would only fill memory until then.
    if (writer.pollUnsafe()) return;
    // Daemon frames still need the client's offset ledger, including during disk recovery.
    const entry = { t, file: frameFile(index++, t, ext) };
    Queue.offerUnsafe(pending, { entry, data });
  };
  const write = Effect.fnUntraced(function* ({ entry, data }: PendingFrame) {
    const buf = Buffer.from(data, "base64");
    if (!frameSize)
      yield* Effect.try({
        try: () => {
          frameSize ??= readImageSize(buf, cfg.format);
        },
        catch: (cause) =>
          new CaptureError({
            message: `Frame ${entry.file} is not a ${cfg.format}: ${messageOf(cause)}`,
            cause,
          }),
      });
    yield* Effect.tryPromise({
      try: async () => {
        // Recovery by filename must never pick up any of the concurrent partial writes.
        const file = join(dir, entry.file);
        await writeFile(file + ".tmp", buf);
        await rename(file + ".tmp", file);
      },
      catch: (cause) =>
        new CaptureError({
          message: `Could not write frame ${entry.file} to ${dir}: ${messageOf(cause)}`,
          cause,
        }),
    });
    frames.push(entry);
  });
  const writer = yield* Stream.fromQueue(pending).pipe(
    Stream.mapEffect(write, { concurrency: 8 }),
    Stream.runDrain,
    Effect.forkScoped,
  );

  return {
    get frameSize() {
      return frameSize;
    },
    /** A frame that arrived, with its time on the take's clock. */
    add(data: string, t: number) {
      if (writing) enqueue(data, t);
      else held = { data, t };
    },
    setWriting(on: boolean) {
      // A page that changed while paused may not repaint again for a while, so write the frame
      // on screen now rather than leave the last one from before the pause in its place.
      if (on && !writing && held) enqueue(held.data, held.t);
      held = null;
      writing = on;
    },
    written: Effect.sync(() => byTime(frames)),
    /**
     * Take no more frames and wait for the queued ones to be written, for {@link STOP_MS} at most:
     * none if they were not all written in time. Fails with why a write failed.
     */
    finish: Effect.suspend(() => {
      Queue.endUnsafe(pending);
      return Fiber.join(writer).pipe(
        Effect.timeoutOption(STOP_MS),
        Effect.map(Option.map(() => byTime(frames))),
      );
    }),
  };
});

/**
 * Captures frames from a page using the DevTools screencast. Frames only arrive when the page
 * repaints, each tagged with a wall-clock timestamp, so the compositor can reconstruct a constant
 * frame rate without the runner having to hit a deadline.
 */
export const screencast = Effect.fn("Capture.screencast")(function* (
  page: Page,
  dir: string,
  cfg: CaptureConfig,
  opts: { writing?: boolean; deferMapping?: boolean } = {},
): Effect.fn.Return<Screencast, BrowserError, Scope.Scope> {
  mkdirSync(dir, { recursive: true });
  const origin = Date.now();
  const timeline = createTimelineClock(origin, cfg.pacing);
  let lastFrameT = -Infinity;
  const frames = yield* frameWriter(dir, cfg, opts.writing ?? true);
  let stopping = false;
  /** Why the screencast stopped answering while the take still ran. */
  let lost: unknown;

  const cdp = yield* tryBrowser(() => page.context().newCDPSession(page));
  // A tab that closed took its screencast and CDP session with it: there is nothing left to stop.
  const unlessClosed = <A>(call: Effect.Effect<A, BrowserError>) =>
    call.pipe(
      Effect.asVoid,
      Effect.catchIf(
        () => page.isClosed(),
        () => Effect.void,
      ),
    );
  cdp.on("Page.screencastFrame", (ev) => {
    const wallMs = (ev.metadata.timestamp ?? Date.now() / 1000) * 1000;
    timeline.noteFrame(wallMs);
    lastFrameT = Math.max(lastFrameT, timeline.toTake(wallMs));
    // Ack immediately so Chrome keeps producing frames.
    cdp.send("Page.screencastFrameAck", { sessionId: ev.sessionId }).catch((e: unknown) => {
      // A frame still in flight when the capture stops, or when the tab closes, has no session
      // left to ack to. Any other failure means frames stopped coming, and stop() says so.
      if (!stopping && !page.isClosed()) lost ??= e;
    });
    frames.add(ev.data, opts.deferMapping ? lastFrameT : Math.round(lastFrameT));
  });

  const stop = yield* Effect.cached(
    Effect.gen(function* () {
      stopping = true;
      const answered = yield* unlessClosed(tryBrowser(() => cdp.send("Page.stopScreencast"))).pipe(
        Effect.andThen(unlessClosed(tryBrowser(() => cdp.detach()))),
        Effect.timeoutOption(STOP_MS),
      );
      // Detached, the session delivers no more frames, so the writer can finish the ones queued. A
      // screencast that would not stop may still send some, after the take ended; the queue takes no more.
      const drained = yield* frames.finish;
      if (Option.isNone(answered))
        return yield* new BrowserError({
          message: `Chromium did not answer the screencast's stop within ${STOP_MS / 1000}s.`,
        });
      if (Option.isNone(drained))
        return yield* new CaptureError({
          message: `The frames still queued were not written to ${dir} within ${STOP_MS / 1000}s.`,
        });
      if (lost !== undefined)
        return yield* new BrowserError({
          message: `The screencast stopped delivering frames: ${messageOf(lost)}`,
          cause: lost,
        });
      return drained.value;
    }),
  );
  let stopped = false;
  const stopOnce = Effect.suspend(() => ((stopped = true), stop));
  // A capture never outlives its take, however the take ends.
  yield* Effect.addFinalizer(() => (stopped ? Effect.void : stopOnce.pipe(Effect.orDie)));

  yield* tryBrowser(() =>
    cdp.send("Page.startScreencast", {
      format: cfg.format,
      quality: cfg.format === "jpeg" ? cfg.quality : undefined,
      everyNthFrame: 1,
    }),
  );

  return {
    origin,
    get frameSize() {
      return frames.frameSize;
    },
    timeline,
    lastFrameWallMs: timeline.lastFrameWallMs,
    now: timeline.now,
    setWriting: (on: boolean) => frames.setWriting(on),
    written: frames.written,
    stop: stopOnce,
  };
});

// ---------------------------------------------------------------------------
// Deterministic capture
// ---------------------------------------------------------------------------

/**
 * The Chromium flags for drawing frames only when asked: the headless shell's switch for
 * deterministic rendering, which turns on begin-frame control and runs every compositor stage
 * before a frame is drawn, as `HeadlessExperimental.beginFrame` requires. They apply to the whole
 * browser, so a deterministic take launches its own.
 */
export const DETERMINISTIC_ARGS = ["--deterministic-mode"];

/**
 * How long Chromium has to run the page's clock for one frame and draw it. A WebGL page drawn in
 * software at 4K took 0.2s at the median and 0.4s at the 95th percentile; one that has drawn
 * nothing for 10s has stopped answering.
 */
const FRAME_MS = 10_000;

/**
 * Why deterministic capture cannot run with these browser settings, before a browser is launched
 * for nothing, or undefined when it may. Chromium has begin-frame control only in its headless
 * shell (what Playwright launches for `headless: true`), and not on macOS.
 */
export const deterministicUnsupported = (browser: BrowserConfig): string | undefined => {
  if (process.platform === "darwin")
    return 'capture.mode "deterministic" needs Chromium\'s begin-frame control, which headless Chromium does not have on macOS ("BeginFrameControl is not supported on MacOS yet"). Record the take on Linux, such as in a Docker container, or use capture.mode "screencast".';
  if (!browser.headless)
    return 'capture.mode "deterministic" needs Chromium\'s headless shell: a visible browser draws its own frames. Set browser.headless to true (drop --headed), or use capture.mode "screencast".';
  return undefined;
};

/** What a begin-frame command's failure means, said so the fix is clear. */
const beginFrameFailure = (cause: unknown) => {
  // Playwright says "cdpSession.send: Protocol error (Method): reason"; the method and reason are what matter.
  const why = messageOf(cause)
    .split("\n")[0]
    .replace(/^cdpSession\.send: Protocol error \(([\w.]+)\): /, "$1: ");
  const refused = (fix: string) =>
    `Deterministic capture needs Chromium's begin-frame control, and this Chromium refused it (${why}). ${fix}`;
  const message = /wasn't found/i.test(why)
    ? refused(
        "It needs Playwright's headless shell, which `headless: true` launches; a browser.executablePath or SCREENPLAY_CHROMIUM_PATH pointing at Chrome or Chromium cannot do it.",
      )
    : /MacOS/i.test(why)
      ? refused(
          'Record the take on Linux, such as in a Docker container, or use capture.mode "screencast".',
        )
      : `Deterministic capture could not start: ${why}. Use capture.mode "screencast" for this take.`;
  return new CaptureError({ message, cause });
};

/**
 * A new tab whose frames Chromium draws only when asked, for {@link deterministic}. Begin-frame
 * control is set as a tab is created, and Playwright creates its own tabs without it, so this one
 * is created over CDP in the context's own browser context. Playwright takes it up as one of the
 * context's pages, so input, locators and waits work on it as on any other. The tabs already
 * open (a persistent context starts with one) are closed: a take has one tab.
 */
export const beginFrameTab = Effect.fn("Capture.beginFrameTab")(function* (
  context: BrowserContext,
): Effect.fn.Return<Page, BrowserError | CaptureError> {
  const open = context.pages();
  const first = open[0] ?? (yield* tryBrowser(() => context.newPage()));
  const page = yield* Effect.tryPromise({
    try: async () => {
      const cdp = await context.newCDPSession(first);
      const { targetInfo } = await cdp.send("Target.getTargetInfo");
      // Waited on together, so a tab Chromium refuses fails here and the wait for it goes quietly.
      const [page] = await Promise.all([
        context.waitForEvent("page"),
        cdp.send("Target.createTarget", {
          url: "about:blank",
          browserContextId: targetInfo.browserContextId,
          enableBeginFrameControl: true,
        }),
      ]);
      await cdp.detach();
      return page;
    },
    catch: beginFrameFailure,
  });
  for (const p of new Set([...open, first])) yield* tryBrowser(() => p.close());
  return page;
});

interface Sleeper {
  /** Page time to wake at. */
  readonly at: number;
  readonly wake: () => void;
  cancel: () => void;
}

/**
 * The take's clock in a deterministic capture: page time, which moves one frame at a time as
 * Chromium draws. A sleep waits for the frames to reach its end, so a pause or a cursor move
 * lasts as long in the video as it was written to, however slowly the frames are drawn. Once the
 * frames stop, time and what is left of each sleep go on at the wall clock's pace, so the
 * scenario's code can run on until its tab closes.
 */
class FrameClock implements Clock.Clock {
  /** Page time drawn so far, in ms since the capture began. */
  private page = 0;
  /** When the frames stopped, on the wall clock, and the page time then. */
  private stopped: { real: number; page: number } | undefined;
  private readonly sleepers = new Set<Sleeper>();

  constructor(private readonly origin: number) {}

  /** Page time in ms since the capture began. */
  now() {
    return this.stopped ? this.stopped.page + Date.now() - this.stopped.real : this.page;
  }
  currentTimeMillisUnsafe() {
    return this.origin + this.now();
  }
  readonly currentTimeMillis = Effect.sync(() => this.currentTimeMillisUnsafe());
  currentTimeNanosUnsafe() {
    return BigInt(Math.round(this.currentTimeMillisUnsafe() * 1e6));
  }
  readonly currentTimeNanos = Effect.sync(() => this.currentTimeNanosUnsafe());
  monotonicTimeNanosUnsafe() {
    return BigInt(Math.round(this.now() * 1e6));
  }
  readonly monotonicTimeNanos = Effect.sync(() => this.monotonicTimeNanosUnsafe());

  sleep(duration: Duration.Duration): Effect.Effect<void> {
    const ms = Duration.toMillis(duration);
    if (ms <= 0) return Effect.yieldNow;
    if (!Number.isFinite(ms)) return Effect.never;
    return Effect.callback<void>((resume) => {
      const sleeper: Sleeper = {
        at: this.now() + ms,
        wake: () => resume(Effect.void),
        cancel: () => {},
      };
      this.wait(sleeper);
      return Effect.sync(() => sleeper.cancel());
    });
  }

  private wait(sleeper: Sleeper) {
    if (this.stopped) {
      const timer = setTimeout(sleeper.wake, Math.max(0, sleeper.at - this.now()));
      sleeper.cancel = () => clearTimeout(timer);
    } else {
      this.sleepers.add(sleeper);
      sleeper.cancel = () => void this.sleepers.delete(sleeper);
    }
  }

  /** A frame of page time `page` was drawn: wake the sleeps that end by then. */
  advance(page: number) {
    this.page = page;
    for (const s of this.sleepers)
      if (s.at <= page) {
        this.sleepers.delete(s);
        s.wake();
      }
  }

  /** No more frames. Later calls change nothing. */
  stop() {
    if (this.stopped) return;
    this.stopped = { real: Date.now(), page: this.page };
    const left = [...this.sleepers];
    this.sleepers.clear();
    for (const s of left) this.wait(s);
  }
}

/** A deterministic capture: a local capture, whose clock is page time. */
export interface DeterministicCapture extends Screencast {
  readonly clock: Clock.Clock;
}

/**
 * Captures a tab made by {@link beginFrameTab}, whose frames Chromium draws only when asked. The
 * page's clock (timers, animations, video, `Date.now()`) runs only between frames, as virtual
 * time, and each frame is drawn after exactly 1/fps of it: every frame the page draws is
 * captured, at an exact time, on a heavy page or a machine without a GPU too. Only realtime pacing holds each frame
 * until its time on the wall clock. Fast pacing draws the next frame as soon as possible.
 *
 * Each frame's image comes back in the begin frame's reply, so it can't be put at the wrong
 * time. The screencast would encode on other threads while the next frame is drawn, and record
 * a moving 4K page in half the time, but its timestamps sometimes follow the wall clock rather
 * than the frame's time, and an image matched to its frame by order is misplaced for good by one
 * extra or missing image.
 *
 * The take's clock is page time, through `now()` and {@link DeterministicCapture.clock}, which
 * the take's own pauses and waits run on: a `wait(1000)` lasts a second of video. Network
 * requests, and the timeouts Playwright keeps itself, still take wall-clock time.
 */
export const deterministic = Effect.fn("Capture.deterministic")(function* (
  page: Page,
  dir: string,
  cfg: CaptureConfig,
  log: (s: string) => void = () => {},
  /** The moment, as epoch ms, the page's `Date` starts at: `clean`'s clock. Default now. */
  startAt?: number,
): Effect.fn.Return<DeterministicCapture, BrowserError | CaptureError, Scope.Scope> {
  mkdirSync(dir, { recursive: true });
  const interval = 1000 / cfg.fps;
  const screenshot = {
    format: cfg.format,
    quality: cfg.format === "jpeg" ? cfg.quality : undefined,
  };
  const frames = yield* frameWriter(dir, cfg, true);
  const cdp = yield* tryBrowser(() => page.context().newCDPSession(page));
  // A tab that closed took its CDP session with it: there is nothing left to detach.
  const unlessClosed = <A>(call: Effect.Effect<A, BrowserError>) =>
    call.pipe(
      Effect.asVoid,
      Effect.catchIf(
        () => page.isClosed(),
        () => Effect.void,
      ),
    );

  // Page time stands still from here until the first frame. Chromium gives a frame's time on its
  // own clock (ms of uptime), counted from this base. The page's `Date` starts at a whole ms known
  // here, so the take's clock reads what the page reads, and a time the page stamps (where a
  // redacted element was, a spinner) is its frame's time. Measured across a call to the page
  // instead, the two clocks' difference is off by half a frame when a frame is drawn during the call.
  const origin = startAt ?? Date.now();
  const { virtualTimeTicksBase } = yield* tryBrowser(() =>
    cdp.send("Emulation.setVirtualTimePolicy", {
      policy: "pause",
      initialVirtualTime: origin / 1000,
    }),
  ).pipe(Effect.mapError(beginFrameFailure));
  const clock = new FrameClock(origin);
  /** Frames drawn, and those drawn with something new on them that brought back no image. */
  let tick = 0;
  let missing = 0;
  /** Why the frames stopped while the take still ran. */
  let lost: unknown;
  const notes: string[] = [];

  let budgetSpent: (() => void) | undefined;
  cdp.on("Emulation.virtualTimeBudgetExpired", () => budgetSpent?.());
  /** Run the page's clock for one frame: its timers, animations and video, as fast as it can. */
  const runPageClock = Effect.callback<void, BrowserError>((resume) => {
    budgetSpent = () => resume(Effect.void);
    cdp
      .send("Emulation.setVirtualTimePolicy", {
        policy: "advance",
        budget: interval,
        maxVirtualTimeTaskStarvationCount: 100,
      })
      .catch((cause: unknown) =>
        resume(Effect.fail(new BrowserError({ message: messageOf(cause), cause }))),
      );
    return Effect.sync(() => void (budgetSpent = undefined));
  }).pipe(
    Effect.timeoutOrElse({
      duration: FRAME_MS,
      orElse: () =>
        Effect.fail(
          new BrowserError({
            message: `Chromium did not run the page's clock for a frame within ${FRAME_MS / 1000}s.`,
          }),
        ),
    }),
  );

  /** When a frame of page time is due on the wall clock. Frames keep to it, and never hurry to catch up after falling behind. */
  let pace = { real: Date.now(), page: 0 };
  const drawFrame = Effect.gen(function* () {
    yield* runPageClock;
    const at = (tick + 1) * interval;
    const frame = yield* tryBrowser(() =>
      cdp.send("HeadlessExperimental.beginFrame", {
        frameTimeTicks: virtualTimeTicksBase + at,
        interval,
        screenshot,
      }),
    ).pipe(
      Effect.timeoutOrElse({
        duration: FRAME_MS,
        orElse: () =>
          Effect.fail(
            new BrowserError({
              message: `Chromium did not draw a frame within ${FRAME_MS / 1000}s.`,
            }),
          ),
      }),
    );
    tick++;
    // Floored: a frame named a fraction of a millisecond after its time would be shown a frame late.
    if (frame.screenshotData) frames.add(frame.screenshotData, Math.floor(at));
    // Without an image the frame before stays on screen: rightly when nothing changed. Chromium
    // says an image can also fail, such as while a new page's renderer starts.
    else if (frame.hasDamage) missing++;
    clock.advance(at);
    if (cfg.pacing !== "realtime") return;
    const due = pace.real + at - pace.page;
    const now = Date.now();
    if (now < due) yield* Effect.sleep(due - now);
    else if (now - due > interval) pace = { real: now, page: at };
  });

  let started = Date.now();
  let pump: Fiber.Fiber<void> | undefined;
  const stop = yield* Effect.cached(
    Effect.gen(function* () {
      if (pump) yield* Fiber.interrupt(pump);
      clock.stop();
      const wallSeconds = (Date.now() - started) / 1000;
      const detached = yield* unlessClosed(tryBrowser(() => cdp.detach())).pipe(
        Effect.timeoutOption(STOP_MS),
      );
      const drained = yield* frames.finish;
      log(
        `Deterministic capture: ${tick} frames for ${((tick * interval) / 1000).toFixed(1)}s of page time, drawn in ${wallSeconds.toFixed(1)}s (${(tick / Math.max(wallSeconds, 0.001)).toFixed(0)} fps on the wall clock)${missing ? `; ${missing} changed but brought back no image` : ""}.`,
      );
      // A frame or two held for one more frame doesn't show. More than 1 in 100 does.
      if (missing >= Math.max(3, tick / 100))
        notes.push(
          `Deterministic capture: Chromium drew ${missing} of the take's ${tick} frames without an image, so the video holds the frame before at those moments. Record the take again; if it happens again, use capture.mode "screencast".`,
        );
      if (Option.isNone(detached))
        return yield* new BrowserError({
          message: `Chromium did not answer the capture's stop within ${STOP_MS / 1000}s.`,
        });
      if (Option.isNone(drained))
        return yield* new CaptureError({
          message: `The frames still queued were not written to ${dir} within ${STOP_MS / 1000}s.`,
        });
      if (lost !== undefined)
        return yield* new BrowserError({
          message: `Chromium stopped drawing frames: ${messageOf(lost)}`,
          cause: lost,
        });
      return drained.value;
    }),
  );
  let stopped = false;
  const stopOnce = Effect.suspend(() => ((stopped = true), stop));
  // A capture never outlives its take, however the take ends.
  yield* Effect.addFinalizer(() => (stopped ? Effect.void : stopOnce.pipe(Effect.orDie)));

  started = Date.now();
  // The first frame is drawn here, so a Chromium that cannot draw them fails the take as it starts, saying why.
  yield* drawFrame.pipe(Effect.mapError(beginFrameFailure));
  pump = yield* Effect.forever(drawFrame).pipe(
    Effect.catch((e) =>
      Effect.sync(() => {
        // A tab that closed draws no more frames, which is no failure of the capture.
        if (!page.isClosed()) lost ??= e;
        clock.stop();
      }),
    ),
    Effect.forkScoped,
  );

  return {
    origin,
    get frameSize() {
      return frames.frameSize;
    },
    now: () => clock.now(),
    clock,
    notes: () => notes,
    setWriting: (on: boolean) => frames.setWriting(on),
    written: frames.written,
    stop: stopOnce,
  };
});

/**
 * Whether deterministic capture works on this machine: a headless shell launched with
 * {@link DETERMINISTIC_ARGS} takes a tab with begin-frame control and draws a frame in it.
 * Undefined when it does, or why not.
 */
export const deterministicProbe = (cfg: BrowserConfig): Effect.Effect<string | undefined> =>
  Effect.gen(function* () {
    const exe = yield* executablePath(cfg);
    yield* Effect.acquireUseRelease(
      tryBrowser(() =>
        chromium.launch({ headless: true, executablePath: exe, args: DETERMINISTIC_ARGS }),
      ),
      (browser) =>
        Effect.gen(function* () {
          const page = yield* beginFrameTab(yield* tryBrowser(() => browser.newContext()));
          const cdp = yield* tryBrowser(() => page.context().newCDPSession(page));
          yield* tryBrowser(() => cdp.send("HeadlessExperimental.beginFrame", {})).pipe(
            Effect.mapError(beginFrameFailure),
          );
        }),
      (browser) => Effect.promise(() => browser.close()).pipe(Effect.timeoutOption(2_000)),
    );
  }).pipe(
    Effect.timeoutOrElse({
      duration: 20_000,
      orElse: () =>
        Effect.fail(new BrowserError({ message: "Chromium did not answer within 20s." })),
    }),
    Effect.as(undefined),
    // The reason is the answer: doctor reports it.
    Effect.catchTag(["BrowserError", "CaptureError"], (e) => Effect.succeed(e.message)),
  );

function readImageSize(buf: Buffer, format: "jpeg" | "png"): { width: number; height: number } {
  if (format === "png") {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // JPEG: walk markers until SOF0/SOF2
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = buf[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    const len = buf.readUInt16BE(i + 2);
    i += 2 + len;
  }
  throw new Error("Could not read JPEG size");
}

/** Whether an image was written to its end: a JPEG closes with its EOI marker, a PNG with its IEND chunk. */
const imageEnds = (buf: Buffer, format: "jpeg" | "png") =>
  format === "png"
    ? buf.subarray(-8, -4).toString("latin1") === "IEND"
    : buf.length > 2 && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9;

/**
 * The frames in `dir`, read back from their names, for a capture that cannot be asked for its
 * index: a session daemon that stopped answering. Writes are atomic. Also check the newest
 * file in case an older daemon was interrupted during a write.
 */
export const framesOnDisk = (dir: string, format: "jpeg" | "png") =>
  Effect.try({
    try: () => {
      const named = readdirSync(dir)
        .flatMap((file) => {
          const m = FRAME_FILE.exec(file);
          return m ? [{ index: Number(m[1]), entry: { t: Number(m[2]), file } }] : [];
        })
        .sort((a, b) => a.index - b.index);
      const newest = named.at(-1);
      if (newest && !imageEnds(readFileSync(join(dir, newest.entry.file)), format)) named.pop();
      const first = named[0];
      return {
        frames: byTime(named.map((f) => f.entry)),
        frameSize: first ? readImageSize(readFileSync(join(dir, first.entry.file)), format) : null,
      };
    },
    catch: (cause) =>
      new CaptureError({
        message: `Could not read back the frames in ${dir}: ${messageOf(cause)}`,
        cause,
      }),
  });

/** {@link screencast} for code outside Effect, such as the session daemon's capture command. */
export class FrameCapture implements Capture {
  private running?: { capture: Screencast; scope: Scope.Closeable };
  private writing = true;

  constructor(
    private page: Page,
    private dir: string,
    private cfg: CaptureConfig,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  /** Wall-clock ms of capture origin. Event timestamps are relative to this. */
  get originTime() {
    return this.running?.capture.origin ?? 0;
  }

  get frameSize() {
    return this.running?.capture.frameSize ?? null;
  }

  /** Wall-clock ms (`Date.now()`) when the screencast most recently received a frame (0 if none yet). */
  get lastFrameWallMs() {
    return this.running?.capture.lastFrameWallMs?.() ?? 0;
  }

  now() {
    return Date.now() - this.originTime;
  }

  async start() {
    if (this.running) return;
    const scope = Scope.makeUnsafe();
    const capture = await Effect.runPromise(
      screencast(this.page, this.dir, this.cfg, { writing: this.writing, deferMapping: true }).pipe(
        Scope.provide(scope),
        Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
      ),
    );
    this.running = { capture, scope };
  }

  /** Skip writing frames to disk (used while recording is paused). */
  setWriting(on: boolean) {
    this.writing = on;
    this.running?.capture.setWriting(on);
  }

  /** Frames written so far, in time order, without stopping the screencast. */
  written(): FrameIndexEntry[] {
    return this.running ? Effect.runSync(this.running.capture.written) : [];
  }

  async stop(): Promise<FrameIndexEntry[]> {
    if (!this.running) return [];
    const { capture, scope } = this.running;
    return Effect.runPromise(capture.stop.pipe(Effect.ensuring(Scope.close(scope, Exit.void))));
  }
}

/** How long the daemon has to answer a capture call. One that has stopped answering cannot hold a take open. */
const CAPTURE_CALL_MS = 15_000;
/**
 * How long the daemon has to stop a capture: its own stop of the screencast, bounded by
 * {@link STOP_MS}, and a moment more. One that has not answered by then has stopped answering, and
 * the take, or the Ctrl-C ending it, is saved from the frames it wrote instead.
 */
const CAPTURE_STOP_MS = STOP_MS + 1_000;

/**
 * The screencast of a tab in the session's browser, run by the session daemon. Its pipe to
 * Chromium carries a 4K frame every 16ms; the WebSocket a second client attaches over does not
 * keep up, and drops a 2x scroll to under 50 fps. The daemon writes the frames to `dir` and the
 * take reads them from there, on the same clock (both are Date.now() on this machine).
 */
export const sessionScreencast = Effect.fn("Capture.sessionScreencast")(function* (
  info: SessionInfo,
  page: Page,
  dir: string,
  cfg: CaptureConfig,
): Effect.fn.Return<TakeCapture, BrowserError | CaptureError | SessionError, Scope.Scope> {
  mkdirSync(dir, { recursive: true });
  const target = yield* tryBrowser(async () => {
    const cdp = await page.context().newCDPSession(page);
    const { targetInfo } = await cdp.send("Target.getTargetInfo");
    await cdp.detach();
    return targetInfo.targetId;
  });
  const client = yield* sessionClient(info);
  /** One capture call. The daemon refusing it (its tab or capture is gone) fails the capture. */
  const call = <A>(
    what: string,
    rpc: Effect.Effect<A, BrowserError | RpcClientError>,
    within = CAPTURE_CALL_MS,
  ) =>
    rpc.pipe(
      reaching(info),
      Effect.catchTag("BrowserError", (e) =>
        Effect.fail(
          new CaptureError({ message: `Session capture failed: ${e.message}`, cause: e }),
        ),
      ),
      Effect.timeoutOrElse({
        duration: within,
        orElse: () =>
          Effect.fail(
            new CaptureError({
              message: `Session capture failed: the session did not answer the capture's ${what} within ${within / 1000}s.`,
            }),
          ),
      }),
    );
  const { id, origin } = yield* call("start", client.CaptureStart({ target, dir, cfg }));
  let frameSize: { width: number; height: number } | null = null;

  const timeline = createTimelineClock(origin, cfg.pacing);
  const mapped = (frames: FrameIndexEntry[]) =>
    frames.map((f) => ({ ...f, t: Math.round(timeline.mapRelative(f.t)) }));
  const services = yield* Effect.context();
  // Serialize pause/resume even when two changes happen in the same turn.
  const changes = yield* Queue.unbounded<boolean, Cause.Done>();
  const writing = yield* Stream.fromQueue(changes).pipe(
    Stream.runForEach((on) =>
      call("writing", client.CaptureSetWriting({ id, on }), 500).pipe(Effect.ignore),
    ),
    Effect.forkScoped,
  );
  const stop = yield* Effect.cached(
    Effect.gen(function* () {
      Queue.endUnsafe(changes);
      yield* Fiber.join(writing).pipe(Effect.timeoutOption(500));
      return yield* call("stop", client.CaptureStop({ id }), CAPTURE_STOP_MS);
    }).pipe(
      Effect.map((r) => {
        frameSize = r.frameSize;
        return mapped(r.frames);
      }),
    ),
  );
  let stopped = false;
  const stopOnce = Effect.suspend(() => ((stopped = true), stop));
  yield* Effect.addFinalizer(() =>
    stopped
      ? Effect.void
      : stopOnce.pipe(
          // A daemon that no longer answers, or no longer knows this capture, has none left to
          // stop. One that does also stops it when the tab closes, which the take's scope does next.
          Effect.catchTag(["SessionError", "CaptureError"], () => Effect.void),
          Effect.orDie,
        ),
  );

  return {
    origin,
    get frameSize() {
      return frameSize;
    },
    timeline,
    lastFrameWallMs: timeline.lastFrameWallMs,
    now: timeline.now,
    probeLastFrame: () =>
      Effect.runPromiseWith(services)(
        call("activity", client.CaptureActivity({ id }), 250).pipe(
          Effect.map(({ lastFrameWallMs }) => {
            timeline.noteFrame(lastFrameWallMs);
            return timeline.lastFrameWallMs();
          }),
        ),
      ),
    setWriting(on) {
      if (!stopped) Queue.offerUnsafe(changes, on);
    },
    // Read from the folder rather than asked of the daemon: a take wants it when the daemon would
    // not stop the capture, and so may not answer at all.
    written: framesOnDisk(dir, cfg.format).pipe(
      Effect.map((disk) => {
        frameSize ??= disk.frameSize;
        return mapped(disk.frames);
      }),
    ),
    stop: stopOnce,
  };
});
