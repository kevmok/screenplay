import type { Page } from "playwright";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Cause, Effect, Exit, Fiber, Option, Queue, Scope, Stream } from "effect";
import type { CaptureConfig, FrameIndexEntry } from "../types.js";
import { BrowserError, CaptureError, SessionError, messageOf } from "../errors.js";
import { tryBrowser } from "../browser.js";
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
  /** Wall-clock ms of the capture origin. Event timestamps are relative to this. */
  readonly origin: number;
  /** The size of the frames: known once one is written, or for a session capture once it stops. */
  readonly frameSize: { width: number; height: number } | null;
  now(): number;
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

const byTime = (frames: FrameIndexEntry[]) => [...frames].sort((a, b) => a.t - b.t);

/**
 * A frame's file: its place in the order and its time, so the folder alone can be read back as
 * the index ({@link framesOnDisk}) when the capture that wrote it cannot be asked.
 */
const frameFile = (index: number, t: number, ext: string) => `f${String(index).padStart(6, "0")}-t${t}.${ext}`;
const FRAME_FILE = /^f(\d+)-t(-?\d+)\.(?:jpg|png)$/;

/**
 * How long Chromium has to stop a screencast, and the writer to finish the frames still queued.
 * Each takes milliseconds. A Chromium that has not answered in 1.5s has stopped answering, and a
 * take that waited on it could not end, Ctrl-C included: the take is saved from the frames
 * already on disk instead.
 */
export const STOP_MS = 1_500;

/**
 * Captures frames from a page using the DevTools screencast. Frames only arrive when the page
 * repaints, each tagged with a wall-clock timestamp, so the compositor can reconstruct a constant
 * frame rate without the runner having to hit a deadline.
 *
 * The frames go through a stream to the disk. At 2x one is about 400 KB every 16ms, and the thread
 * that receives them also sends the take's input; written synchronously, a frame held it for
 * 0.3ms at the median and up to 40ms on a busy disk. The writes run in the thread pool instead,
 * one at a time, and each frame is named and placed when it arrives, so the index stays exact.
 */
export const screencast = Effect.fn("Capture.screencast")(function* (
  page: Page,
  dir: string,
  cfg: CaptureConfig,
  opts: { writing?: boolean } = {},
): Effect.fn.Return<Screencast, BrowserError, Scope.Scope> {
  mkdirSync(dir, { recursive: true });
  const origin = Date.now();
  const ext = cfg.format === "jpeg" ? "jpg" : "png";
  const pending = yield* Queue.unbounded<PendingFrame, Cause.Done>();
  const frames: FrameIndexEntry[] = [];
  let index = 0;
  let writing = opts.writing ?? true;
  /** The newest frame that arrived while not writing: what is on screen when writing resumes. */
  let held: { data: string; t: number } | null = null;
  let frameSize: { width: number; height: number } | null = null;
  let stopping = false;
  /** Why the screencast stopped answering while the take still ran. */
  let lost: unknown;

  const enqueue = (data: string, t: number) => {
    // A writer that failed takes no more frames, and stop() fails with why. Queued, they would
    // only fill memory until then.
    if (writer.pollUnsafe()) return;
    const at = Math.round(t);
    const entry = { t: at, file: frameFile(index++, at, ext) };
    Queue.offerUnsafe(pending, { entry, data });
  };
  const write = Effect.fnUntraced(function* ({ entry, data }: PendingFrame) {
    const buf = Buffer.from(data, "base64");
    frameSize ??= yield* Effect.try({
      try: () => readImageSize(buf, cfg.format),
      catch: (cause) => new CaptureError({ message: `Frame ${entry.file} is not a ${cfg.format}: ${messageOf(cause)}`, cause }),
    });
    yield* Effect.tryPromise({
      try: () => writeFile(join(dir, entry.file), buf),
      catch: (cause) => new CaptureError({ message: `Could not write frame ${entry.file} to ${dir}: ${messageOf(cause)}`, cause }),
    });
    frames.push(entry);
  });
  const writer = yield* Stream.fromQueue(pending).pipe(Stream.runForEach(write), Effect.forkScoped);

  const cdp = yield* tryBrowser(() => page.context().newCDPSession(page));
  // A tab that closed took its screencast and CDP session with it: there is nothing left to stop.
  const unlessClosed = <A>(call: Effect.Effect<A, BrowserError>) => call.pipe(Effect.asVoid, Effect.catchIf(() => page.isClosed(), () => Effect.void));
  cdp.on("Page.screencastFrame", (ev) => {
    const t = (ev.metadata.timestamp ?? Date.now() / 1000) * 1000 - origin;
    // Ack immediately so Chrome keeps producing frames.
    cdp.send("Page.screencastFrameAck", { sessionId: ev.sessionId }).catch((e: unknown) => {
      // A frame still in flight when the capture stops, or when the tab closes, has no session
      // left to ack to. Any other failure means frames stopped coming, and stop() says so.
      if (!stopping && !page.isClosed()) lost ??= e;
    });
    if (writing) enqueue(ev.data, t);
    else held = { data: ev.data, t };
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
      Queue.endUnsafe(pending);
      const drained = yield* Fiber.join(writer).pipe(Effect.timeoutOption(STOP_MS));
      if (Option.isNone(answered)) return yield* new BrowserError({ message: `Chromium did not answer the screencast's stop within ${STOP_MS / 1000}s.` });
      if (Option.isNone(drained)) return yield* new CaptureError({ message: `The frames still queued were not written to ${dir} within ${STOP_MS / 1000}s.` });
      if (lost !== undefined) return yield* new BrowserError({ message: `The screencast stopped delivering frames: ${messageOf(lost)}`, cause: lost });
      return byTime(frames);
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
      return frameSize;
    },
    now: () => Date.now() - origin,
    setWriting(on: boolean) {
      // A page that changed while paused may not repaint again for a while, so write the frame
      // on screen now rather than leave the last one from before the pause in its place.
      if (on && !writing && held) enqueue(held.data, held.t);
      held = null;
      writing = on;
    },
    written: Effect.sync(() => byTime(frames)),
    stop: stopOnce,
  };
});

function readImageSize(buf: Buffer, format: "jpeg" | "png"): { width: number; height: number } {
  if (format === "png") {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // JPEG: walk markers until SOF0/SOF2
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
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
  format === "png" ? buf.subarray(-8, -4).toString("latin1") === "IEND" : buf.length > 2 && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9;

/**
 * The frames in `dir`, read back from their names, for a capture that cannot be asked for its
 * index: a session daemon that stopped answering. Frames are written one at a time in order, so
 * only the newest can have been cut short; it is left out unless its image ends.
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
    catch: (cause) => new CaptureError({ message: `Could not read back the frames in ${dir}: ${messageOf(cause)}`, cause }),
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

  now() {
    return Date.now() - this.originTime;
  }

  async start() {
    if (this.running) return;
    const scope = Effect.runSync(Scope.make());
    const capture = await Effect.runPromise(
      screencast(this.page, this.dir, this.cfg, { writing: this.writing }).pipe(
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
  const call = <A>(what: string, rpc: Effect.Effect<A, BrowserError | RpcClientError>, within = CAPTURE_CALL_MS) =>
    rpc.pipe(
      reaching(info),
      Effect.catchTag("BrowserError", (e) => Effect.fail(new CaptureError({ message: `Session capture failed: ${e.message}`, cause: e }))),
      Effect.timeoutOrElse({
        duration: within,
        orElse: () => Effect.fail(new CaptureError({ message: `Session capture failed: the session did not answer the capture's ${what} within ${within / 1000}s.` })),
      }),
    );
  const { id, origin } = yield* call("start", client.CaptureStart({ target, dir, cfg }));
  let frameSize: { width: number; height: number } | null = null;

  const stop = yield* Effect.cached(
    call("stop", client.CaptureStop({ id }), CAPTURE_STOP_MS).pipe(
      Effect.map((r) => {
        frameSize = r.frameSize;
        return r.frames;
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
    now: () => Date.now() - origin,
    /**
     * Every frame is written; the take trims to its recording segments when it saves, keeping the
     * frame on screen as each one starts. Skipping the paused ones only saved disk writes.
     */
    setWriting() {},
    // Read from the folder rather than asked of the daemon: a take wants it when the daemon would
    // not stop the capture, and so may not answer at all.
    written: framesOnDisk(dir, cfg.format).pipe(
      Effect.map((disk) => {
        frameSize ??= disk.frameSize;
        return disk.frames;
      }),
    ),
    stop: stopOnce,
  };
});
