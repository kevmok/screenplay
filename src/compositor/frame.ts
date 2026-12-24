/**
 * One moment of a take as the page was captured, uncropped, with a grid in viewport CSS pixels:
 * what an edit's `box` and a redaction box are read from. The camera's view, the spotlight, the
 * callouts' elements and the cursor are drawn over it, what the take redacts is hidden as in the video, and the
 * layout log's elements on screen then are listed, to name one instead.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Effect } from "effect";
import { RenderError } from "../errors.js";
import { deepMerge, resolveConfig, withLogoFrom } from "../config.js";
import type { PageBox, UserScenarioConfig } from "../types.js";
import { nativeCanvas } from "./canvas.js";
import {
  applyEdits,
  boxOf,
  type CalloutInfo,
  type CaptionInfo,
  type Edited,
  type SpotlightInfo,
  type StepInfo,
  type ZoomInfo,
} from "./edits.js";
import { calloutsAt, planCallouts } from "./callouts.js";
import { describeElement, readLayoutLog, snapshotAt } from "../layout-log.js";
import { EditContext } from "./edit-context.js";
import { outToSource, cursorAt, extractCursor, frameIndexAt, makeCameraEvaluator } from "./plan.js";
import { cachedSpeech } from "./voiceover.js";
import { playback, readManifest, sanitizeLookForSave } from "./render.js";
import { planRedactions } from "./redact.js";
import { clip, drawPatch, makePatch } from "./redact-pixels.js";
import { chapterSource, openChapters } from "./chapters.js";

export interface FrameResult {
  image: string;
  /** Seconds into the video. */
  at: number;
  /** The page's size in CSS pixels, which the image and every box share. */
  page: { width: number; height: number };
  /** What the video shows at that moment, edits made, when the camera is zoomed in. */
  camera: { zoom?: number; edit?: string; box: PageBox; scale: number } | null;
  /** The named elements on screen then, from the layout log, as an edit names them, with their boxes. Absent for a take without one. */
  elements?: string[];
  zooms: ZoomInfo[];
  captions: CaptionInfo[];
  spotlights: SpotlightInfo[];
  /** The callouts on screen at that moment, each with its element's box then. */
  callouts: CalloutInfo[];
  timeline: StepInfo[];
  temporal?: Edited["temporal"];
}

/** Grid lines every this many CSS pixels, labelled every second one. */
const GRID = 50;

export const frameAt = Effect.fn("frame.frameAt")(function* (opts: {
  recordingDir: string;
  at: number;
  out?: string;
  config?: UserScenarioConfig;
  grid?: boolean;
  boxes?: boolean;
  chapter?: string | number;
}) {
  const dir = resolve(opts.recordingDir);
  // In a take recorded in chapters, `at` counts from the start of the chapter named.
  const rawChaptered = yield* openChapters(dir);
  const chaptered =
    rawChaptered && (opts.config || rawChaptered.take.renderConfig?.redact === false)
      ? {
          ...rawChaptered,
          take: {
            ...rawChaptered.take,
            renderConfig: deepMerge<UserScenarioConfig>(
              sanitizeLookForSave(rawChaptered.take.renderConfig ?? {}),
              opts.config,
            ),
          },
        }
      : rawChaptered;
  const source = chaptered ? yield* chapterSource(chaptered, opts.chapter) : undefined;
  if (!chaptered && opts.chapter !== undefined)
    return yield* new RenderError({
      message: `${dir} was not recorded in chapters, so it takes no --chapter.`,
      recording: dir,
    });
  const manifestPath = join(dir, "manifest.json");
  if (!source && !existsSync(manifestPath))
    return yield* new RenderError({ message: `No manifest.json in ${dir}`, recording: dir });
  const { manifest } = source ?? (yield* readManifest(manifestPath));
  const cfg =
    source?.cfg ??
    resolveConfig(
      withLogoFrom(manifest.config, dir),
      manifest.renderConfig && withLogoFrom(sanitizeLookForSave(manifest.renderConfig), dir),
      opts.config && withLogoFrom(opts.config),
    );
  const layout = source ? source.layout : yield* readLayoutLog(dir);
  const result = applyEdits(manifest, cfg, layout);
  if ("error" in result)
    return yield* new RenderError({
      message: `The saved look's edits can't be made: ${result.error}`,
      recording: dir,
    });
  const edited: Edited = result;
  const { ranges, cameraKeys, bodyDuration, introMs, outDuration } = playback(
    edited,
    cfg,
    layout,
    cachedSpeech([edited.manifest], cfg, dir),
  );
  const length = outDuration / 1000;
  if (opts.at > Math.ceil(length * 100) / 100)
    return yield* new RenderError({
      message: `--at ${opts.at} is past the end of the video at ${Number(length.toFixed(2))} s.`,
      recording: dir,
    });
  const { width: vw, height: vh } = manifest.viewport;
  const tSrc = outToSource(ranges, Math.min(bodyDuration, Math.max(0, opts.at * 1000 - introMs)));
  const originalAt = new EditContext(manifest, cfg, layout).videoTime(tSrc);
  const { zooms, captions, spotlights, timeline } = edited;
  const cam = makeCameraEvaluator(cameraKeys, vw, vh)(tSrc);
  const zoomedIn = cam.scale > 1.01;
  // The zoom on screen, through its move back out; the later one while one zoom hands over to the next.
  const out = cfg.zoom.duration / 1000;
  const current = zooms
    .filter((z) => !z.removed && originalAt >= z.at && originalAt < z.until + out)
    .sort((a, b) => b.at - a.at)[0];
  const which = current
    ? {
        ...(current.zoom ? { zoom: current.zoom } : {}),
        ...(current.edit ? { edit: current.edit } : {}),
      }
    : {};
  const camera = zoomedIn
    ? { ...which, box: boxOf(cam, vw, vh), scale: Math.round(cam.scale * 100) / 100 }
    : null;

  const { createCanvas, Image } = yield* nativeCanvas;
  const frame = manifest.frames[frameIndexAt(manifest.frames, tSrc)];
  // Where the video draws them: on the edited take, at the frame's own time, as the render places them.
  const callouts = calloutsAt(planCallouts(edited.manifest.events, cfg), frame.t, tSrc).map(
    ({ span, rect }): CalloutInfo => {
      const box = {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
      return {
        ...(edited.calloutsById?.get(span.id) ?? {
          at: opts.at,
          until: opts.at,
          text: span.text,
          style: span.style,
        }),
        box,
      };
    },
  );
  const img = new Image();
  img.src = readFileSync(join(source?.dir ?? dir, "frames", frame.file));
  const canvas = createCanvas(vw, vh);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0, vw, vh);
  // The image lands in the take's folder and gets passed on, so it hides what the video hides.
  const k = img.width / vw;
  const hidden = planRedactions(manifest, cfg, layout).at(frame.t, tSrc);
  for (const r of hidden) {
    const src = clip(
      { x: r.x * k, y: r.y * k, w: r.width * k, h: r.height * k },
      img.width,
      img.height,
    );
    const patch = src && makePatch(img, src, r.style, r.amount * k, (w, h) => createCanvas(w, h));
    if (src && patch)
      drawPatch(ctx, patch, { x: src.x / k, y: src.y / k, w: src.w / k, h: src.h / k }, 4);
  }

  if (opts.grid !== false) {
    // Magenta reads against most interfaces, light or dark.
    for (let x = GRID; x < vw; x += GRID) line(x, 0, x, vh, x % (2 * GRID) ? 0.18 : 0.5);
    for (let y = GRID; y < vh; y += GRID) line(0, y, vw, y, y % (2 * GRID) ? 0.18 : 0.5);
    function line(x0: number, y0: number, x1: number, y1: number, alpha: number) {
      ctx.strokeStyle = `rgba(236, 0, 140, ${alpha})`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x0 + 0.5, y0 + 0.5);
      ctx.lineTo(x1 + 0.5, y1 + 0.5);
      ctx.stroke();
    }
  }
  ctx.font = "bold 12px sans-serif";
  const label = (text: string, x: number, y: number) => {
    const w = ctx.measureText(text).width + 8;
    const lx = Math.min(Math.max(0, x - w / 2), vw - w),
      ly = Math.min(Math.max(0, y - 9), vh - 18);
    ctx.fillStyle = "rgba(0, 0, 0, 0.72)";
    ctx.fillRect(lx, ly, w, 18);
    ctx.fillStyle = "#fff";
    ctx.fillText(text, lx + 4, ly + 13);
  };
  if (opts.grid !== false) {
    // On all four edges, so a label is near whatever is being measured.
    for (let x = 2 * GRID; x < vw; x += 2 * GRID)
      for (const y of [9, vh - 9]) label(String(x), x, y);
    for (let y = 2 * GRID; y < vh; y += 2 * GRID) for (const x of [0, vw]) label(String(y), x, y);
  }
  if (opts.boxes !== false) {
    if (camera) {
      const b = camera.box;
      ctx.strokeStyle = "#00e5ff";
      ctx.lineWidth = 3;
      ctx.setLineDash([10, 6]);
      ctx.strokeRect(b.x + 1.5, b.y + 1.5, b.width - 3, b.height - 3);
      ctx.setLineDash([]);
      const name = camera.zoom ? `zoom ${camera.zoom}, ` : camera.edit ? `${camera.edit}, ` : "";
      label(`${name}x${camera.scale}: what the video shows`, b.x + b.width / 2, b.y + 22);
    }
    // The spotlight the video shows then, in yellow like the cursor's ring.
    const spot = spotlightAt(edited.manifest.events, tSrc);
    if (spot) {
      ctx.strokeStyle = "#ffd400";
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 4]);
      ctx.strokeRect(spot.x + 1, spot.y + 1, spot.width - 2, spot.height - 2);
      ctx.setLineDash([]);
    }
    // Each callout's element, in orange like the arrows, named as edits name it.
    for (const c of callouts) {
      const b = c.box!;
      ctx.strokeStyle = "#ffb020";
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(b.x + 1, b.y + 1, b.width - 2, b.height - 2);
      ctx.setLineDash([]);
      label(
        c.callout ? `callout ${c.callout}` : (c.edit ?? "callout"),
        b.x + b.width / 2,
        b.y + b.height + 11,
      );
    }
    const { samples } = extractCursor(edited.manifest.events);
    if (samples.length) {
      const p = cursorAt(samples, tSrc);
      ctx.strokeStyle = "#ffd400";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 10, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
  const image = resolve(
    opts.out ?? join(dir, `frame-${source ? `ch${source.chapter}-` : ""}${opts.at}s.png`),
  );
  mkdirSync(dirname(image), { recursive: true });
  writeFileSync(image, canvas.toBuffer("image/png"));
  const snapshot = layout && snapshotAt(layout, tSrc);
  const covered = (b: PageBox) =>
    hidden.some(
      (r) =>
        b.x < r.x + r.width && b.x + b.width > r.x && b.y < r.y + r.height && b.y + b.height > r.y,
    );
  const visible = snapshot?.elements.filter((e) => !covered(e.box) && !(e.ink && covered(e.ink)));
  const elements = visible?.map((e) => {
    const { x, y, width, height } = e.ink ?? e.box;
    const several = visible.filter((o) => o.role === e.role && o.name === e.name).length > 1;
    return `${describeElement({ ...e, nth: several ? e.nth : undefined })} ${x},${y} ${width}x${height}`;
  });
  // Steps and overlay text may quote hidden values even without a layout log.
  // Keep timing and geometry, but omit free-form details while a mask is active.
  const masked = "[redacted]";
  const details = hidden.length
    ? {
        zooms: zooms.map(({ element: _element, ...z }) => z),
        spotlights: spotlights.map(({ element: _element, ...s }) => s),
        captions: captions.map((c) => ({ ...c, text: masked })),
        callouts: callouts.map(({ element: _element, ...c }) => ({ ...c, text: masked })),
        timeline: timeline.map((s) => ({ ...s, name: masked })),
        temporal: edited.temporal?.map(({ step, chapter, ...e }) => ({
          ...e,
          step: typeof step === "string" ? masked : step,
          chapter: typeof chapter === "string" ? masked : chapter,
        })),
      }
    : { zooms, captions, spotlights, callouts, timeline, temporal: edited.temporal };
  return {
    image,
    at: opts.at,
    page: { width: vw, height: vh },
    camera,
    ...(elements ? { elements } : {}),
    ...details,
  } satisfies FrameResult;
});

/** The box the spotlight lights at `tSrc`, from the events as edited: the last one turned on and not yet off. */
function spotlightAt(events: Edited["manifest"]["events"], tSrc: number): PageBox | null {
  let rect: PageBox | null = null;
  for (const e of [...events].sort((a, b) => a.t - b.t)) {
    if (e.t > tSrc) break;
    if (e.type === "spotlight") rect = e.rect;
  }
  return rect;
}
