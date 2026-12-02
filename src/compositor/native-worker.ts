/**
 * A native render worker: draws batches of frames on a Skia canvas and hands them back as
 * BT.709 YUV 4:2:0 for a video, or as RGBA for a GIF, ready for the encoder. The main thread puts batches back in order and feeds
 * one encoder, which uses every core far better than one encoder per worker.
 */
import { parentPort, workerData } from "node:worker_threads";
import type { PlatformMessage as ToMain } from "effect/workers/Worker";
import type { PlatformMessage as FromMain } from "effect/workers/WorkerRunner";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createCanvas, GlobalFonts, Image, Path2D } from "@napi-rs/canvas";
import { drawFrame, type CompositorSetup, type DrawEnv, type FrameInstruction } from "./draw.js";
import { paintBackground, paintImage } from "./background.js";
import { OVERLAY_FAMILY, overlayFontFiles } from "./fonts.js";

export type BackgroundSpec = { css: string } | { image: string; fit?: "cover" | "contain" };

export interface NativeWorkerInit {
  setup: CompositorSetup;
  framesDir: string;
  background: BackgroundSpec;
  /**
   * What each frame is handed back as. A GIF's palette is RGB, so its frames stay RGBA: no
   * colour is halved by 4:2:0 or shifted by a round trip through YUV. Default "yuv420p".
   */
  pixels?: "yuv420p" | "rgba";
}

export interface NativeBatch {
  batch: number;
  instructions: FrameInstruction[];
}

/**
 * Where a worker's time went, in ms, summed over the frames it drew: decoding source frames,
 * drawing and reading back the composite, and turning it into the encoder's pixels.
 */
export interface DrawStats {
  decodeMs: number;
  drawMs: number;
  pixelsMs: number;
  /** Source frames decoded. */
  decoded: number;
  /** Frames drawn. */
  drawn: number;
}

export const emptyStats = (): DrawStats => ({ decodeMs: 0, drawMs: 0, pixelsMs: 0, decoded: 0, drawn: 0 });

export const addStats = (into: DrawStats, s: DrawStats) => {
  into.decodeMs += s.decodeMs;
  into.drawMs += s.drawMs;
  into.pixelsMs += s.pixelsMs;
  into.decoded += s.decoded;
  into.drawn += s.drawn;
};

/** A batch drawn, its frames in order and what they cost, or why it could not be. */
export type NativeReply = { batch: number; frames: ArrayBuffer[]; stats: DrawStats } | { error: string };

/**
 * RGBA to planar YUV 4:2:0, BT.709 limited range: what H.264 players assume for HD video.
 * Chroma is the average of each 2x2 block. Fixed point, so it stays fast in plain JavaScript.
 */
export function rgbaToI420(src: Uint8Array, W: number, H: number, out: Uint8Array) {
  const ySize = W * H, cw = W >> 1, ch = H >> 1;
  const Y = out.subarray(0, ySize), U = out.subarray(ySize, ySize + cw * ch), V = out.subarray(ySize + cw * ch);
  for (let i = 0, p = 0; i < ySize; i++, p += 4) {
    Y[i] = (16 * 1024 + 187 * src[p] + 629 * src[p + 1] + 63 * src[p + 2] + 512) >> 10;
  }
  for (let y = 0; y < ch; y++) {
    let p0 = 2 * y * W * 4, p1 = p0 + W * 4, o = y * cw;
    for (let x = 0; x < cw; x++, p0 += 8, p1 += 8, o++) {
      const r = src[p0] + src[p0 + 4] + src[p1] + src[p1 + 4];
      const g = src[p0 + 1] + src[p0 + 5] + src[p1 + 1] + src[p1 + 5];
      const b = src[p0 + 2] + src[p0 + 6] + src[p1 + 2] + src[p1 + 6];
      U[o] = (128 * 4096 - 103 * r - 346 * g + 449 * b + 2048) >> 12;
      V[o] = (128 * 4096 + 449 * r - 408 * g - 41 * b + 2048) >> 12;
    }
  }
}

/** Set up the canvas, fonts and background once, and return what draws one batch. */
function start(init: NativeWorkerInit): (instructions: FrameInstruction[]) => { frames: ArrayBuffer[]; stats: DrawStats } {
  for (const f of overlayFontFiles()) GlobalFonts.registerFromPath(f.path, OVERLAY_FAMILY, { weight: String(f.weight) });
  const { width: W, height: H } = init.setup;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext("2d");

  const bg = createCanvas(W, H);
  const bctx = bg.getContext("2d");
  if ("css" in init.background) {
    if (!paintBackground(bctx, init.background.css, W, H)) throw new Error(`Cannot draw background ${init.background.css}`);
  } else {
    const im = new Image();
    im.src = readFileSync(init.background.image);
    paintImage(bctx, im, init.background.fit, W, H);
  }

  const env: DrawEnv = {
    ctx, canvas, setup: init.setup, img: null, bg,
    makeCanvas: (w, h) => createCanvas(w, h),
    makePath: (d) => new Path2D(d),
    cache: {},
  };

  // Skia decodes an image the first time it is drawn. Drawing it once to one pixel, unsmoothed,
  // decodes it there and then for the same cost, so the decode can be timed apart from the drawing.
  const probe = createCanvas(1, 1).getContext("2d");
  probe.imageSmoothingEnabled = false;

  // Output frames outnumber source frames (60 fps out, repaints only in), so decoded frames are reused.
  const images = new Map<string, Image>();
  const load = (file: string, stats: DrawStats) => {
    let im = images.get(file);
    if (!im) {
      const t = performance.now();
      im = new Image();
      im.src = readFileSync(join(init.framesDir, file));
      probe.drawImage(im, 0, 0, 1, 1);
      stats.decodeMs += performance.now() - t;
      stats.decoded++;
      images.set(file, im);
      if (images.size > 3) images.delete(images.keys().next().value!);
    }
    return im;
  };

  return (instructions) => {
    const stats = emptyStats();
    const frames: ArrayBuffer[] = [];
    for (const ins of instructions) {
      const t = performance.now();
      const decoded = stats.decodeMs;
      drawFrame(env, ins, (file) => load(file, stats));
      // Skia draws when the pixels are read, so the read counts as drawing, and the decodes the
      // frame needed do not.
      const rgba = canvas.data();
      const drawn = performance.now();
      stats.drawMs += drawn - t - (stats.decodeMs - decoded);
      stats.drawn++;
      if (init.pixels === "rgba") {
        // A copy: the canvas's pixels are drawn over by the next frame.
        frames.push(new Uint8Array(rgba).buffer);
      } else {
        const yuv = new Uint8Array((W * H * 3) / 2);
        rgbaToI420(rgba, W, H, yuv);
        frames.push(yuv.buffer);
      }
      stats.pixelsMs += performance.now() - drawn;
    }
    return { frames, stats };
  };
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

if (parentPort && workerData) {
  // A setup that fails (a background it cannot draw) answers every batch with why, so the render
  // stops with that message rather than with a worker that died.
  let draw: ReturnType<typeof start> | undefined;
  let setupError = "";
  try {
    draw = start(workerData as NativeWorkerInit);
  } catch (e) {
    setupError = message(e);
  }
  // The render's effect/workers pool talks to this worker in its runner protocol, spoken here by
  // hand: loading Effect's runner in each of six workers held up the first frame by about 0.1s.
  // The protocol's types come from effect/workers, so a change to it fails to build.
  const port = parentPort;
  const send = (m: ToMain, transfer: ArrayBuffer[] = []) => port.postMessage(m, transfer);
  const reply = (m: NativeReply, transfer?: ArrayBuffer[]) => send([1, m], transfer);
  port.on("message", (m: FromMain<NativeBatch>) => {
    // Closing: the port goes, and with nothing else to do the worker exits.
    if (m[0] === 1) return port.close();
    const batch = m[1];
    if (!draw) return reply({ error: setupError });
    let drawn: ReturnType<typeof draw>;
    try {
      drawn = draw(batch.instructions);
    } catch (e) {
      return reply({ error: message(e) });
    }
    // Transferred, not copied.
    reply({ batch: batch.batch, ...drawn }, drawn.frames);
  });
  send([0]);
}
