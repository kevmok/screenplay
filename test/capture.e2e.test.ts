import { assert, beforeAll, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { tabOfTarget } from "../src/browser.js";
import { resolveConfig } from "../src/config.js";
import { framesOnDisk, screencast, sessionScreencast } from "../src/runner/capture.js";
import type { FrameIndexEntry as Frame } from "../src/schema/manifest.js";
import { SessionRpcs } from "../src/protocol.js";
import { CommandQueue, layerHttp, layerServe, serverPort } from "../src/protocol-server.js";

const hasChromium = existsSync(chromium.executablePath());
type Size = { width: number; height: number } | null;

// Writes are asynchronous now, so the order and the names have to come from when frames arrive.
describe("the screencast", () => {
  /** A screencast of a moving box, paused for a while in the middle, as the hook left it. */
  let take: {
    dir: string;
    frames: Frame[];
    pausedAt: number;
    resumedAt: number;
    onDisk: string[];
    readBack: { frames: Frame[]; frameSize: Size };
    frameSize: Size;
    stoppedAgain: Frame[];
  };
  beforeAll(
    () =>
      Effect.gen(function* () {
        if (!hasChromium) return;
        const browser = yield* Effect.acquireRelease(
          Effect.promise(() => chromium.launch({ headless: true })),
          (b) => Effect.promise(() => b.close()),
        );
        const page = yield* Effect.promise(() =>
          browser.newPage({ viewport: { width: 320, height: 200 } }),
        );
        yield* Effect.promise(() =>
          page.setContent(`<div id="box" style="width:80px;height:80px;background:#08f"></div>
          <script>let i = 0; setInterval(() => { box.style.transform = "translateX(" + (i++ % 200) + "px)"; }, 16);</script>`),
        );
        const dir = mkdtempSync(join(tmpdir(), "screenplay-cast-"));
        const cast = yield* screencast(page, dir, resolveConfig().capture);

        yield* Effect.sleep("500 millis");
        const pausedAt = cast.now();
        cast.setWriting(false);
        yield* Effect.sleep("400 millis");
        const resumedAt = cast.now();
        cast.setWriting(true);
        yield* Effect.sleep("300 millis");
        const frames = yield* cast.stop;
        take = {
          dir,
          frames,
          pausedAt,
          resumedAt,
          onDisk: readdirSync(dir).sort(),
          readBack: yield* framesOnDisk(dir, "jpeg"),
          frameSize: cast.frameSize,
          stoppedAgain: yield* cast.stop,
        };
      }),
    30_000,
  );

  it.skipIf(!hasChromium)(
    "writes frames in arrival order, and a paused one only as writing resumes",
    () => {
      const { frames, pausedAt, resumedAt } = take;
      assert.isAbove(frames.length, 10);
      // Listed in time order. Named in the order they arrived, with no gaps, and their time. Under
      // load a frame can arrive a little after one stamped later than it, so the two orders may differ.
      for (let i = 1; i < frames.length; i++) assert.isAtLeast(frames[i].t, frames[i - 1].t);
      const arrived = [...frames].sort((a, b) => a.file.localeCompare(b.file));
      arrived.forEach((f, i) =>
        assert.strictEqual(f.file, `f${String(i).padStart(6, "0")}-t${f.t}.jpg`),
      );
      // Every frame listed is on disk, and nothing else is.
      assert.deepStrictEqual(
        take.onDisk,
        arrived.map((f) => f.file),
      );
      // The folder alone reads back as the same index, as a take reads a session daemon's that stopped answering.
      assert.deepStrictEqual(take.readBack, { frames, frameSize: { width: 320, height: 200 } });
      // While paused only the newest frame is kept, and it is written when writing resumes.
      const paused = frames.filter((f) => f.t > pausedAt + 40 && f.t < resumedAt - 40);
      assert.isAtMost(paused.length, 1);
      assert.deepStrictEqual(take.frameSize, { width: 320, height: 200 });
      // Stopping again returns the same frames.
      assert.deepStrictEqual(take.stoppedAgain, frames);
    },
  );
});

/** The smallest JPEG `readImageSize` reads: start, a frame header for 320x200, and the end marker. */
const jpeg = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0xc8, 0x01, 0x40, 0x01, 0x01, 0x11, 0x00, 0xff,
  0xd9,
]);

it.effect("frames read back from their names, leaving out a newest one cut short", () =>
  Effect.gen(function* () {
    const dir = mkdtempSync(join(tmpdir(), "screenplay-disk-"));
    // A frame can arrive stamped just before the capture's origin.
    writeFileSync(join(dir, "f000000-t-5.jpg"), jpeg);
    writeFileSync(join(dir, "f000001-t20.jpg"), jpeg);
    writeFileSync(join(dir, "f000002-t36.jpg"), jpeg);
    // The daemon stopped while writing this one.
    writeFileSync(join(dir, "f000003-t52.jpg"), jpeg.subarray(0, 9));
    writeFileSync(join(dir, "notes.txt"), "not a frame");
    const disk = yield* framesOnDisk(dir, "jpeg");
    assert.deepStrictEqual(disk.frames, [
      { t: -5, file: "f000000-t-5.jpg" },
      { t: 20, file: "f000001-t20.jpg" },
      { t: 36, file: "f000002-t36.jpg" },
    ]);
    assert.deepStrictEqual(disk.frameSize, { width: 320, height: 200 });
  }),
);

/** A daemon that starts a capture and then stops answering, as one that was suspended does. */
const hungDaemon = layerServe.pipe(
  Layer.provide(
    SessionRpcs.toLayer(
      Effect.succeed(
        SessionRpcs.of({
          Shutdown: () => Effect.void,
          Do: () => Effect.never,
          Look: () => Effect.never,
          Journal: () => Effect.never,
          Export: () => Effect.never,
          Mark: () => Effect.never,
          CaptureStart: () => Effect.succeed({ id: "1", origin: Date.now() }),
          CaptureWritten: () => Effect.never,
          CaptureStop: () => Effect.never,
        }),
      ),
    ),
  ),
  Layer.provide(CommandQueue.layer((what) => `${what} ran out of time`)),
  Layer.provideMerge(layerHttp),
);

describe("a session take's stop", () => {
  /** The stop of a session take whose daemon stopped answering, as the hook saw it. */
  let stop: { message: string; asked: number; answered: number; written: Frame[]; frameSize: Size };
  beforeAll(
    () =>
      Effect.gen(function* () {
        if (!hasChromium) return;
        const browser = yield* Effect.acquireRelease(
          Effect.promise(() => chromium.launch({ headless: true })),
          (b) => Effect.promise(() => b.close()),
        );
        const page = yield* Effect.promise(() => browser.newPage());
        const dir = mkdtempSync(join(tmpdir(), "screenplay-session-cast-"));
        const controlPort = yield* serverPort;
        const info = {
          pid: process.pid,
          port: 9302,
          cdpUrl: "http://127.0.0.1:9302",
          userDataDir: "/tmp/none",
          startedAt: new Date().toISOString(),
          controlPort,
        };
        const cast = yield* sessionScreencast(info, page, dir, resolveConfig().capture);
        // What the daemon wrote before it stopped answering.
        writeFileSync(join(dir, "f000000-t12.jpg"), jpeg);
        writeFileSync(join(dir, "f000001-t29.jpg"), jpeg);

        const asked = Date.now();
        const error = yield* Effect.flip(cast.stop);
        stop = {
          message: error.message,
          asked,
          answered: Date.now(),
          written: yield* cast.written,
          frameSize: cast.frameSize,
        };
      }).pipe(Effect.provide(hungDaemon)),
    30_000,
  );

  it.skipIf(!hasChromium)(
    "gives up on a daemon that stopped answering, and its frames read back from the folder",
    () => {
      const waited = stop.answered - stop.asked;
      assert.strictEqual(
        stop.message,
        "Session capture failed: the session did not answer the capture's stop within 2.5s.",
      );
      assert.isAtLeast(waited, 2400);
      assert.isBelow(waited, 4000);
      assert.deepStrictEqual(stop.written, [
        { t: 12, file: "f000000-t12.jpg" },
        { t: 29, file: "f000001-t29.jpg" },
      ]);
      assert.deepStrictEqual(stop.frameSize, { width: 320, height: 200 });
    },
  );
});

// `screenplay record` makes its tab over a connection of its own, then asks the daemon for the
// tab's screencast. Chromium answers the record before the daemon's Playwright has set the tab up.
describe("a tab made over another connection", () => {
  let found: { asked: string; got?: string; listed: boolean };
  let unknown: string | undefined;
  beforeAll(
    () =>
      Effect.gen(function* () {
        if (!hasChromium) return;
        const browser = yield* Effect.acquireRelease(
          Effect.promise(() => chromium.launch({ headless: true })),
          (b) => Effect.promise(() => b.close()),
        );
        const context = yield* Effect.promise(() => browser.newContext());
        const targetOf = (page: Page) =>
          Effect.promise(
            async () =>
              (await (await context.newCDPSession(page)).send("Target.getTargetInfo")).targetInfo,
          );
        const { browserContextId } = yield* targetOf(
          yield* Effect.promise(() => context.newPage()),
        );
        const other = yield* Effect.promise(() => browser.newBrowserCDPSession());
        const { targetId } = yield* Effect.promise(() =>
          other.send("Target.createTarget", { url: "about:blank", browserContextId }),
        );
        const tab = yield* tabOfTarget(context, targetId);
        found = {
          asked: targetId,
          got: tab && (yield* targetOf(tab)).targetId,
          listed: Boolean(tab && context.pages().includes(tab)),
        };
        unknown = (yield* tabOfTarget(context, "0".repeat(32), 200))?.url();
      }),
    30_000,
  );

  it.skipIf(!hasChromium)(
    "is found once this connection lists it, and a tab that never comes is not",
    () => {
      assert.strictEqual(found.got, found.asked);
      assert.isTrue(found.listed);
      assert.strictEqual(unknown, undefined);
    },
  );
});
