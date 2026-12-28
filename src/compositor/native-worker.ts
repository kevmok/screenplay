/**
 * A native render worker: draws batches of frames on a Skia canvas and hands them back as
 * BT.709 YUV 4:2:0 for a video, or as RGBA for a GIF, ready for the encoder. The main thread puts batches back in order and feeds
 * one encoder, which uses every core far better than one encoder per worker. A worker draws
 * every look of a render, each in turn: the first batch of a look carries the look.
 */
import { parentPort, workerData } from "node:worker_threads";
import type { PlatformMessage as ToMain } from "effect/workers/Worker";
import type { PlatformMessage as FromMain } from "effect/workers/WorkerRunner";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createCanvas, GlobalFonts, Image, Path2D } from "@napi-rs/canvas";
import { drawFrame, type CompositorSetup, type DrawEnv, type FrameInstruction } from "./draw.js";
import { paintBackground, paintImage } from "./background.js";
import type { FontFace } from "./fonts.js";

export type BackgroundSpec = { css: string } | { image: string; fit?: "cover" | "contain" };

/** What a worker is started with, for every look it draws. */
export interface NativeWorkerData {
  /** The overlay fonts' files: the bundled Inter's and every theme's of the render. */
  fonts: FontFace[];
}

/** One look of a render, as a worker draws it. */
export interface NativeLook {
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
  /** Its number, which the reply carries. */
  batch: number;
  instructions: FrameInstruction[];
  /** The look to draw this batch and the ones after it in. A worker's first batch of a look has it. */
  look?: NativeLook;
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

export const emptyStats = (): DrawStats => ({
  decodeMs: 0,
  drawMs: 0,
  pixelsMs: 0,
  decoded: 0,
  drawn: 0,
});

export const addStats = (into: DrawStats, s: DrawStats) => {
  into.decodeMs += s.decodeMs;
  into.drawMs += s.drawMs;
  into.pixelsMs += s.pixelsMs;
  into.decoded += s.decoded;
  into.drawn += s.drawn;
};

/** A batch drawn, its frames in order and what they cost, or why it could not be. */
export type NativeReply =
  | { batch: number; frames: ArrayBuffer[]; stats: DrawStats }
  | { batch: number; error: string };

/**
 * RGBA to planar YUV 4:2:0, BT.709 limited range: what H.264 players assume for HD video.
 * Chroma is the average of each 2x2 block. Fixed point, so it stays fast in plain JavaScript.
 *
 * One pass over the 2x2 blocks, each pixel read once as a 32-bit word: twice as fast as reading
 * bytes in a pass for luma and another for chroma (2.1 against 4.1 ms a 1080p frame), for the
 * same bytes out. Words are read little-endian, R in the low byte, as on every platform the
 * canvas ships for.
 */
export function rgbaToI420(src: Uint8Array, W: number, H: number, out: Uint8Array) {
  // A word view needs a 4-byte aligned start. The canvas's pixels have one; anything else is copied.
  const px =
    src.byteOffset % 4
      ? new Uint32Array(src.slice(0, W * H * 4).buffer)
      : new Uint32Array(src.buffer, src.byteOffset, W * H);
  const cw = W >> 1,
    ch = H >> 1,
    uAt = W * H,
    vAt = uAt + cw * ch;
  for (let y = 0; y < ch; y++) {
    let i0 = 2 * y * W,
      i1 = i0 + W,
      o = y * cw;
    for (let x = 0; x < cw; x++, i0 += 2, i1 += 2, o++) {
      const a = px[i0],
        b = px[i0 + 1],
        c = px[i1],
        d = px[i1 + 1];
      const ra = a & 255,
        ga = (a >>> 8) & 255,
        ba = (a >>> 16) & 255;
      const rb = b & 255,
        gb = (b >>> 8) & 255,
        bb = (b >>> 16) & 255;
      const rc = c & 255,
        gc = (c >>> 8) & 255,
        bc = (c >>> 16) & 255;
      const rd = d & 255,
        gd = (d >>> 8) & 255,
        bd = (d >>> 16) & 255;
      // Y = 16 + 0.183 R + 0.614 G + 0.062 B, in 1024ths and rounded.
      out[i0] = (16 * 1024 + 512 + 187 * ra + 629 * ga + 63 * ba) >> 10;
      out[i0 + 1] = (16 * 1024 + 512 + 187 * rb + 629 * gb + 63 * bb) >> 10;
      out[i1] = (16 * 1024 + 512 + 187 * rc + 629 * gc + 63 * bc) >> 10;
      out[i1 + 1] = (16 * 1024 + 512 + 187 * rd + 629 * gd + 63 * bd) >> 10;
      const r = ra + rb + rc + rd,
        g = ga + gb + gc + gd,
        bl = ba + bb + bc + bd;
      out[uAt + o] = (128 * 4096 + 2048 - 103 * r - 346 * g + 449 * bl) >> 12;
      out[vAt + o] = (128 * 4096 + 2048 + 449 * r - 408 * g - 41 * bl) >> 12;
    }
  }
}

/** Set up the canvas and background for a look, and return what draws one batch of it. */
function start(
  init: NativeLook,
): (instructions: FrameInstruction[]) => { frames: ArrayBuffer[]; stats: DrawStats } {
  const { width: W, height: H } = init.setup;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext("2d");

  const bg = createCanvas(W, H);
  const bctx = bg.getContext("2d");
  if ("css" in init.background) {
    if (!paintBackground(bctx, init.background.css, W, H))
      throw new Error(`Cannot draw background ${init.background.css}`);
  } else {
    const im = new Image();
    im.src = readFileSync(init.background.image);
    paintImage(bctx, im, init.background.fit, W, H);
  }

  let logo: Image | undefined;
  if (init.setup.logo) {
    logo = new Image();
    logo.src = readFileSync(init.setup.logo.path);
  }

  let cardLogos: Record<string, Image> | undefined;
  if (init.setup.cardLogos) {
    cardLogos = {};
    for (const [key, absPath] of Object.entries(init.setup.cardLogos)) {
      const im = new Image();
      im.src = readFileSync(absPath);
      cardLogos[key] = im;
    }
  }

  let overlayImages: Record<string, Image> | undefined;
  if (init.setup.overlaySprites?.length) {
    overlayImages = {};
    for (const sprite of init.setup.overlaySprites) {
      if (overlayImages[sprite.key]) continue;
      const im = new Image();
      im.src = readFileSync(sprite.path);
      overlayImages[sprite.key] = im;
    }
  }

  let cursorImages: Record<string, Image> | undefined;
  if (init.setup.cursorPack) {
    cursorImages = {};
    const pack = init.setup.cursorPack;
    for (const kind of ["arrow", "pointer", "ibeam", "grab"] as const) {
      const entry = pack[kind];
      if (!entry) continue;
      const im = new Image();
      im.src = readFileSync(entry.path);
      cursorImages[kind] = im;
    }
  }

  let pip: { file: string; image: Image } | undefined;
  const env: DrawEnv = {
    ctx,
    canvas,
    setup: init.setup,
    img: null,
    loadPip(file) {
      if (pip?.file === file) return pip.image;
      const image = new Image();
      image.src = readFileSync(file);
      pip = { file, image };
      return image;
    },
    bg,
    ...(logo ? { logo } : {}),
    ...(cardLogos ? { cardLogos } : {}),
    ...(overlayImages ? { overlayImages } : {}),
    ...(cursorImages ? { cursorImages } : {}),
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
  for (const f of (workerData as NativeWorkerData).fonts)
    GlobalFonts.registerFromPath(f.path, f.family, { weight: f.weight });
  // A look whose setup fails (a background it cannot draw) answers each of its batches with why, so
  // the render stops with that message rather than with a worker that died.
  let draw: ReturnType<typeof start> | undefined;
  let setupError = "";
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
    if (batch.look) {
      try {
        draw = start(batch.look);
      } catch (e) {
        draw = undefined;
        setupError = message(e);
      }
    }
    if (!draw) return reply({ batch: batch.batch, error: setupError });
    let drawn: ReturnType<typeof draw>;
    try {
      drawn = draw(batch.instructions);
    } catch (e) {
      return reply({ batch: batch.batch, error: message(e) });
    }
    // Transferred, not copied.
    reply({ batch: batch.batch, ...drawn }, drawn.frames);
  });
  send([0]);
}
