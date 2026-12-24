import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Effect } from "effect";
import { resolveConfig, withLogoFrom, withThemeFontFrom } from "../config.js";
import { contactSheet } from "../contact-sheet.js";
import { RenderError, messageOf } from "../errors.js";
import { readLayoutLog } from "../layout-log.js";
import type { ScenarioConfig, UserScenarioConfig } from "../types.js";
import { paintBackground, paintImage } from "./background.js";
import { nativeCanvas } from "./canvas.js";
import { cachedSpeech } from "./voiceover.js";
import { chapterEdits, editedChapters, openChapters, singleTakeEditError } from "./chapters.js";
import { drawFrame, type DrawEnv, type FrameInstruction } from "./draw.js";
import { applyEdits, temporalInfo } from "./edits.js";
import { overlayFontFiles, themeFace } from "./fonts.js";
import type { BackgroundSpec } from "./native-worker.js";
import { drawingOf, imageDrawing } from "./outputs.js";
import {
  nativeBackground,
  planTake,
  sanitizeLookForSave,
  readManifest,
  setupLogo,
  type RenderPlan,
} from "./render.js";

export interface PreviewOptions {
  recordingDir: string;
  outFile?: string;
  config?: UserScenarioConfig;
  count?: number;
  timestamps?: number[];
  width?: number;
  columns?: number;
  grid?: boolean;
}

export function thumbnailConfig(cfg: ScenarioConfig, width: number) {
  const { fps, width: w, height: h } = cfg.output;
  return imageDrawing(cfg, { size: (width * Math.max(w, h)) / w, fps });
}

/** One pick per interval. Prefer a settled zoom, a readable caption or a newly visible annotation. */
export function previewIndices(frames: FrameInstruction[], count: number) {
  const n = frames.length;
  count = Math.min(n, count);
  const candidates = new Set<number>();
  let start = 0;
  for (let i = 0; i < n; i++) {
    const f = frames[i],
      prev = frames[i - 1],
      next = frames[i + 1];
    if (f.caption?.text !== prev?.caption?.text) start = i;
    if (f.caption && f.caption.text !== next?.caption?.text)
      candidates.add(Math.floor((start + i) / 2));
    if (prev && f.cam.scale > prev.cam.scale && (!next || next.cam.scale <= f.cam.scale))
      candidates.add(Math.min(n - 1, i + 1));
    if (
      (f.spotlight && f.spotlight.alpha >= 0.8 && (prev?.spotlight?.alpha ?? 0) < 0.8) ||
      f.callouts?.some(
        (c) => c.alpha >= 0.8 && !prev?.callouts?.some((p) => p.text === c.text && p.alpha >= 0.8),
      )
    )
      candidates.add(i);
  }
  return Array.from({ length: count }, (_, i) => {
    const a = Math.floor((n * i) / count),
      b = Math.floor((n * (i + 1)) / count);
    const middle = Math.floor((a + b) / 2);
    let best: number | undefined;
    for (const index of candidates)
      if (
        index >= a &&
        index < b &&
        (best === undefined || Math.abs(index - middle) < Math.abs(best - middle))
      )
        best = index;
    return best ?? middle;
  });
}

function tag(f: FrameInstruction) {
  return (
    f.card?.title ??
    f.callouts?.[0]?.text ??
    f.caption?.text ??
    (f.spotlight ? "spotlight" : f.cam.scale > 1.01 ? `zoom ×${f.cam.scale.toFixed(1)}` : undefined)
  );
}

export const drawPreviewTiles = Effect.fnUntraced(function* (
  plan: RenderPlan,
  cfg: ScenarioConfig,
  framesDir: string,
  background: BackgroundSpec,
  picks: { index: number; label: string }[],
  path: string,
  width: number,
  columns: number,
  grid = false,
  aspect = plan.setup.width / plan.setup.height,
) {
  const m = yield* nativeCanvas;
  const { width: w, height: h, logo } = plan.setup;
  const tiles = yield* Effect.try({
    try: () => {
      const fonts = overlayFontFiles();
      if (cfg.theme.font) fonts.push(themeFace(cfg.theme.font));
      for (const f of fonts) m.GlobalFonts.registerFromPath(f.path, f.family, { weight: f.weight });
      const image = (path: string) => {
        const im = new m.Image();
        im.src = readFileSync(path);
        if (!im.width || !im.height) throw new Error(`Cannot decode ${path}`);
        return im;
      };
      const bg = m.createCanvas(w, h),
        ctx = bg.getContext("2d");
      if ("css" in background) {
        if (!paintBackground(ctx, background.css, w, h))
          throw new Error(`Cannot preview background ${background.css}`);
      } else paintImage(ctx, image(background.image), background.fit, w, h);
      const cache = {};
      const mark = logo && image(logo.path);
      let last: { file: string; im: import("@napi-rs/canvas").Image } | undefined;
      const load = (file: string) => {
        if (last?.file !== file) last = { file, im: image(join(framesDir, file)) };
        return last.im;
      };
      mkdirSync(dirname(path), { recursive: true });
      return picks.map(({ index, label }) => {
        const canvas = m.createCanvas(w, h),
          ctx = canvas.getContext("2d");
        const env: DrawEnv = {
          ctx,
          canvas,
          setup: plan.setup,
          img: null,
          loadPip: image,
          bg,
          logo: mark,
          makeCanvas: (w, h) => m.createCanvas(w, h),
          makePath: (d) => new m.Path2D(d),
          cache,
        };
        drawFrame(env, plan.instructions[index], load);
        if (grid) {
          ctx.strokeStyle = "rgba(255,255,255,0.55)";
          for (const k of [1 / 3, 2 / 3]) {
            ctx.beginPath();
            ctx.moveTo(w * k, 0);
            ctx.lineTo(w * k, h);
            ctx.moveTo(0, h * k);
            ctx.lineTo(w, h * k);
            ctx.stroke();
          }
        }
        // Retain only thumbnail pixels when picks come from a full-size video plan.
        if (w <= width) return { canvas, label };
        const tile = m.createCanvas(width, Math.max(1, Math.round((width * h) / w)));
        const small = tile.getContext("2d");
        small.imageSmoothingQuality = "high";
        small.drawImage(canvas, 0, 0, tile.width, tile.height);
        return { canvas: tile, label };
      });
    },
    catch: (cause) =>
      new RenderError({ message: `Could not draw preview: ${messageOf(cause)}`, cause }),
  });
  yield* contactSheet(tiles, path, { columns, cellWidth: width, aspect, quality: 90 });
});

export const previewSheet = Effect.fn("previewSheet")(function* (opts: PreviewOptions) {
  const dir = resolve(opts.recordingDir);
  const fail = (message: string) => new RenderError({ recording: dir, message });
  const { width = 480, count = 9, timestamps } = opts;
  const columns = opts.columns ?? Math.ceil(Math.sqrt(Math.min(16, timestamps?.length ?? count)));
  if (![width, count, columns].every((x) => Number.isSafeInteger(x) && x > 0) || width > 2048)
    return yield* fail(
      "Use positive whole numbers for width, count and columns, with width at most 2048.",
    );
  if (timestamps && (!timestamps.length || timestamps.length > 16))
    return yield* fail("Give 1 to 16 timestamps.");
  const chaptered = yield* openChapters(dir);
  const { manifest } = chaptered ?? (yield* readManifest(join(dir, "manifest.json")));
  if (!manifest.frames.length) return yield* fail("Recording has no frames.");
  const saved = manifest.renderConfig && sanitizeLookForSave(manifest.renderConfig);
  const resolved = drawingOf(
    withThemeFontFrom(
      resolveConfig(
        withLogoFrom(manifest.config, dir),
        saved && withLogoFrom(saved, dir),
        opts.config && withLogoFrom(opts.config),
      ),
    ),
  );
  const cfg = thumbnailConfig(resolved, width);
  const layout = chaptered ? null : yield* readLayoutLog(dir);
  const stray = !chaptered && singleTakeEditError(cfg);
  if (stray) return yield* fail(stray);
  const edited = chaptered ? chapterEdits(chaptered, cfg) : applyEdits(manifest, cfg, layout);
  if ("error" in edited) return yield* fail(edited.error);
  const clips = cfg.voiceover
    ? cachedSpeech(chaptered ? editedChapters(chaptered, cfg) : [edited.manifest], cfg, dir)
    : null;
  const plan = yield* planTake(manifest, cfg, layout, clips, chaptered);
  yield* setupLogo(plan, cfg, dir);
  const duration = plan.outDuration / 1000;
  const { fps } = cfg.output;
  if (timestamps?.some((t) => !Number.isFinite(t) || t < 0 || t > duration))
    return yield* fail(`--at needs seconds between 0 and ${duration}.`);
  const times =
    timestamps ?? previewIndices(plan.instructions, Math.min(count, 16)).map((i) => i / fps);
  const steps = manifest.events.filter((e) => e.type === "step");
  const sourceTimes = new Map(manifest.frames.map((f) => [f.file, f.t]));
  const picks = times.map((t) => {
    const index = Math.min(plan.instructions.length - 1, Math.floor(t * fps + 1e-7));
    const ins = plan.instructions[index];
    const chapter = chaptered?.chapters.find((ch) => ins.file.startsWith(ch.rel + "/frames/"));
    const src = sourceTimes.get(ins.file) ?? 0;
    const step = steps.filter((s) => s.t <= src).at(-1);
    const name =
      tag(ins) ??
      chapter?.name ??
      (step ? [step.name, step.detail].filter(Boolean).join(" ") : "page");
    return { index, t, label: `${t.toFixed(1)}s  ${name}` };
  });
  const path = resolve(opts.outFile ?? join(dir, "preview-sheet.jpg"));
  const scratch = mkdtempSync(join(tmpdir(), "screenplay-preview-"));
  try {
    const bg = yield* nativeBackground(cfg, scratch, dir);
    yield* drawPreviewTiles(
      plan,
      cfg,
      chaptered ? dir : join(dir, "frames"),
      bg,
      picks,
      path,
      width,
      columns,
      opts.grid,
      resolved.output.width / resolved.output.height,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const { zooms, captions, spotlights, callouts, timeline, notes } = edited;
  const warnings = [...(chaptered?.left ?? []), ...notes];
  if (cfg.frame.pip) warnings.push("The preview omits the picture-in-picture video.");
  if (cfg.voiceover && !clips)
    warnings.push("The preview skips speech synthesis and extra pauses for narration.");
  return {
    path,
    duration,
    frames: picks.map(({ t, label }) => ({ t, label })),
    warnings,
    zooms,
    captions,
    spotlights,
    callouts,
    timeline,
    temporal: temporalInfo(cfg),
  };
});

export const renderPreviewSheet = (opts: PreviewOptions) => Effect.runPromise(previewSheet(opts));
