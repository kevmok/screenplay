import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { resolveConfig } from "../src/config.js";
import { screencast } from "../src/runner/capture.js";

const hasChromium = existsSync(chromium.executablePath());

// Writes are asynchronous now, so the order and the names have to come from when frames arrive.
it.live.skipIf(!hasChromium)("the screencast writes frames in arrival order, and a paused one only as writing resumes", () =>
  Effect.gen(function* () {
    const browser = yield* Effect.acquireRelease(
      Effect.promise(() => chromium.launch({ headless: true })),
      (b) => Effect.promise(() => b.close()),
    );
    const page = yield* Effect.promise(() => browser.newPage({ viewport: { width: 320, height: 200 } }));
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

    assert.isAbove(frames.length, 10);
    // Named in the order they arrived, with no gaps, and that is time order.
    frames.forEach((f, i) => assert.strictEqual(f.file, `f${String(i).padStart(6, "0")}.jpg`));
    for (let i = 1; i < frames.length; i++) assert.isAtLeast(frames[i].t, frames[i - 1].t);
    // Every frame listed is on disk, and nothing else is.
    assert.deepStrictEqual(readdirSync(dir).sort(), frames.map((f) => f.file));
    // While paused only the newest frame is kept, and it is written when writing resumes.
    const paused = frames.filter((f) => f.t > pausedAt + 40 && f.t < resumedAt - 40);
    assert.isAtMost(paused.length, 1);
    assert.deepStrictEqual(cast.frameSize, { width: 320, height: 200 });
    // Stopping again returns the same frames.
    assert.deepStrictEqual(yield* cast.stop, frames);
  }));
