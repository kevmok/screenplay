import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import type { Canvas, Image, SKRSContext2D } from "@napi-rs/canvas";
import { Effect, ManagedRuntime, Schema, Stream } from "effect";
import { resolveConfig } from "../config.js";
import { contactSheet, sampleTile, type PixelTile } from "../contact-sheet.js";
import { messageOf, RenderError } from "../errors.js";
import { Ffmpeg } from "../ffmpeg.js";
import { readLayoutLog } from "../layout-log.js";
import { ByteSize } from "../schema/config.js";
import type { RecordingManifest, ScenarioConfig } from "../types.js";
import { paintBackground } from "./background.js";
import { nativeCanvas } from "./canvas.js";
import type { Box } from "./draw.js";
import { overlayFont, overlayFontFiles } from "./fonts.js";
import {
  checkEncoder,
  COLOR,
  encodeGif,
  encodeWebp,
  formatBytes,
  formatOfFile,
  isImage,
  sizeLimit,
  videoEncoder,
  type OutputFormat,
} from "./outputs.js";
import {
  frameIndexAt,
  outToSource,
  planSizeError,
  recordingSegments,
  type KeptRange,
} from "./plan.js";
import { planRedactions, redactLook } from "./redact.js";
import { redactStill } from "./redact-pixels.js";
import { readManifest, sanitizeLookForSave } from "./render.js";

type Mode = "split" | "wipe" | "stack";
type Sync = "start" | "stretch" | `step:${string}`;

export interface CompareOptions {
  /** Each directory contains manifest.json and frames/. */
  takeA: string;
  takeB: string;
  mode?: Mode;
  /** Keep real time, stretch the shorter take, or align the first matching step or mark. */
  sync?: Sync;
  labels?: readonly [string, string];
  timers?: boolean;
  /** A frame.background preset, CSS colour or gradient. */
  background?: string;
  width?: number;
  height?: number;
  fps?: number;
  format?: OutputFormat;
  maxBytes?: ByteSize | false;
  /** Defaults to compare.<format> in the current directory. */
  outFile?: string;
}

export interface CompareResult {
  outFile: string;
  contactSheet: string;
  mode: Mode;
  sync: Sync;
  durationMs: number;
  /** Number of frames drawn before fitting an animated image to its byte limit. */
  frames: number;
  format: OutputFormat;
  width: number;
  height: number;
  fps: number;
  bytes: number;
  warnings: string[];
}

const attempt = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) =>
      cause instanceof RenderError ? cause : new RenderError({ message: messageOf(cause), cause }),
  });

// A comparison measures time on camera. Exclude pauses, but keep loading and idle time at 1x.
function clock(manifest: RecordingManifest, dir: string, sync: Sync) {
  const ranges: KeptRange[] = [];
  let duration = 0;
  for (const [srcStart, srcEnd] of recordingSegments(manifest.events, manifest.duration)) {
    if (srcEnd < srcStart)
      throw new RenderError({ message: `Invalid recording interval in ${dir}.` });
    ranges.push({ srcStart, srcEnd, outStart: duration, rate: 1 });
    duration += srcEnd - srcStart;
  }
  if (
    !ranges.length ||
    !manifest.frames.length ||
    manifest.viewport.width <= 0 ||
    manifest.viewport.height <= 0 ||
    manifest.frameSize.width <= 0 ||
    manifest.frameSize.height <= 0
  )
    throw new RenderError({ message: `No usable recorded frames in ${dir}.`, recording: dir });

  let anchor = 0;
  if (sync.startsWith("step:")) {
    const name = sync.slice(5);
    anchor = Infinity;
    for (const event of manifest.events) {
      if (
        event.type !== "step" ||
        !(event.name === name || (event.name === "mark" && event.detail === name))
      )
        continue;
      const span = ranges.find((r) => event.t >= r.srcStart && event.t <= r.srcEnd);
      if (span) anchor = Math.min(anchor, span.outStart + (event.t - span.srcStart));
    }
    if (!Number.isFinite(anchor))
      throw new RenderError({
        message: `No recorded step or mark named "${name}" in ${dir}.`,
        recording: dir,
      });
  }
  return { ranges, duration, anchor };
}

const openTake = Effect.fnUntraced(function* (dir: string, sync: Sync) {
  const { manifest } = yield* readManifest(join(dir, "manifest.json"));
  const timing = yield* attempt(() => clock(manifest, dir, sync));
  const cfg = resolveConfig(
    manifest.config,
    manifest.renderConfig && sanitizeLookForSave(manifest.renderConfig),
  );
  // A comparison has no option to show a recorded secret, even if a take
  // disabled redactions for a previous export.
  if (cfg.redact === false) cfg.redact = {};
  const layout = redactLook(cfg)?.boxes.length ? yield* readLayoutLog(dir) : null;
  const hidden = yield* attempt(() => planRedactions(manifest, cfg, layout));
  return { dir, manifest, hidden, ...timing };
});

type Take = Effect.Success<ReturnType<typeof openTake>>;
type Skia = typeof import("@napi-rs/canvas");

function timeline(a: Take, b: Take, sync: Sync) {
  const anchor = Math.max(a.anchor, b.anchor);
  const durationMs = anchor + Math.max(a.duration - a.anchor, b.duration - b.anchor);
  function at(take: Take, t: number) {
    const local =
      sync === "stretch" && durationMs > 0
        ? (t * take.duration) / durationMs
        : t - (anchor - take.anchor);
    const elapsed = Math.min(take.duration, Math.max(0, local));
    return {
      source: outToSource(take.ranges, elapsed),
      timer: `${(elapsed / 1000).toFixed(1)}s`,
      done: sync !== "stretch" && local >= take.duration && t < durationMs,
    };
  }
  return { durationMs, at };
}

// Keep a single decoded frame per side. A stationary page can gain or lose a mask
// without repainting, so check the masks on the source clock even for cache hits.
function reader(skia: Skia, take: Take) {
  const { manifest, hidden, dir } = take;
  let last: { file: string; masks: string; image: Canvas | Image } | undefined;
  return (source: number) => {
    const frame = manifest.frames[frameIndexAt(manifest.frames, source)];
    const rects = hidden.at(frame.t, source);
    const masks = JSON.stringify(rects);
    if (last?.file === frame.file && last.masks === masks) return last.image;
    const path = join(dir, "frames", frame.file);
    const raw = new skia.Image();
    raw.src = readFileSync(path);
    if (!raw.width || !raw.height)
      throw new RenderError({ message: `Cannot decode frame ${path}.` });
    if (!rects.length) {
      last = { file: frame.file, masks, image: raw };
    } else {
      const image = skia.createCanvas(raw.width, raw.height);
      const ctx = image.getContext("2d");
      ctx.drawImage(raw, 0, 0);
      redactStill(ctx, raw, rects, manifest.viewport.width, (w, h) => skia.createCanvas(w, h));
      last = { file: frame.file, masks, image };
    }
    return last.image;
  };
}

function contain(box: Box, size: { width: number; height: number }): Box {
  const scale = Math.min(box.w / size.width, box.h / size.height);
  const w = size.width * scale,
    h = size.height * scale;
  return { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h };
}

function rounded(ctx: SKRSContext2D, box: Box, radius: number) {
  ctx.beginPath();
  ctx.roundRect(box.x, box.y, box.w, box.h, radius);
}

function badge(
  ctx: SKRSContext2D,
  text: string,
  x: number,
  y: number,
  size: number,
  max: number,
  right = false,
  done = false,
) {
  const w = Math.min(max, ctx.measureText(text).width + size * 1.6);
  const left = right ? x - w : x;
  ctx.fillStyle = done ? "#115546" : "rgba(12,17,28,0.91)";
  rounded(ctx, { x: left, y, w, h: size * 1.9 }, size);
  ctx.fill();
  ctx.lineWidth = Math.max(1, size / 18);
  ctx.strokeStyle = "rgba(255,255,255,0.23)";
  ctx.stroke();
  ctx.fillStyle = done ? "#cefae8" : "#ffffff";
  ctx.fillText(text, left + w / 2, y + size * 0.94, Math.max(1, w - size * 1.3));
}

function divider(ctx: SKRSContext2D, x: number, height: number, size: number) {
  const y = height / 2;
  ctx.save();
  ctx.fillStyle = "white";
  ctx.shadowColor = "rgba(0,0,0,0.5)";
  ctx.shadowBlur = size * 0.35;
  const line = Math.max(2, size * 0.14);
  ctx.fillRect(x - line / 2, 0, line, height);
  rounded(ctx, { x: x - size * 0.75, y: y - size * 1.3, w: size * 1.5, h: size * 2.6 }, size);
  ctx.fill();
  ctx.restore();
  ctx.fillStyle = "#31364a";
  for (const dx of [-0.16, 0.16])
    ctx.fillRect(x + (dx - 0.05) * size, y - size * 0.45, size * 0.1, size * 0.9);
}

function compositor(
  skia: Skia,
  takes: [Take, Take],
  cfg: ScenarioConfig,
  opts: CompareOptions,
  frames: number,
  timing: ReturnType<typeof timeline>,
) {
  const { width, height, fps } = cfg.output;
  const { mode = "split", labels = ["Before", "After"], background = "midnight" } = opts;
  const wipe = mode === "wipe",
    stack = mode === "stack";
  const full = { x: 0, y: 0, w: width, h: height };
  const size = Math.min(
    width / (stack ? 16 : 30),
    height / (stack ? 18 : 10),
    Math.max(10, Math.min(width, height) / 33),
  );
  const gap = size * 1.3;
  const slotW = mode === "split" ? (width - 3 * gap) / 2 : width - 2 * gap;
  const slotH = stack ? (height - 3 * gap) / 2 : height - 2 * gap;
  const header = size * 2.5;
  const radius = wipe ? 0 : size * 0.7;
  const backdrop = skia.createCanvas(width, height);
  const bg = backdrop.getContext("2d");
  bg.fillRect(0, 0, width, height);
  if (!background.trim() || !paintBackground(bg, background, width, height))
    throw new RenderError({
      message: `Cannot draw background "${background}". Use a preset or CSS colour.`,
    });
  const sides = takes.map((take, i) => {
    const slot = wipe
      ? full
      : {
          x: gap + (stack ? 0 : i * (slotW + gap)),
          y: gap + header + (stack ? i * (slotH + gap) : 0),
          w: slotW,
          h: slotH - header,
        };
    const box = contain(slot, take.manifest.frameSize);
    if (!wipe) {
      bg.fillStyle = "#0b1020";
      bg.shadowColor = "rgba(0,0,0,0.38)";
      bg.shadowBlur = size;
      bg.shadowOffsetY = size * 0.4;
      rounded(bg, box, radius);
      bg.fill();
    }
    return { box, read: reader(skia, take) };
  });
  const canvas = skia.createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  for (const f of overlayFontFiles())
    if (f.weight === "600")
      skia.GlobalFonts.registerFromPath(f.path, f.family, { weight: f.weight });
  ctx.font = `600 ${size}px ${overlayFont()}`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  ctx.imageSmoothingQuality = "high";

  return (index: number) => {
    const ms = (index * 1000) / fps;
    const times = takes.map((take) => timing.at(take, ms));
    const progress = frames === 1 ? 0.5 : index / (frames - 1);
    const edge = width * (0.5 + 0.4 * Math.cos(Math.PI * progress));
    ctx.drawImage(backdrop, 0, 0);
    for (const [i, { box, read }] of sides.entries()) {
      const image = read(times[i].source);
      ctx.save();
      if (wipe) {
        ctx.beginPath();
        ctx.rect(i ? edge : 0, 0, i ? width - edge : edge, height);
      } else rounded(ctx, box, radius);
      ctx.clip();
      ctx.drawImage(image, box.x, box.y, box.w, box.h);
      ctx.restore();
    }
    if (wipe) divider(ctx, edge, height, size);
    for (const [i, { box }] of sides.entries()) {
      const { timer, done } = times[i];
      const status = [opts.timers && timer, done && "Done"].filter(Boolean).join("  ·  ");
      const max = wipe ? width / 2 - gap * 2 : Math.max(1, (box.w - size * 0.4) / 2);
      if (wipe) {
        const x = i ? width - gap : gap;
        badge(ctx, labels[i], x, gap, size, max, !!i);
        if (status) badge(ctx, status, x, height - gap - size * 1.9, size, max, !!i, done);
      } else {
        badge(ctx, labels[i], box.x, box.y - header, size, status ? max : box.w);
        if (status) badge(ctx, status, box.x + box.w, box.y - header, size, max, true, done);
      }
    }
    return canvas.data();
  };
}

const encode = Effect.fnUntraced(function* (
  cfg: ScenarioConfig,
  frames: Stream.Stream<Uint8Array, RenderError>,
  duration: number,
  dir: string,
  outFile: string,
) {
  const { width, height, fps, format } = cfg.output;
  const raw = [
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgba",
    "-s",
    `${width}x${height}`,
    "-framerate",
    String(fps),
    "-i",
    "-",
  ];
  const file = join(dir, `video.${format}`);
  if (isImage(format)) {
    const writer = format === "gif" ? encodeGif : encodeWebp;
    const result = yield* writer(raw, frames, file, cfg, dir, () => {});
    return { ...result, warning: result.warning?.replace(file, outFile) };
  }
  const ffmpeg = yield* Ffmpeg;
  yield* ffmpeg.run(
    [
      ...raw,
      "-vf",
      "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
      ...videoEncoder(cfg, duration / 1000, false),
      ...COLOR,
      ...(format === "mp4" ? ["-movflags", "+faststart"] : []),
      file,
    ],
    frames,
  );
  const bytes = yield* attempt(() => statSync(file).size);
  const limit = sizeLimit(cfg);
  const warning =
    limit !== undefined && bytes > limit
      ? `${outFile} is ${formatBytes(bytes)}, over its ${formatBytes(limit)} limit. Lower the frame rate or size.`
      : undefined;
  return { width, height, fps, bytes, warning };
});

export const compare = Effect.fn("compare.compare")(function* (opts: CompareOptions) {
  const { mode = "split", sync = "start", maxBytes } = opts;
  if (!["split", "stack", "wipe"].includes(mode))
    return yield* new RenderError({ message: "Use split, stack or wipe for the comparison mode." });
  if (sync !== "start" && sync !== "stretch" && !/^step:\s*\S/.test(sync))
    return yield* new RenderError({ message: "Use start, stretch or step:<name> for sync." });
  if (opts.labels && (opts.labels.length !== 2 || opts.labels.some((label) => !label.trim())))
    return yield* new RenderError({ message: "Give two nonempty labels, one for each take." });
  if (maxBytes !== undefined && maxBytes !== false && !Schema.is(ByteSize)(maxBytes))
    return yield* new RenderError({ message: "Give a byte limit such as 10MB or 800KB." });

  const format = opts.format ?? formatOfFile(opts.outFile ?? "") ?? "mp4";
  const outFile = resolve(opts.outFile ?? `compare.${format}`);
  if (formatOfFile(outFile) !== format)
    return yield* new RenderError({
      message: `Name the comparison file with a .${format} extension.`,
    });
  const sheet = outFile.slice(0, -extname(outFile).length) + "-keyframes.jpg";
  const aspect = mode === "split" ? 8 / 3 : mode === "stack" ? 3 / 4 : 16 / 9;
  const side = isImage(format) ? 960 : 1920;
  const even = (n: number) => 2 * Math.max(1, Math.round(n / 2));
  const width = opts.width ?? even(opts.height ? opts.height * aspect : side * Math.min(1, aspect));
  const height = opts.height ?? even(width / aspect);
  const fps = opts.fps ?? (isImage(format) ? 20 : 30);
  if (![width, height].every((n) => Number.isSafeInteger(n) && n > 0 && n % 2 === 0))
    return yield* new RenderError({
      message: "Comparison width and height must be positive even integers.",
    });
  if (!Number.isFinite(fps) || fps <= 0 || (isImage(format) && (fps < 1 || fps > 50)))
    return yield* new RenderError({
      message: "Use a positive frame rate, from 1 to 50 for GIF and WebP.",
    });

  const a = yield* openTake(resolve(opts.takeA), sync);
  const b = yield* openTake(resolve(opts.takeB), sync);
  const timing = timeline(a, b, sync);
  const { durationMs } = timing;
  const problem = planSizeError(durationMs, fps);
  if (problem) return yield* new RenderError({ message: problem });
  const frames = Math.max(1, Math.ceil((durationMs * fps) / 1000));
  const cfg = resolveConfig({
    output: { width, height, fps, format, maxBytes, ...(isImage(format) && { [format]: { fps } }) },
  });
  yield* checkEncoder(cfg);
  const skia = yield* nativeCanvas;
  const draw = yield* attempt(() => compositor(skia, [a, b], cfg, opts, frames, timing));
  const tiles: PixelTile[] = [];
  const count = Math.min(12, frames);
  const picks = new Set(
    Array.from({ length: count }, (_, i) => Math.floor(((i + 0.5) * frames) / count)),
  );
  const pixels = Stream.range(0, frames - 1, 1).pipe(
    Stream.mapEffect((index) =>
      attempt(() => {
        const data = draw(index);
        if (picks.has(index))
          tiles.push(sampleTile(data, width, height, true, `${(index / fps).toFixed(1)}s`));
        return data;
      }),
    ),
  );

  const dir = yield* Effect.acquireRelease(
    attempt(() => {
      mkdirSync(dirname(outFile), { recursive: true });
      return mkdtempSync(join(dirname(outFile), ".compare-"));
    }),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  );
  const { warning, ...encoded } = yield* encode(cfg, pixels, durationMs, dir, outFile);
  const stagedSheet = join(dir, "sheet.jpg");
  yield* contactSheet(tiles, stagedSheet, {
    columns: 4,
    cellWidth: 480,
    aspect: width / height,
    quality: 90,
  });
  yield* attempt(() => {
    renameSync(stagedSheet, sheet);
    renameSync(join(dir, `video.${format}`), outFile);
  });
  return {
    outFile,
    contactSheet: sheet,
    mode,
    sync,
    durationMs,
    frames,
    format,
    ...encoded,
    warnings: warning ? [warning] : [],
  } satisfies CompareResult;
}, Effect.scoped);

let runtime: ManagedRuntime.ManagedRuntime<Ffmpeg, never> | undefined;

export function compareRecordings(opts: CompareOptions): Promise<CompareResult> {
  runtime ??= ManagedRuntime.make(Ffmpeg.layer);
  return runtime.runPromise(compare(opts));
}
