/**
 * The capture's frame rate and latency for one window, partly then fully covered by the stand-in.
 * The fixture draws the epoch ms into a strip of 32 blocks on every frame it paints; reading the
 * strip back out of each saved JPEG gives the true latency from the app drawing to the helper
 * holding the frame, next to ScreenCaptureKit's own presentation stamp.
 *
 *   node capture-check.ts [--size 1280x800] [--seconds 3] [--conds A,B] [--filters window]
 */
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { HARNESS, Helper, Standin, killOwned, launchFixture, sleep, type Rect } from "./lib.ts";

const { values } = parseArgs({
  options: {
    size: { type: "string", default: "1280x800" },
    seconds: { type: "string", default: "3" },
    conds: { type: "string", default: "A,B" },
    filters: { type: "string", default: "window" },
    tag: { type: "string", default: "" },
  },
});
const [W, H] = values.size!.split("x").map(Number) as [number, number];
const seconds = Number(values.seconds);
const out = join(HARNESS, "out", `capture-${values.size}${values.tag ? `-${values.tag}` : ""}`);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// Bottom-right of an 1800x1169 pt screen, above the Dock's edge.
const screen = { width: 1800, height: 1169 };
const frame: Rect = { x: screen.width - W - 8, y: screen.height - H - 8, width: W, height: H };
const covers: Record<string, Rect> = {
  // A: the right half of the window covered. B: all of it, with a margin.
  A: { x: frame.x + W / 2, y: frame.y - 8, width: W / 2 + 8, height: H + 16 },
  B: { x: frame.x - 8, y: frame.y - 8, width: W + 16, height: H + 16 },
};

/** The clock strip's 32 bits, from one frame: the low 32 bits of the epoch ms it was drawn at. */
async function readClock(file: string, strip?: { y: number; x0: number; x1: number }) {
  const img = await loadImage(readFileSync(file));
  const c = createCanvas(img.width, img.height);
  const g = c.getContext("2d");
  g.drawImage(img, 0, 0);
  const px = (x: number, y: number) => g.getImageData(Math.round(x), Math.round(y), 1, 1).data;
  const red = (x: number, y: number) => {
    const [r, gg, b] = px(x, y);
    return r! > 180 && gg! < 90 && b! < 90;
  };
  if (!strip) {
    // Find the strip by its red end markers: scan rows from the bottom for a red run on the left.
    for (let y = img.height - 4; y > img.height / 3 && !strip; y -= 2) {
      for (let x = 0; x < img.width / 4; x += 1) {
        if (!red(x, y)) continue;
        let x1 = img.width - 1;
        while (x1 > x && !red(x1, y)) x1--;
        if (x1 - x > img.width / 3) {
          // That was the strip's bottom edge, where only the markers are drawn: read its middle.
          let top = y;
          while (top > 0 && red(x + 2, top - 1)) top--;
          strip = { y: Math.round((top + y) / 2), x0: x, x1 };
        }
        break;
      }
    }
    if (!strip) return null;
  }
  const n = 32;
  const width = strip.x1 - strip.x0;
  const bw = width / (n + 2);
  let v = 0;
  for (let i = 0; i < n; i++) {
    const [r] = px(strip.x0 + bw * (i + 1) + (bw - 2) / 2, strip.y);
    v = v * 2 + (r! < 128 ? 1 : 0);
  }
  return { low32: v, strip };
}

/** Full epoch ms from the low 32 bits, using a nearby time for the rest. */
const unwrap = (low32: number, near: number) => {
  const span = 2 ** 32;
  let t = Math.floor(near / span) * span + low32;
  if (t - near > span / 2) t -= span;
  if (near - t > span / 2) t += span;
  return t;
};

const q = (v: number[], p: number) => {
  const s = [...v].sort((a, b) => a - b);
  return s.length ? Math.round(s[Math.round((s.length - 1) * p)]! * 10) / 10 : NaN;
};

const results: Record<string, unknown>[] = [];
const standin = await Standin.start();
let fixture: Awaited<ReturnType<typeof launchFixture>> | undefined;
try {
  await standin.cover(covers.B!);
  await sleep(200);
  fixture = await launchFixture({
    frame,
    below: standin.window,
    animate: true,
    log: join(out, "fixture.log"),
  });
  await sleep(1200);
  const helper = Helper.start();
  for (const cond of values.conds!.split(",")) {
    await standin.cover(covers[cond]!);
    await sleep(700);
    for (const filter of values.filters!.split(",")) {
      const dir = join(out, `${cond}-${filter}`);
      const start = await helper.request("captureStart", {
        windowId: fixture.window,
        dir,
        format: "jpeg",
        quality: 92,
        cursor: false,
        filter,
        fps: 120,
      });
      await sleep(seconds * 1000);
      const stop = await helper.request("captureStop");
      // The clock in every frame, against the frame's own stamp and its arrival.
      let strip: { y: number; x0: number; x1: number } | undefined;
      const drawToPts: number[] = [];
      const drawToArrival: number[] = [];
      const unique = new Set<number>();
      for (const f of stop.frames as { t: number; file: string; arrived: number }[]) {
        const c = await readClock(join(dir, f.file), strip);
        if (!c) continue;
        strip = c.strip;
        const drawn = unwrap(c.low32, f.t);
        unique.add(drawn);
        drawToPts.push(f.t - drawn);
        drawToArrival.push(f.arrived - drawn);
      }
      const row = {
        size: `${W}x${H}`,
        condition: cond,
        filter,
        frameSize: stop.frameSize,
        frames: stop.frames.length,
        dropped: stop.dropped,
        stats: stop.stats,
        clockRead: drawToPts.length,
        distinctDraws: unique.size,
        drawToPtsMs: { p50: q(drawToPts, 0.5), p95: q(drawToPts, 0.95), max: q(drawToPts, 1) },
        drawToArrivalMs: {
          p50: q(drawToArrival, 0.5),
          p95: q(drawToArrival, 0.95),
          max: q(drawToArrival, 1),
        },
        startMs: start.startMs,
      };
      results.push(row);
      console.log(JSON.stringify(row));
    }
  }
  await helper.quit();
} finally {
  writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2));
  fixture?.proc.kill("SIGTERM");
  standin.quit();
  await sleep(300);
  killOwned();
}
