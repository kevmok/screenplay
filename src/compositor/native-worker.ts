/**
 * A native render worker: draws batches of frames on a Skia canvas and hands them back as
 * BT.709 YUV 4:2:0, ready for the encoder. The main thread puts batches back in order and feeds
 * one encoder, which uses every core far better than one encoder per worker.
 */
import { parentPort, workerData } from "node:worker_threads";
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
}

export interface NativeBatch {
  batch: number;
  instructions: FrameInstruction[];
}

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

function start(init: NativeWorkerInit) {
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

  parentPort!.on("message", (msg: NativeBatch) => {
    try {
      const frames: ArrayBuffer[] = [];
      for (const ins of msg.instructions) {
        env.img = load(ins.file);
        drawComposite(env, ins);
        const yuv = new Uint8Array((W * H * 3) / 2);
        rgbaToI420(canvas.data(), W, H, yuv);
        frames.push(yuv.buffer);
      }
      parentPort!.postMessage({ batch: msg.batch, frames }, frames);
    } catch (e) {
      parentPort!.postMessage({ error: e instanceof Error ? e.message : String(e) });
    }
  });
  parentPort!.postMessage({ ready: true });
}

if (parentPort && workerData) {
  try {
    start(workerData as NativeWorkerInit);
  } catch (e) {
    parentPort.postMessage({ error: e instanceof Error ? e.message : String(e) });
  }
}
