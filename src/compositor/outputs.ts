/**
 * The files a render writes: which format a file is, what its settings are once a preset is laid
 * on, and how each format is encoded from the frames the compositor draws.
 */
import { statSync } from "node:fs";
import { extname, join } from "node:path";
import { Effect, Stream } from "effect";
import { resolveTilt } from "../config.js";
import type { ScenarioConfig, ByteSize } from "../types.js";
import type { FfmpegError, RenderError } from "../errors.js";
import { Ffmpeg } from "../ffmpeg.js";
import { findGifski, gifskiArgs, runGifski, Y4M_FILTER, Y4M_OUTPUT } from "./gifski.js";
import { checkWebpEncoder, webpEncoder } from "./webp.js";

export type OutputFormat = ScenarioConfig["output"]["format"];
export type ExportFormat = "tour" | "mdx" | "md" | "player";
export type MediaFormat = Exclude<OutputFormat, ExportFormat>;

/** The tags every video carries: the frames are BT.709 video range. */
export const COLOR = [
  "-colorspace",
  "bt709",
  "-color_primaries",
  "bt709",
  "-color_trc",
  "bt709",
  "-color_range",
  "tv",
];

/** The format an output file's extension names, if it names one. */
export const formatOfFile = (file: string): OutputFormat | undefined => {
  const ext = extname(file).slice(1).toLowerCase();
  if (ext === "mp4" || ext === "mov" || ext === "webm" || ext === "gif" || ext === "webp")
    return ext;
  if (ext === "html" || ext === "htm") return "tour";
  if (ext === "mdx" || ext === "md") return ext;
  return undefined;
};

/** Non-video interactive/document export formats that bypass ffmpeg and screenplay-gpu. */
export const isExportFormat = (format: OutputFormat): format is ExportFormat =>
  format === "tour" || format === "mdx" || format === "md" || format === "player";

const UNITS: Record<string, number> = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9 };

/** A `ByteSize` in bytes. The schema has already checked its form. */
export const parseBytes = (size: ByteSize): number => {
  if (typeof size === "number") return Math.floor(size);
  const m = /^\s*(\d+(?:\.\d+)?)\s*([a-z]+)\s*$/i.exec(size)!;
  return Math.floor(Number(m[1]) * UNITS[m[2].toLowerCase()]);
};

/** A GIF's or WebP's size limit when its config sets none: GitHub shows no image over 10 MB. */
export const GIF_LIMIT = 10_000_000;

/** The most an output may weigh, in bytes, or undefined for no limit. */
export const sizeLimit = (cfg: ScenarioConfig): number | undefined => {
  const { maxBytes, format } = cfg.output;
  if (maxBytes === false) return undefined;
  if (maxBytes === undefined) return isImage(format) ? GIF_LIMIT : undefined;
  return parseBytes(maxBytes);
};

/** A format drawn as RGBA at its own size and frame rate: a GIF or an animated WebP. */
export const isImage = (format: OutputFormat): format is "gif" | "webp" =>
  format === "gif" || format === "webp";

/** Bytes as people read them: "9.4 MB", "820 KB". */
export const formatBytes = (bytes: number): string =>
  bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`;

/**
 * The settings that change what the frames look like. Outputs that agree on them are drawn once
 * and handed to each encoder; the rest (format, encoder, quality, GIF palette, WebP settings, size limit,
 * subtitles) only change how the same frames are encoded, or are not frames at all.
 */
export const drawingKey = (cfg: ScenarioConfig): string => {
  const {
    format: _f,
    crf: _c,
    encoder: _e,
    codec: _codec,
    lossless: _l,
    gif: _g,
    webp: _p,
    maxBytes: _m,
    workers: _w,
    subtitles: _s,
    ...output
  } = cfg.output;
  const { outputs: _o, name: _n, ...rest } = cfg;
  return JSON.stringify({ ...rest, output });
};

/** Audio under a capped video, which its budget has to leave room for. */
const AUDIO_BPS = 192_000;

const mp4Codec = (cfg: ScenarioConfig) =>
  cfg.output.codec === "hevc" ? ["-c:v", "libx265", "-tag:v", "hvc1"] : ["-c:v", "libx264"];

/**
 * ffmpeg's encoder flags for an mp4, mov or webm. The frames are already BT.709 YUV, so it only
 * encodes. A `.mov` with `codec: "prores"` writes ProRes 422 HQ (`prores_ks -profile:v 3`).
 * A size limit caps the bitrate: the CRF still decides quality, and the cap only cuts in
 * where the CRF would spend more. The encoder's buffer can run a second ahead of the cap, so the
 * budget is spread over the length plus that second, and a short take still fits.
 */
export const videoEncoder = (
  cfg: ScenarioConfig,
  seconds: number,
  withAudio: boolean,
): string[] => {
  if (cfg.output.format === "mov" && cfg.output.codec === "prores") {
    return ["-c:v", "prores_ks", "-profile:v", "3", "-vendor", "apl0", "-pix_fmt", "yuv422p10le"];
  }
  const webm = cfg.output.format === "webm";
  const quality = cfg.output.lossless
    ? webm
      ? ["-lossless", "1"]
      : cfg.output.codec === "hevc"
        ? ["-x265-params", "lossless=1"]
        : ["-qp", "0"]
    : ["-crf", String(cfg.output.crf)];
  const limit = sizeLimit(cfg);
  const cap = limit === undefined ? undefined : capBps(limit, seconds, withAudio);
  if (webm)
    return [
      "-c:v",
      "libvpx-vp9",
      "-b:v",
      cap ? String(cap) : "0",
      ...quality,
      "-row-mt",
      "1",
      "-deadline",
      "good",
      "-cpu-used",
      "2",
    ];
  return [
    ...mp4Codec(cfg),
    "-preset",
    "medium",
    ...quality,
    ...(cap ? ["-maxrate", String(cap), "-bufsize", String(cap)] : []),
    "-pix_fmt",
    "yuv420p",
  ];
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
 * A GIF's or WebP's config as its frames are drawn: at its own size and frame rate, not drawn at
 * 1920x1080 and 60 fps and thrown away by the encoder, which is a quarter of the pixels and a
 * third of the frames at the defaults. The frame's padding, corners and shadow are in output
 * pixels, so they shrink with it and the image looks like the video made smaller. Cursor,
 * captions, keys and cards already go with the output's height.
 */
export const imageDrawing = (
  cfg: ScenarioConfig,
  { size: side, fps }: { size: number; fps: number },
): ScenarioConfig => {
  const { width: W, height: H } = cfg.output;
  const size = gifSize(W, H, side);
  const k = size.height / H;
  const { frame } = cfg;
  const tilt = resolveTilt(frame.tilt);
  return {
    ...cfg,
    output: { ...cfg.output, ...size, fps },
    frame: {
      ...frame,
      padding: frame.padding * k,
      borderRadius: frame.borderRadius * k,
      ...(tilt && { tilt: { ...tilt, perspective: Math.max(200, tilt.perspective * k) } }),
      shadow: frame.shadow && {
        ...frame.shadow,
        blur: frame.shadow.blur * k,
        offsetY: frame.shadow.offsetY * k,
      },
    },
  };
};

export const gifDrawing = (cfg: ScenarioConfig): ScenarioConfig =>
  imageDrawing(cfg, cfg.output.gif);

/** An output's config as its frames are drawn: a GIF's or WebP's at its own size and rate, a video's as it is. */
export const drawingOf = (cfg: ScenarioConfig): ScenarioConfig => {
  const { format } = cfg.output;
  return format === "gif"
    ? imageDrawing(cfg, cfg.output.gif)
    : format === "webp"
      ? imageDrawing(cfg, cfg.output.webp)
      : cfg;
};

/**
 * Fails before a frame is drawn when an output's encoder is missing: gifski for a gifski GIF, or
 * libwebp in ffmpeg for a WebP.
 */
export const checkEncoder = (
  cfg: ScenarioConfig,
): Effect.Effect<void, RenderError | FfmpegError> => {
  const { format, gif } = cfg.output;
  if (format === "gif" && gif.encoder === "gifski") return Effect.asVoid(findGifski);
  if (format === "webp") return checkWebpEncoder;
  return Effect.void;
};

/** A draft's frame rate at most: smooth enough to judge a camera move, half the frames of 60. */
export const DRAFT_FPS = 30;

/**
 * A draft's config: half the video's size and at most 30 fps, drawn smaller the way a GIF is
 * (`imageDrawing`), so the padding, corners and shadow shrink with it. No motion blur, which draws
 * a fast camera move up to 16 times over, and no size limit or lossless encoding, which are for
 * files to keep. Always an MP4.
 */
export const draftDrawing = (cfg: ScenarioConfig): ScenarioConfig => {
  const { width: W, height: H, fps, motionBlur } = cfg.output;
  const half = imageDrawing(cfg, { size: Math.max(W, H) / 2, fps: Math.min(DRAFT_FPS, fps) });
  return {
    ...half,
    output: {
      ...half.output,
      format: "mp4",
      motionBlur: { ...motionBlur, enabled: false },
      maxBytes: false,
      lossless: false,
    },
  };
};

/** Use the fastest software preset for a draft. */
export const draftEncoder = (cfg: ScenarioConfig): string[] => [
  ...mp4Codec(cfg),
  "-preset",
  "ultrafast",
  "-crf",
  String(cfg.output.crf),
  "-pix_fmt",
  "yuv420p",
];

/** How small a GIF or WebP may get while it is fitted under its size limit. Below these it stops being worth watching. */
const GIF_MIN_SIDE = 320;
/** The longest frame, in hundredths of a second: 8.3 fps. */
const GIF_MAX_DELAY = 12;
const GIF_ATTEMPTS = 6;

export interface EncodedGif {
  width: number;
  height: number;
  fps: number;
  bytes: number;
  /** Set when the file is still over its size limit at the smallest settings tried. */
  warning?: string;
}

/** One try at the file: at this size and frame rate, with `filters` the ffmpeg filters that make them, each ending in a comma, or "". */
interface Attempt {
  width: number;
  height: number;
  fps: number;
  filters: string;
}

/** Next size and frame rate for a GIF or WebP over `limit`, or undefined once at the smallest settings tried. */
export function nextImageAttempt(
  baseWidth: number,
  baseHeight: number,
  size: { width: number; height: number },
  fps: number,
  limit: number,
  bytes: number,
  attempt: number,
): { width: number; height: number; fps: number } | undefined {
  const delay = Math.round(100 / fps);
  const side = Math.max(size.width, size.height);
  if (attempt === GIF_ATTEMPTS || (delay >= GIF_MAX_DELAY && side <= GIF_MIN_SIDE))
    return undefined;
  // Aim 8% under, so the next try lands under the limit rather than just over it.
  const cut = (limit / bytes) * 0.92;
  const nextDelay = Math.min(GIF_MAX_DELAY, Math.max(delay + 1, Math.ceil(delay / Math.sqrt(cut))));
  const nextSize = gifSize(
    baseWidth,
    baseHeight,
    Math.max(GIF_MIN_SIDE, Math.floor(side * Math.sqrt(Math.sqrt(cut)))),
  );
  return { ...nextSize, fps: 100 / nextDelay };
}

/**
 * Writes the frames, drawn as RGBA at the image's size, to a lossless RGB file, then makes the
 * file from it with `encode` and keeps it under its size limit. Over the limit, it is made again
 * from that file, not drawn again: each try takes about half the cut from the frame rate and
 * half from the size, since a GIF's or WebP's bytes go roughly with both. Frame lengths stay
 * whole hundredths of a second, which is all a GIF can store.
 */
const encodeFitted = Effect.fnUntraced(function* <E, R, E2, R2>(
  raw: ReadonlyArray<string>,
  frames: Stream.Stream<Uint8Array, E, R>,
  file: string,
  cfg: ScenarioConfig,
  fps0: number,
  source: string,
  encode: (at: Attempt) => Effect.Effect<void, E2, R2>,
  log: (m: string) => void,
): Effect.fn.Return<EncodedGif, FfmpegError | E | E2, Ffmpeg | R | R2> {
  const ffmpeg = yield* Ffmpeg;
  const { width: W, height: H } = cfg.output;
  const limit = sizeLimit(cfg);
  yield* ffmpeg.run(
    [...raw, "-c:v", "libx264rgb", "-preset", "ultrafast", "-qp", "0", "-pix_fmt", "bgr0", source],
    frames,
  );

  let size = { width: W, height: H };
  let fps = fps0;
  for (let attempt = 1; ; attempt++) {
    const shrink = size.width === W ? "" : `scale=${size.width}:${size.height}:flags=lanczos,`;
    const slow = fps === fps0 ? "" : `fps=${fps},`;
    yield* encode({ ...size, fps, filters: `${slow}${shrink}` });
    const bytes = statSync(file).size;
    const result = { ...size, fps: Math.round(fps * 100) / 100, bytes };
    if (limit === undefined || bytes <= limit) return result;
    const next = nextImageAttempt(W, H, size, fps, limit, bytes, attempt);
    if (!next) {
      return {
        ...result,
        warning: `${file} is ${formatBytes(bytes)}, over its ${formatBytes(limit)} limit, at ${size.width}x${size.height} and ${result.fps} fps, the smallest tried. Trim the take, or render an MP4.`,
      };
    }
    size = { width: next.width, height: next.height };
    fps = next.fps;
    log(
      `${file} is ${formatBytes(bytes)}, over its ${formatBytes(limit)} limit: trying ${size.width}x${size.height} at ${fps.toFixed(1)} fps`,
    );
  }
});

/**
 * A GIF from the frames, drawn as RGBA at the GIF's size (`gifDrawing`).
 *
 * With ffmpeg, one palette for the whole take, which keeps a flat UI colour the same colour from
 * frame to frame. Picking that palette needs every frame before the first is written, which the
 * lossless file the size limit needs anyway gives it. Ordered dithering stays put from frame to
 * frame, where error diffusion makes a still gradient crawl and every frame cost more.
 *
 * With gifski, a palette per frame and dithering that holds still between frames: the frames go
 * to it from that file as a YUV4MPEG2 stream on a pipe, in full-range 4:4:4, so no colour is lost.
 */
export const encodeGif = Effect.fnUntraced(function* <E, R>(
  raw: ReadonlyArray<string>,
  frames: Stream.Stream<Uint8Array, E, R>,
  file: string,
  cfg: ScenarioConfig,
  segDir: string,
  log: (m: string) => void,
): Effect.fn.Return<EncodedGif, FfmpegError | RenderError | E, Ffmpeg | R> {
  const ffmpeg = yield* Ffmpeg;
  const { gif } = cfg.output;
  const source = join(segDir, "gif-source.mkv");
  if (gif.encoder === "gifski") {
    return yield* encodeFitted(
      raw,
      frames,
      file,
      cfg,
      gif.fps,
      source,
      (at) =>
        runGifski(
          ["-i", source, "-vf", `${at.filters}${Y4M_FILTER}`, ...Y4M_OUTPUT],
          gifskiArgs(file, at.width, at.fps, gif.loop, GIFSKI_QUALITY),
        ),
      log,
    );
  }
  const palette = join(segDir, "gif-palette.png");
  let paletted = false;
  return yield* encodeFitted(
    raw,
    frames,
    file,
    cfg,
    gif.fps,
    source,
    (at) =>
      Effect.gen(function* () {
        if (!paletted)
          yield* ffmpeg.run([
            "-i",
            source,
            "-vf",
            `palettegen=max_colors=${gif.colors}`,
            "-frames:v",
            "1",
            "-update",
            "1",
            palette,
          ]);
        paletted = true;
        yield* ffmpeg.run([
          "-i",
          source,
          "-i",
          palette,
          // diff_mode: each frame redraws only the box that changed, so a still screen costs almost nothing.
          "-lavfi",
          `[0:v]${at.filters}format=bgra[v];[v][1:v]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`,
          "-loop",
          gif.loop ? "0" : "-1",
          file,
        ]);
      }),
    log,
  );
});

/**
 * gifski's quality, 1 to 100. Below 100 it compresses with loss, which speckles a flat white
 * panel: on the hero take 90 made 3.9 MB at SSIM 0.979 and 98 4.2 MB at 0.986, where 100 made
 * 5.9 MB at 0.996, against 5.2 MB at 0.986 for ffmpeg's GIF.
 */
const GIFSKI_QUALITY = 100;

/** An animated WebP from the frames, drawn as RGBA at its size (`imageDrawing`), kept under its size limit like a GIF. */
export const encodeWebp = Effect.fnUntraced(function* <E, R>(
  raw: ReadonlyArray<string>,
  frames: Stream.Stream<Uint8Array, E, R>,
  file: string,
  cfg: ScenarioConfig,
  segDir: string,
  log: (m: string) => void,
): Effect.fn.Return<EncodedGif, FfmpegError | E, Ffmpeg | R> {
  const ffmpeg = yield* Ffmpeg;
  const source = join(segDir, "webp-source.mkv");
  const encode = (at: Attempt) =>
    ffmpeg.run([
      "-i",
      source,
      ...(at.filters ? ["-vf", at.filters.slice(0, -1)] : []),
      ...webpEncoder(cfg),
      file,
    ]);
  return yield* encodeFitted(raw, frames, file, cfg, cfg.output.webp.fps, source, encode, log);
});
