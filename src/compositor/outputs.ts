/**
 * The files a render writes: which format a file is, what its settings are once a preset is laid
 * on, and how each format is encoded from the frames the compositor draws.
 */
import { statSync } from "node:fs";
import { extname, join } from "node:path";
import { Effect, Stream } from "effect";
import type { ScenarioConfig, ByteSize } from "../types.js";
import type { FfmpegError } from "../errors.js";
import { Ffmpeg } from "../ffmpeg.js";

export type OutputFormat = ScenarioConfig["output"]["format"];

/** The tags every video carries: the frames are BT.709 video range. */
export const COLOR = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];

/** The format an output file's extension names, if it names one. */
export const formatOfFile = (file: string): OutputFormat | undefined => {
  const ext = extname(file).slice(1).toLowerCase();
  return ext === "mp4" || ext === "webm" || ext === "gif" ? ext : undefined;
};

const UNITS: Record<string, number> = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9 };

/** A `ByteSize` in bytes. The schema has already checked its form. */
export const parseBytes = (size: ByteSize): number => {
  if (typeof size === "number") return Math.floor(size);
  const m = /^\s*(\d+(?:\.\d+)?)\s*([a-z]+)\s*$/i.exec(size)!;
  return Math.floor(Number(m[1]) * UNITS[m[2].toLowerCase()]);
};

/** A GIF's size limit when its config sets none: GitHub shows no image over 10 MB. */
export const GIF_LIMIT = 10_000_000;

/** The most an output may weigh, in bytes, or undefined for no limit. */
export const sizeLimit = (cfg: ScenarioConfig): number | undefined => {
  const { maxBytes, format } = cfg.output;
  if (maxBytes === false) return undefined;
  if (maxBytes === undefined) return format === "gif" ? GIF_LIMIT : undefined;
  return parseBytes(maxBytes);
};

/** Bytes as people read them: "9.4 MB", "820 KB". */
export const formatBytes = (bytes: number): string =>
  bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`;

/**
 * The settings that change what the frames look like. Outputs that agree on them are drawn once
 * and handed to each encoder; the rest (format, quality, GIF palette, size limit) only change
 * how the same frames are encoded.
 */
export const drawingKey = (cfg: ScenarioConfig): string => {
  const { format: _f, crf: _c, lossless: _l, gif: _g, maxBytes: _m, workers: _w, ...output } = cfg.output;
  const { outputs: _o, name: _n, ...rest } = cfg;
  return JSON.stringify({ ...rest, output });
};

/** Audio under a capped video, which its budget has to leave room for. */
const AUDIO_BPS = 192_000;

/**
 * ffmpeg's encoder flags for an mp4 or webm. The frames are already BT.709 YUV, so it only
 * encodes. A size limit caps the bitrate: the CRF still decides quality, and the cap only cuts in
 * where the CRF would spend more. The encoder's buffer can run a second ahead of the cap, so the
 * budget is spread over the length plus that second, and a short take still fits.
 */
export const videoEncoder = (cfg: ScenarioConfig, seconds: number, withAudio: boolean): string[] => {
  const webm = cfg.output.format === "webm";
  const quality = cfg.output.lossless ? (webm ? ["-lossless", "1"] : ["-qp", "0"]) : ["-crf", String(cfg.output.crf)];
  const limit = sizeLimit(cfg);
  const cap = limit === undefined ? undefined : capBps(limit, seconds, withAudio);
  if (webm) return ["-c:v", "libvpx-vp9", "-b:v", cap ? String(cap) : "0", ...quality, "-row-mt", "1", "-deadline", "good", "-cpu-used", "2"];
  return ["-c:v", "libx264", "-preset", "medium", ...quality, ...(cap ? ["-maxrate", String(cap), "-bufsize", String(cap)] : []), "-pix_fmt", "yuv420p"];
};

/** The video bitrate that keeps a file of `seconds` under `bytes`, with 4% kept for the container. */
export const capBps = (bytes: number, seconds: number, withAudio: boolean) => {
  const bits = bytes * 8 * 0.96 - (withAudio ? AUDIO_BPS * seconds : 0);
  return Math.max(50_000, Math.floor(bits / (seconds + 1)));
};

/** The GIF's size: its longer side `size`, never larger than the video, and both sides even. */
export const gifSize = (width: number, height: number, size: number) => {
  const scale = Math.min(1, size / Math.max(width, height));
  // Rounded down, so the longer side never ends up past `size`.
  const even = (n: number) => Math.max(2, Math.floor((n * scale) / 2) * 2);
  return { width: even(width), height: even(height) };
};

/**
 * A GIF's config as its frames are drawn: at the GIF's own size and frame rate, not drawn at
 * 1920x1080 and 60 fps and thrown away by the encoder, which is a quarter of the pixels and a
 * third of the frames at the defaults. The frame's padding, corners and shadow are in output
 * pixels, so they shrink with it and the GIF looks like the video made smaller. Cursor, captions,
 * keys and cards already go with the output's height.
 */
export const gifDrawing = (cfg: ScenarioConfig): ScenarioConfig => {
  const { width: W, height: H, gif } = cfg.output;
  const size = gifSize(W, H, gif.size);
  const k = size.height / H;
  const { frame } = cfg;
  return {
    ...cfg,
    output: { ...cfg.output, ...size, fps: gif.fps },
    frame: {
      ...frame,
      padding: frame.padding * k,
      borderRadius: frame.borderRadius * k,
      shadow: frame.shadow && { ...frame.shadow, blur: frame.shadow.blur * k, offsetY: frame.shadow.offsetY * k },
    },
  };
};

/** How small a GIF may get while it is fitted under its size limit. Below these it stops being worth watching. */
const GIF_MIN_SIDE = 320;
/** The longest frame, in hundredths of a second: 8.3 fps. */
const GIF_MAX_DELAY = 12;
const GIF_ATTEMPTS = 6;

export interface EncodedGif {
  width: number;
  height: number;
  fps: number;
  bytes: number;
  /** Set when the GIF is still over its size limit at the smallest settings tried. */
  warning?: string;
}

/**
 * Encode the frames, drawn as RGBA at the GIF's size (`gifDrawing`), as a GIF with one palette
 * for the whole take, which keeps a flat UI colour the same colour from frame to frame. Picking
 * that palette needs every frame before the first is written, so the frames go to a lossless RGB
 * file first and are read twice from there instead of held in memory. Ordered dithering stays put from frame to frame, where
 * error diffusion makes a still gradient crawl and every frame cost more.
 *
 * Over its size limit, the GIF is made again from that file, not drawn again: each try takes
 * about half the cut from the frame rate and half from the size, since a GIF's bytes go roughly
 * with both. Frame lengths stay whole hundredths of a second, which is all a GIF can store.
 */
export const encodeGif = Effect.fnUntraced(function* <E, R>(
  raw: ReadonlyArray<string>,
  frames: Stream.Stream<Uint8Array, E, R>,
  file: string,
  cfg: ScenarioConfig,
  segDir: string,
  log: (m: string) => void,
): Effect.fn.Return<EncodedGif, FfmpegError | E, Ffmpeg | R> {
  const ffmpeg = yield* Ffmpeg;
  const { gif, width: W, height: H } = cfg.output;
  const limit = sizeLimit(cfg);
  const first = { width: W, height: H };
  const source = join(segDir, "gif-source.mkv");
  const palette = join(segDir, "gif-palette.png");
  yield* ffmpeg.run([...raw, "-c:v", "libx264rgb", "-preset", "ultrafast", "-qp", "0", "-pix_fmt", "bgr0", source], frames);
  yield* ffmpeg.run(["-i", source, "-vf", `palettegen=max_colors=${gif.colors}`, "-frames:v", "1", "-update", "1", palette]);

  let size = first;
  let fps = gif.fps;
  for (let attempt = 1; ; attempt++) {
    const shrink = size === first ? "" : `scale=${size.width}:${size.height}:flags=lanczos,`;
    const slow = fps === gif.fps ? "" : `fps=${fps},`;
    yield* ffmpeg.run([
      "-i", source, "-i", palette,
      // diff_mode: each frame redraws only the box that changed, so a still screen costs almost nothing.
      "-lavfi", `[0:v]${slow}${shrink}format=bgra[v];[v][1:v]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`,
      "-loop", gif.loop ? "0" : "-1", file,
    ]);
    const bytes = statSync(file).size;
    const result = { ...size, fps: Math.round(fps * 100) / 100, bytes };
    if (limit === undefined || bytes <= limit) return result;
    const delay = Math.round(100 / fps);
    const side = Math.max(size.width, size.height);
    if (attempt === GIF_ATTEMPTS || (delay >= GIF_MAX_DELAY && side <= GIF_MIN_SIDE)) {
      return {
        ...result,
        warning: `${file} is ${formatBytes(bytes)}, over its ${formatBytes(limit)} limit, at ${size.width}x${size.height} and ${result.fps} fps, the smallest tried. Trim the take, or render an MP4.`,
      };
    }
    // Aim 8% under, so the next try lands under the limit rather than just over it.
    const cut = (limit / bytes) * 0.92;
    const nextDelay = Math.min(GIF_MAX_DELAY, Math.max(delay + 1, Math.ceil(delay / Math.sqrt(cut))));
    size = gifSize(W, H, Math.max(GIF_MIN_SIDE, Math.floor(side * Math.sqrt(Math.sqrt(cut)))));
    fps = 100 / nextDelay;
    log(`${file} is ${formatBytes(bytes)}, over its ${formatBytes(limit)} limit: trying ${size.width}x${size.height} at ${fps.toFixed(1)} fps`);
  }
});

