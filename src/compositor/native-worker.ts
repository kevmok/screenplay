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
import { drawComposite, type CompositorSetup, type DrawEnv, type FrameInstruction } from "./draw.js";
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

/** A batch drawn, its frames in order, or why it could not be. */
export type NativeReply = { batch: number; frames: ArrayBuffer[] } | { error: string };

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
function start(init: NativeWorkerInit): (instructions: FrameInstruction[]) => ArrayBuffer[] {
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

  // Output frames outnumber source frames (60 fps out, repaints only in), so decoded frames are reused.
  const images = new Map<string, Image>();
  const load = (file: string) => {
    let im = images.get(file);
    if (!im) {
      im = new Image();
      im.src = readFileSync(join(init.framesDir, file));
      images.set(file, im);
      if (images.size > 3) images.delete(images.keys().next().value!);
    }
    return im;
  };

  return (instructions) => {
    const frames: ArrayBuffer[] = [];
    for (const ins of instructions) {
      env.img = load(ins.file);
      drawComposite(env, ins);
      if (init.pixels === "rgba") {
        // A copy: the canvas's pixels are drawn over by the next frame.
        frames.push(new Uint8Array(canvas.data()).buffer);
        continue;
      }
      const yuv = new Uint8Array((W * H * 3) / 2);
      rgbaToI420(canvas.data(), W, H, yuv);
      frames.push(yuv.buffer);
    }
    return frames;
  };
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

if (parentPort && workerData) {
  // A setup that fails (a background it cannot draw) answers every batch with why, so the render
  // stops with that message rather than with a worker that died.
  let draw: ((instructions: FrameInstruction[]) => ArrayBuffer[]) | undefined;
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
    let frames: ArrayBuffer[];
    try {
      frames = draw(batch.instructions);
    } catch (e) {
      return reply({ error: message(e) });
    }
    // Transferred, not copied.
    reply({ batch: batch.batch, frames }, frames);
  });
  send([0]);
}
