import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Canvas, Image, SKRSContext2D } from "@napi-rs/canvas";
import { Effect, Stream } from "effect";
import { resolveCursorStyle, resolveWindow } from "../config.js";
import { drawCausalLink, type WindowPose } from "../director/overlay.js";
import { RenderError } from "../errors.js";
import { clamp } from "../motion.js";
import type { ScenarioConfig } from "../types.js";
import { paintBackground, paintImage } from "../compositor/background.js";
import { nativeCanvas } from "../compositor/canvas.js";
import { drawComposite, type CompositorSetup, type DrawEnv } from "../compositor/draw.js";
import { overlayFontFiles, themeFaces } from "../compositor/fonts.js";
import type { BackgroundSpec } from "../compositor/native-worker.js";
import { cursorAt, cursorPose, extractCursor, frameIndexAt } from "../compositor/plan.js";
import { planRedactions } from "../compositor/redact.js";
import { redactStill } from "../compositor/redact-pixels.js";
import type { RenderPlan } from "../compositor/render.js";
import { stageIO, surfaceConfig, type OpenStage, type prepareStage } from "./take.js";
import type { StageLayerRect } from "./types.js";

type Skia = typeof import("@napi-rs/canvas");
type Surface = OpenStage["surfaces"][number];

function image(skia: Skia, file: string) {
  const im = new skia.Image();
  im.src = readFileSync(file);
  if (!im.width || !im.height) throw new RenderError({ message: `Cannot decode ${file}.` });
  return im;
}

// A stopped page can gain a redaction without repainting. Cache the masked image by both keys.
function surfaceReader(skia: Skia, s: Surface, cfg: ScenarioConfig) {
  const { manifest, layout, dir } = s;
  const hidden = planRedactions(manifest, surfaceConfig(manifest, cfg), layout);
  const { samples, downs } = extractCursor(manifest.events);
  const chrome = resolveWindow(
    manifest.renderConfig?.frame?.window ?? (manifest.config.frame.window || cfg.frame.window),
  );
  let last: { file: string; masks: string; img: Image | Canvas } | undefined;
  return (t: number) => {
    const frame = manifest.frames[frameIndexAt(manifest.frames, t)];
    if (t < frame.t) return;
    const rects = hidden.at(frame.t, t);
    const masks = JSON.stringify(rects);
    if (!last || last.file !== frame.file || last.masks !== masks) {
      const raw = image(skia, join(dir, "frames", frame.file));
      let img: Image | Canvas = raw;
      if (rects.length) {
        img = skia.createCanvas(raw.width, raw.height);
        const ctx = img.getContext("2d");
        ctx.drawImage(raw, 0, 0);
        redactStill(ctx, raw, rects, manifest.viewport.width, (w, h) => skia.createCanvas(w, h));
      }
      last = { file: frame.file, masks, img };
    }
    return { ...last, chrome, samples, downs, viewport: manifest.viewport };
  };
}

function badge(
  ctx: SKRSContext2D,
  layer: StageLayerRect,
  font: string,
  size: number,
  x: number,
  y: number,
  w: number,
  h: number,
) {
  if (!layer.label || w < 28 || h < 20) return;
  ctx.save();
  ctx.font = `600 ${size}px ${font}`;
  const width = Math.min(w - 6, ctx.measureText(layer.label).width + 1.5 * size);
  const height = Math.min(h - 6, 1.8 * size);
  const left = clamp(x + size + width < w ? x + size : x - size - width, 3, w - width - 3);
  const top = clamp(y + size + height < h ? y + size : y - height - size, 3, h - height - 3);
  ctx.shadowColor = "rgba(0,0,0,0.28)";
  ctx.shadowBlur = size * 0.46;
  ctx.shadowOffsetY = size * 0.16;
  ctx.beginPath();
  ctx.roundRect(left, top, width, height, height / 2);
  ctx.fillStyle = layer.accentColor;
  ctx.fill();
  ctx.shadowColor = "transparent";
  const hex = /^#([0-9a-f]{6})$/i.exec(layer.accentColor);
  const rgb = hex ? parseInt(hex[1], 16) : 0;
  const luma = (rgb >> 16) * 0.299 + ((rgb >> 8) & 255) * 0.587 + (rgb & 255) * 0.114;
  ctx.fillStyle = luma > 155 ? "#111827" : "#fff";
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  ctx.fillText(layer.label, left + width / 2, top + height / 2, Math.max(1, width - size));
  ctx.restore();
}

function drawWindow(
  ctx: SKRSContext2D,
  scratch: DrawEnv,
  cfg: ScenarioConfig,
  layer: StageLayerRect,
  src: NonNullable<ReturnType<ReturnType<typeof surfaceReader>>>,
  t: number,
) {
  const { img, viewport, chrome, samples, downs } = src;
  const { dstRect: r, opacity, dim } = layer;
  const bar = chrome
    ? Math.min(r.height * 0.14, r.width * 0.09, Math.max(14, cfg.output.height * 0.04))
    : 0;
  const k = Math.min(r.width / viewport.width, (r.height - bar) / viewport.height);
  const w = Math.max(1, Math.round(k * viewport.width)),
    h = Math.max(1, Math.round(k * viewport.height + bar));
  const x = r.x + (r.width - w) / 2,
    y = r.y + (r.height - h) / 2;
  const radius = Math.min(w / 2, h / 2, layer.radius);
  const point = (p: { x: number; y: number }) => ({
    x: (p.x * w) / viewport.width,
    y: bar + (p.y * (h - bar)) / viewport.height,
  });
  const cursor =
    cfg.cursor.enabled && samples.length && t >= samples[0].t
      ? {
          ...point(cursorAt(samples, t)),
          visible: true,
          pressed: downs.some((d) => d.t <= t && t <= d.up),
          ...cursorPose(samples, downs, t, cfg.cursor, false),
        }
      : null;
  const ripples = cfg.cursor.clickRipple
    ? downs
        .filter((d) => t >= d.t && t - d.t < 450)
        .map((d) => ({ ...point(d), p: (t - d.t) / 450 }))
    : [];
  const setup: CompositorSetup = {
    ...scratch.setup,
    width: w,
    height: h,
    uiBase: k,
    window: { x: 0, y: 0, w, h },
    content: { x: 0, y: bar, w, h: h - bar },
    bar: chrome ? { ...chrome, height: bar } : null,
    cursor: {
      ...scratch.setup.cursor,
      style: resolveCursorStyle(cfg.cursor.style, viewport),
      color: layer.accentColor,
    },
  };
  // Render chrome and pointer at delivery resolution, then fade the whole card as a unit.
  drawComposite(
    { ...scratch, setup, img },
    {
      file: src.file,
      cam: { px: w / 2, py: h / 2, scale: 1 },
      cursor,
      ripples,
      uiScale: k,
      hud: null,
      url: layer.label,
    },
  );
  if (cursor)
    badge(
      scratch.ctx,
      layer,
      setup.font,
      clamp(cfg.output.height / 64, 10, 24),
      cursor.x,
      cursor.y,
      w,
      h,
    );
  ctx.save();
  ctx.globalAlpha = opacity;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, radius);
  const shadow = cfg.frame.shadow;
  if (shadow && layer.shadow > 0) {
    ctx.save();
    ctx.shadowColor = shadow.color;
    ctx.shadowBlur = shadow.blur * layer.shadow;
    ctx.shadowOffsetY = shadow.offsetY * layer.shadow;
    ctx.fillStyle = "#111";
    ctx.fill();
    ctx.restore();
  }
  ctx.clip();
  ctx.drawImage(scratch.canvas, 0, 0, w, h, x, y, w, h);
  if (dim) {
    ctx.fillStyle = `rgba(0,0,0,${dim})`;
    ctx.fillRect(x, y, w, h);
  }
  ctx.restore();
  return {
    content: { x, y: y + bar, width: w, height: h - bar },
    viewport,
    opacity,
    color: layer.accentColor,
  };
}

function compositor(
  skia: Skia,
  stage: OpenStage,
  cfg: ScenarioConfig,
  plan: RenderPlan,
  background: BackgroundSpec,
  direction: ReturnType<typeof prepareStage>,
) {
  for (const f of [...overlayFontFiles(), ...themeFaces(cfg.theme.font)])
    skia.GlobalFonts.registerFromPath(f.path, f.family, { weight: f.weight });
  const { width: w, height: h } = cfg.output;
  const bg = skia.createCanvas(w, h),
    bgCtx = bg.getContext("2d");
  if ("css" in background) {
    if (!paintBackground(bgCtx, background.css, w, h))
      throw new RenderError({ message: `Cannot draw background ${background.css}.` });
  } else paintImage(bgCtx, image(skia, background.image), background.fit, w, h);
  const scene = skia.createCanvas(w, h),
    ctx = scene.getContext("2d");
  const canvas = skia.createCanvas(w, h);
  const full = { x: 0, y: 0, w, h };
  const setup: CompositorSetup = {
    ...plan.setup,
    window: full,
    content: full,
    device: null,
    shadow: false,
    bar: null,
    borderRadius: 0,
    dynamicShadow: false,
    backdropMotion: undefined,
  };
  const env: DrawEnv = {
    canvas,
    ctx: canvas.getContext("2d"),
    img: scene,
    bg,
    setup,
    cache: {},
    makeCanvas: (w, h) => skia.createCanvas(w, h),
    makePath: (d) => new skia.Path2D(d),
    logo: setup.logo && image(skia, setup.logo.path),
    cardLogos: Object.fromEntries(
      Object.entries(setup.cardLogos ?? {}).map(([id, path]) => [id, image(skia, path)]),
    ),
    loadPip: (file) => image(skia, file),
  };
  const card = skia.createCanvas(w, h);
  const scratch: DrawEnv = {
    ...env,
    canvas: card,
    ctx: card.getContext("2d"),
    bg: null,
    cache: {},
    logo: undefined,
    setup: { ...setup, logo: undefined, progressBar: undefined, pip: undefined },
  };
  const readers = new Map(stage.surfaces.map((s) => [s.track.id, surfaceReader(skia, s, cfg)]));
  return (index: number, t: number) => {
    const layers = direction.layers(t);
    const link = direction.linkAt(t);
    const windows = link && new Map<string, WindowPose>();
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(bg, 0, 0);
    for (const layer of layers) {
      if (layer.opacity <= 0) continue;
      const src = readers.get(layer.id)!(t);
      if (!src) continue;
      const pose = drawWindow(ctx, scratch, cfg, layer, src, t);
      windows?.set(layer.id, pose);
    }
    if (link && windows) drawCausalLink(ctx, link, windows, t, setup.font);
    // Only the director's overlays belong above the stack. Each window already owns its cursor and masks.
    const { caption, card, progress, pipFile, hud } = plan.instructions[index];
    drawComposite(env, {
      file: "stage",
      cam: { px: w / 2, py: h / 2, scale: 1 },
      uiScale: 1,
      cursor: null,
      ripples: [],
      caption,
      card,
      progress,
      pipFile,
      hud,
    });
    return new Uint8Array(canvas.data());
  };
}

export const stageFrames = Effect.fn("Stage.frames")(function* (
  stage: OpenStage,
  cfg: ScenarioConfig,
  plan: RenderPlan,
  background: BackgroundSpec,
  sourceTimes: number[],
  direction: ReturnType<typeof prepareStage>,
): Effect.fn.Return<Stream.Stream<Uint8Array, RenderError>, RenderError> {
  const skia = yield* nativeCanvas;
  const draw = yield* stageIO(() => compositor(skia, stage, cfg, plan, background, direction));
  return Stream.range(0, plan.instructions.length - 1, 1).pipe(
    Stream.mapEffect((index) =>
      stageIO(() => {
        const t = sourceTimes[index];
        return draw(index, t);
      }),
    ),
  );
});
