import type { Page } from "playwright";
import { mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Cause, Effect, Exit, Fiber, Queue, Schema, Scope, Stream } from "effect";
import type { CaptureConfig, FrameIndexEntry } from "../types.js";
import { FrameIndexEntry as FrameEntry } from "../schema/manifest.js";
import { describeIssue } from "../schema/issue.js";
import { BrowserError, CaptureError, SessionError, SessionNotRunning, messageOf } from "../errors.js";
import { tryBrowser } from "../browser.js";
import { sendCommand, type SessionInfo } from "./session-store.js";

/** What a take needs from its frame source: a local screencast, or one the session daemon runs. */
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
  /** Frames on disk so far, in time order, without stopping the capture. */
  readonly written: Effect.Effect<FrameIndexEntry[], CaptureError | SessionError>;
  /** Stop capturing and wait for the frames still being written. Later calls return the same frames. */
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
    const entry = { t: Math.round(t), file: `f${String(index++).padStart(6, "0")}.${ext}` };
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
      yield* unlessClosed(tryBrowser(() => cdp.send("Page.stopScreencast")));
      yield* unlessClosed(tryBrowser(() => cdp.detach()));
      // Detached, the session delivers no more frames, so the writer can finish the ones queued.
      Queue.endUnsafe(pending);
      yield* Fiber.join(writer);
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

const CaptureReply = Schema.Struct({
  ok: Schema.Boolean,
  lines: Schema.optional(Schema.Array(Schema.String)),
  id: Schema.optional(Schema.String),
  origin: Schema.optional(Schema.Number),
  frames: Schema.optional(Schema.mutable(Schema.Array(FrameEntry))),
  frameSize: Schema.optional(Schema.NullOr(Schema.Struct({ width: Schema.Number, height: Schema.Number }))),
});
const decodeCaptureReply = Schema.decodeUnknownEffect(CaptureReply);

/** One `/capture` command to the session daemon. */
const captureCommand = (info: SessionInfo, body: Record<string, unknown>) =>
  Effect.tryPromise({
    try: () => sendCommand(info, "/capture", body),
    catch: (cause) =>
      cause instanceof SessionError ? cause : new SessionError({ reason: new SessionNotRunning({ message: messageOf(cause), port: info.port }) }),
  }).pipe(
    Effect.flatMap((reply) =>
      decodeCaptureReply(reply).pipe(
        Effect.mapError((e) => new CaptureError({ message: `The session's capture reply is not valid: ${describeIssue(e.issue).text}.` })),
      ),
    ),
    Effect.flatMap((reply) => (reply.ok ? Effect.succeed(reply) : Effect.fail(new CaptureError({ message: `Session capture failed: ${(reply.lines ?? []).join(" ")}` })))),
  );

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
  const started = yield* captureCommand(info, { action: "start", target, dir, cfg });
  const id = started.id ?? "";
  const origin = started.origin ?? 0;
  let frameSize: { width: number; height: number } | null = null;

  const stop = yield* Effect.cached(
    captureCommand(info, { action: "stop", id }).pipe(
      Effect.map((r) => {
        frameSize = r.frameSize ?? null;
        return r.frames ?? [];
      }),
    ),
  );
  let stopped = false;
  const stopOnce = Effect.suspend(() => ((stopped = true), stop));
  yield* Effect.addFinalizer(() =>
    stopped
      ? Effect.void
      : stopOnce.pipe(
          // A daemon that no longer answers has no capture left to stop. One that does also stops
          // it when the tab closes, which the take's scope does next.
          Effect.catchTag("SessionError", () => Effect.void),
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
    written: captureCommand(info, { action: "written", id }).pipe(Effect.map((r) => r.frames ?? [])),
    stop: stopOnce,
  };
});

/** {@link sessionScreencast} for code outside Effect. */
export class SessionCapture implements Capture {
  private running?: { capture: TakeCapture; scope: Scope.Closeable };

  constructor(
    private info: SessionInfo,
    private page: Page,
    private dir: string,
    private cfg: CaptureConfig,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  get frameSize() {
    return this.running?.capture.frameSize ?? null;
  }

  async start() {
    if (this.running) return;
    const scope = Effect.runSync(Scope.make());
    const capture = await Effect.runPromise(
      sessionScreencast(this.info, this.page, this.dir, this.cfg).pipe(
        Scope.provide(scope),
        Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
      ),
    );
    this.running = { capture, scope };
  }

  now() {
    return Date.now() - (this.running?.capture.origin ?? 0);
  }

  setWriting() {}

  async written(): Promise<FrameIndexEntry[]> {
    return this.running ? Effect.runPromise(this.running.capture.written) : [];
  }

  async stop(): Promise<FrameIndexEntry[]> {
    if (!this.running) return [];
    const { capture, scope } = this.running;
    return Effect.runPromise(capture.stop.pipe(Effect.ensuring(Scope.close(scope, Exit.void))));
  }
}
