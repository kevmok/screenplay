import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, renameSync } from "node:fs";
import { join, resolve, dirname, isAbsolute } from "node:path";
import { cpus } from "node:os";
import { pathToFileURL } from "node:url";
import { Worker as NodeWorker } from "node:worker_threads";
import { chromium } from "playwright";
import { Deferred, Effect, Layer, ManagedRuntime, Predicate, Queue, Stream } from "effect";
import * as Worker from "effect/workers/Worker";
import * as NodeWorkerPlatform from "@effect/platform-node/NodeWorker";
import type { RecordingManifest, ScenarioConfig, UserScenarioConfig, Point, RecordedEvent } from "../types.js";
import { deepMerge, resolveConfig, resolveCursorSize, resolveWindow } from "../config.js";
import { ensureChromium, resolveExecutablePath } from "../browser.js";
import { BrowserError, RenderError, messageOf, type FfmpegError } from "../errors.js";
import { Ffmpeg } from "../ffmpeg.js";
import { clamp, lerp, resolveEasing } from "../motion.js";
import { decodeManifest } from "../schema/manifest.js";
import { OVERLAY_FAMILY } from "./fonts.js";
import { distFile, fromSource, packageRoot } from "../paths.js";
import type { Box, CompositorSetup, CursorDraw, FrameInstruction } from "./draw.js";
import type { BackgroundSpec, NativeBatch, NativeReply, NativeWorkerInit } from "./native-worker.js";
import { paintBackground } from "./background.js";
import { nativeCanvas } from "./canvas.js";
import {
  buildTimeline, cameraBusyWindows, outToSource, sourceToOut, planCamera, makeCameraEvaluator, extractCursor, cursorAt,
  frameIndexAt, crossesCut, planKeyToasts, keyHudAt, type KeptRange,
} from "./plan.js";

export { nativeRendererError } from "./canvas.js";

export interface RenderOptions {
  /** Directory containing manifest.json and frames/. */
  recordingDir: string;
  /** Output file. Default <recordingDir>/output.<format>. */
  outFile?: string;
  /**
   * Overrides on top of the config stored in the manifest and the look saved by earlier renders.
   * Their look (frame, cursor, zoom, output...) is saved in the manifest for later renders.
   */
  config?: UserScenarioConfig;
  /** Drop the look saved by earlier renders and start again from the manifest's config. */
  resetLook?: boolean;
  /** Also write a tiled keyframe sheet next to the video. Default true. */
  contactSheet?: boolean;
  log?: (msg: string) => void;
  onProgress?: (done: number, total: number) => void;
}

export interface RenderResult {
  outFile: string;
  contactSheet?: string;
  durationMs: number;
  frames: number;
  /** Which renderer drew the frames. Skia is the only one now. */
  renderer: "native";
}

/** The font every overlay uses: the bundled Inter, then the system UI face if it is missing. */
const OVERLAY_FONT = `"${OVERLAY_FAMILY}", "Inter", "SF Pro Text", "SF Pro Display", -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", "Noto Sans", "DejaVu Sans", Arial, sans-serif`;

/** Fade lengths for overlays, ms. */
const CAPTION_IN = 180, CAPTION_OUT = 240, SPOT_FADE = 280, CARD_FADE = 600;

export interface RenderPlan {
  setup: CompositorSetup;
  instructions: FrameInstruction[];
  /** Output length in ms, title cards included. */
  outDuration: number;
  /** Sound cues, in output ms. */
  sounds: { at: number; file: string; volume: number }[];
}

/** Where the page and its window sit in the output. */
export function layout(cfg: ScenarioConfig, vw: number, vh: number): { content: Box; window: Box; bar: CompositorSetup["bar"] } {
  const { width: W, height: H } = cfg.output;
  const win = cfg.frame.fit === "fill" ? null : resolveWindow(cfg.frame.window);
  const pad = cfg.frame.fit === "fill" ? 0 : cfg.frame.padding;
  const barH = win ? Math.round(H * 0.04) : 0;
  const aspect = vw / vh;
  const availW = W - 2 * pad, availH = H - 2 * pad;
  let cw = availW, ch = availW / aspect;
  if (ch + barH > availH) { ch = availH - barH; cw = ch * aspect; }
  const wx = (W - cw) / 2, wy = (H - ch - barH) / 2;
  const window = { x: wx, y: wy, w: cw, h: ch + barH };
  const content = { x: wx, y: wy + barH, w: cw, h: ch };
  return { content, window, bar: win ? { height: barH, style: win.style, dark: win.dark, url: win.url } : null };
}

/** How long a caption stays up when the scenario does not say: long enough to read it. */
export function readingTime(text: string): number {
  const words = text.trim().split(/\s+/).length;
  return clamp(900 + words * 320, 1800, 8000);
}

/** "https://app.acme.dev/projects?x=1" -> "app.acme.dev/projects" */
export function displayUrl(url: string): string {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return url;
    const path = u.pathname === "/" ? "" : u.pathname.replace(/\/$/, "");
    return u.host.replace(/^www\./, "") + path;
  } catch {
    return url;
  }
}

/**
 * Plan every output frame up front: which source frame, where the camera and cursor are, and
 * every overlay. Pure, so it can be tested, and the workers that draw the frames can be stateless.
 */
export function planRender(manifest: RecordingManifest, cfg: ScenarioConfig): RenderPlan {
  const { width: W, height: H, fps } = cfg.output;
  const vw = manifest.viewport.width, vh = manifest.viewport.height;
  const cameraKeys = planCamera(manifest, cfg);
  // Cuts must not land inside a camera move, so the timeline is built knowing where they are.
  const { ranges, outDuration: bodyDuration } = buildTimeline(manifest, cfg, cameraBusyWindows(cameraKeys));
  const introMs = cfg.cards.intro ? cfg.cards.intro.duration ?? 2400 : 0;
  const outroMs = cfg.cards.outro ? cfg.cards.outro.duration ?? 2400 : 0;
  const outDuration = introMs + bodyDuration + outroMs;
  const totalFrames = Math.max(1, Math.ceil((outDuration / 1000) * fps));
  const camAt = makeCameraEvaluator(cameraKeys, vw, vh);
  const { samples, downs } = extractCursor(manifest.events);
  const keyToasts = planKeyToasts(manifest.events, cfg);
  const events = [...manifest.events].sort((a, b) => a.t - b.t);
  const urls = events.filter((e): e is Extract<RecordedEvent, { type: "url" }> => e.type === "url");
  const captions = planCaptions(events, ranges);
  const spots = planSpotlights(events);

  const { content, window, bar } = layout(cfg, vw, vh);
  const fill = cfg.frame.fit === "fill";
  // In fill mode the page is magnified until it covers the output; the camera then pans inside it.
  const baseScale = fill ? Math.max(W / content.w, H / content.h) : 1;
  const uiBase = content.w / vw;
  const toComp = (p: Point) => ({ x: content.x + p.x * uiBase, y: content.y + p.y * uiBase });
  // The camera may show the whole composition (padding and background) or, filling, only the page.
  const bounds = fill ? content : { x: 0, y: 0, w: W, h: H };

  const instructions: FrameInstruction[] = [];
  const cuts: boolean[] = [];
  let prevSrc = -1;
  let followOffset: Point = { x: 0, y: 0 };
  const k = 1 - Math.pow(0.001, 1 / fps / 0.35); // ~350ms time constant for follow easing
  for (let i = 0; i < totalFrames; i++) {
    const tAll = (i * 1000) / fps;
    const tBody = clamp(tAll - introMs, 0, bodyDuration);
    const tSrc = outToSource(ranges, tBody);
    const fi = frameIndexAt(manifest.frames, tSrc);
    const cam = camAt(tSrc);
    const s = cam.scale * baseScale;
    const cur = toComp(cursorAt(samples, tSrc));
    const target = toComp({ x: cam.cx, y: cam.cy });
    const cut = prevSrc >= 0 && crossesCut(ranges, prevSrc, tSrc);
    if (cut) followOffset = { x: 0, y: 0 };
    cuts.push(cut);
    const visW = W / s, visH = H / s;
    // Filling, the crop pans after the cursor, except while a manual zoom frames its target.
    if ((cam.follow && cam.scale > 1.01 && cfg.zoom.followCursor) || (fill && !cam.framed)) {
      const cx = target.x + followOffset.x, cy = target.y + followOffset.y;
      const inX = visW * 0.35, inY = visH * 0.35;
      let tx = followOffset.x, ty = followOffset.y;
      if (cur.x > cx + inX) tx += cur.x - (cx + inX);
      if (cur.x < cx - inX) tx -= cx - inX - cur.x;
      if (cur.y > cy + inY) ty += cur.y - (cy + inY);
      if (cur.y < cy - inY) ty -= cy - inY - cur.y;
      if (cam.framed) {
        // What the zoom fitted, inside its margin, stays in view: the pan stops where its edge
        // would leave the frame, and where it is wider than the frame the camera stays centred on it.
        const fit = cam.scale * (1 + 2 * cfg.zoom.margin);
        const slackX = Math.max(0, (visW - content.w / fit) / 2), slackY = Math.max(0, (visH - content.h / fit) / 2);
        tx = clamp(tx, -slackX, slackX);
        ty = clamp(ty, -slackY, slackY);
      }
      followOffset = { x: lerp(followOffset.x, tx, k), y: lerp(followOffset.y, ty, k) };
    } else {
      followOffset = { x: lerp(followOffset.x, 0, k), y: lerp(followOffset.y, 0, k) };
    }
    // Keep the visible window inside the bounds so no empty edges appear.
    const px = clampCentre(target.x + followOffset.x, visW, bounds.x, bounds.w);
    const py = clampCentre(target.y + followOffset.y, visH, bounds.y, bounds.h);
    prevSrc = tSrc;
    const toOut = (p: Point) => ({ x: W / 2 + (p.x - px) * s, y: H / 2 + (p.y - py) * s });
    const pressed = downs.some((d) => tSrc >= d.t && tSrc <= d.up);
    const ripples = cfg.cursor.clickRipple
      ? downs.filter((d) => tSrc >= d.t && tSrc - d.t < 450).map((d) => ({ ...toOut(toComp(d)), p: (tSrc - d.t) / 450 }))
      : [];
    const urlEv = lastAtOrBefore(urls, tSrc) ?? urls[0];
    const spot = spotlightAt(spots, tSrc);
    const cap = captionAt(captions, tBody);
    instructions.push({
      file: manifest.frames[fi].file,
      cam: { px, py, scale: s },
      cursor: cfg.cursor.enabled ? { ...toOut(cur), pressed, visible: samples.length > 0 } : null,
      ripples,
      uiScale: uiBase * baseScale * Math.sqrt(cam.scale),
      hud: keyHudAt(keyToasts, tSrc),
      url: urlEv ? displayUrl(urlEv.url) : undefined,
      spotlight: spot ? { ...rectToComp(spot.rect, toComp, uiBase), alpha: spot.alpha } : null,
      caption: cap,
      card: cardAt(cfg, tAll, introMs, bodyDuration, outroMs),
    });
  }
  if (cfg.output.motionBlur.enabled) addMotionBlur(instructions, cuts, cfg, introMs, bodyDuration);

  const sounds = events
    .filter((e): e is Extract<RecordedEvent, { type: "sound" }> => e.type === "sound")
    .flatMap((e) => {
      const at = sourceToOut(ranges, e.t);
      return at === null ? [] : [{ at: introMs + at, file: e.file, volume: e.volume ?? 1 }];
    });

  const setup: CompositorSetup = {
    width: W, height: H, content, window, bar,
    borderRadius: fill ? 0 : cfg.frame.borderRadius,
    uiBase,
    shadow: fill ? false : cfg.frame.shadow,
    cursor: { size: resolveCursorSize(cfg.cursor.size, H), style: cfg.cursor.style, color: cfg.cursor.color, clickScale: cfg.cursor.clickScale },
    keys: { fontSize: cfg.keys.fontSize * (H / 1080), position: cfg.keys.position, offset: cfg.keys.offset },
    captions: { ...cfg.captions, fontSize: cfg.captions.fontSize * (H / 1080) },
    font: OVERLAY_FONT,
  };
  return { setup, instructions, outDuration, sounds };
}

/** Centre of a window of size `vis` kept inside [lo, lo + size]. A window larger than the bounds centres on them. */
function clampCentre(c: number, vis: number, lo: number, size: number): number {
  if (vis >= size) return lo + size / 2;
  return clamp(c, lo + vis / 2, lo + size - vis / 2);
}

function lastAtOrBefore<T extends { t: number }>(list: T[], t: number): T | undefined {
  let found: T | undefined;
  for (const e of list) {
    if (e.t > t) break;
    found = e;
  }
  return found;
}

function rectToComp(r: { x: number; y: number; width: number; height: number }, toComp: (p: Point) => Point, k: number) {
  const p = toComp(r);
  return { x: p.x, y: p.y, w: r.width * k, h: r.height * k };
}

/** A caption's time on screen, in ms of the body of the video. */
interface CaptionSpan { start: number; end: number; text: string }

/**
 * Captions in video time: a hold and a reading time are time the viewer has to read, so a
 * time-lapse or a cut under a caption must not shorten it.
 */
function planCaptions(events: RecordedEvent[], ranges: KeptRange[]): CaptionSpan[] {
  const caps = events.flatMap((e) => {
    if (e.type !== "caption") return [];
    // One set before the recording starts comes up with its first frame; one after it ends never does.
    const at = ranges.length && e.t < ranges[0].srcStart ? 0 : sourceToOut(ranges, e.t);
    return at === null ? [] : [{ ...e, at }];
  });
  const out: CaptionSpan[] = [];
  caps.forEach((c, i) => {
    if (!c.text) return;
    const next = caps[i + 1];
    const end = Math.min(c.at + (c.hold ?? readingTime(c.text)), next ? next.at : Infinity);
    out.push({ start: c.at, end, text: c.text });
  });
  return out;
}

function captionAt(spans: CaptionSpan[], t: number): FrameInstruction["caption"] {
  for (let i = spans.length - 1; i >= 0; i--) {
    const c = spans[i];
    if (t < c.start || t > c.end + CAPTION_OUT) continue;
    const alpha = t < c.start + CAPTION_IN ? (t - c.start) / CAPTION_IN : t > c.end ? 1 - (t - c.end) / CAPTION_OUT : 1;
    return { text: c.text, alpha: clamp(alpha, 0, 1) };
  }
  return null;
}

interface SpotSpan { start: number; end: number; rect: { x: number; y: number; width: number; height: number }; from?: SpotSpan["rect"] }

function planSpotlights(events: RecordedEvent[]): SpotSpan[] {
  const out: SpotSpan[] = [];
  for (const e of events) {
    if (e.type !== "spotlight") continue;
    const prev = out[out.length - 1];
    const open = prev && prev.end === Infinity;
    if (open) prev.end = e.t;
    // A spotlight moving straight to another target glides there instead of fading out and in.
    if (e.rect) out.push({ start: e.t, end: Infinity, rect: e.rect, from: open ? prev.rect : undefined });
  }
  return out;
}

function spotlightAt(spans: SpotSpan[], t: number): { rect: SpotSpan["rect"]; alpha: number } | null {
  const ease = resolveEasing("smooth");
  for (let i = spans.length - 1; i >= 0; i--) {
    const s = spans[i];
    if (t < s.start) continue;
    const next = spans[i + 1];
    const handedOn = next && next.from && next.start === s.end;
    if (t > s.end + SPOT_FADE || (handedOn && t >= s.end)) continue;
    const p = clamp((t - s.start) / SPOT_FADE, 0, 1);
    const e = ease(p);
    const rect = s.from
      ? { x: lerp(s.from.x, s.rect.x, e), y: lerp(s.from.y, s.rect.y, e), width: lerp(s.from.width, s.rect.width, e), height: lerp(s.from.height, s.rect.height, e) }
      : s.rect;
    const alpha = t > s.end ? 1 - ease((t - s.end) / SPOT_FADE) : s.from ? 1 : e;
    return { rect, alpha };
  }
  return null;
}

function cardAt(cfg: ScenarioConfig, t: number, introMs: number, bodyMs: number, outroMs: number): FrameInstruction["card"] {
  const { intro, outro } = cfg.cards;
  if (intro && t < introMs) {
    const alpha = t < introMs - CARD_FADE ? 1 : (introMs - t) / CARD_FADE;
    return { title: intro.title, subtitle: intro.subtitle, alpha: clamp(alpha, 0, 1) };
  }
  if (outro && t > introMs + bodyMs) {
    const alpha = Math.min(1, (t - introMs - bodyMs) / Math.min(CARD_FADE, outroMs));
    return { title: outro.title, subtitle: outro.subtitle, alpha: clamp(alpha, 0, 1) };
  }
  return null;
}

/**
 * Give frames where the camera moves fast a set of sub-frame cameras to average, and frames
 * where only the cursor moves fast a short cursor trail. Sub-frames interpolate between this
 * frame and its neighbours, so a cut (a jump, not a move) is never blurred.
 */
function addMotionBlur(ins: FrameInstruction[], cuts: boolean[], cfg: ScenarioConfig, introMs: number, bodyMs: number) {
  const { samples: maxSamples, shutter } = cfg.output.motionBlur;
  const { width: W, height: H, fps } = cfg.output;
  const half = clamp(shutter, 0, 1) / 2;
  const camAt = (i: number, o: number) => {
    const a = ins[i];
    const b = o < 0 ? ins[i - 1] : ins[i + 1];
    if (!b) return { ...a.cam, cursor: a.cursor };
    const f = Math.abs(o);
    const cursor = a.cursor && b.cursor ? { ...a.cursor, x: lerp(a.cursor.x, b.cursor.x, f), y: lerp(a.cursor.y, b.cursor.y, f) } : a.cursor;
    // Scale interpolates in log space, like the camera itself.
    const scale = Math.exp(lerp(Math.log(a.cam.scale), Math.log(b.cam.scale), f));
    return { px: lerp(a.cam.px, b.cam.px, f), py: lerp(a.cam.py, b.cam.py, f), scale, cursor };
  };
  // How far, in output px, a point at the frame's edge travels while the shutter is open.
  const travel = (p: { px: number; py: number; scale: number }, q: { px: number; py: number; scale: number }) => {
    const pan = Math.hypot((q.px - p.px) * q.scale, (q.py - p.py) * q.scale);
    const zoom = Math.abs(Math.log(q.scale / p.scale)) * Math.hypot(W, H) / 2;
    return pan + zoom;
  };
  const blurred = ins.map((f, i) => {
    const t = (i * 1000) / fps;
    if (f.card && f.card.alpha >= 0.999) return f;
    if (t < introMs || t > introMs + bodyMs) return f;
    if (cuts[i] || cuts[i + 1]) return f;
    const a = camAt(i, -half), b = camAt(i, half);
    const move = travel(a, b);
    if (move > 2) {
      const n = clamp(Math.ceil(move / 1.5), 2, maxSamples);
      const subs = Array.from({ length: n }, (_, j) => camAt(i, -half + (2 * half * j) / (n - 1)));
      return { ...f, blur: subs.map((s) => ({ px: s.px, py: s.py, scale: s.scale, cursor: s.cursor as CursorDraw | null })) };
    }
    if (f.cursor && a.cursor && b.cursor) {
      const d = Math.hypot(b.cursor.x - a.cursor.x, b.cursor.y - a.cursor.y);
      if (d > 6) {
        const n = clamp(Math.ceil(d / 4), 2, maxSamples);
        const trail = Array.from({ length: n }, (_, j) => camAt(i, -half + (2 * half * j) / (n - 1)).cursor!).map((c) => ({ x: c.x, y: c.y }));
        return { ...f, cursor: { ...f.cursor, trail } };
      }
    }
    return f;
  });
  ins.splice(0, ins.length, ...blurred);
}

/** A BT.709-tagged stream, so players do not guess the colours. */
const COLOR = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];

/**
 * Render the final video: background frame, camera zoom, synthetic cursor, click ripples,
 * overlays, idle trimming. Deterministic and re-runnable with different looks.
 *
 * Interrupted or failed, it stops ffmpeg and the workers and leaves things as they were when it
 * stopped: the video ffmpeg had written so far, the scratch folder, and the look not saved.
 */
export const render = Effect.fn("render.render")(function* (
  opts: RenderOptions,
): Effect.fn.Return<RenderResult, RenderError | FfmpegError | BrowserError, Ffmpeg | Worker.WorkerPlatform> {
  const log = opts.log ?? (() => {});
  const dir = resolve(opts.recordingDir);
  const manifestPath = join(dir, "manifest.json");
  if (!existsSync(manifestPath)) return yield* new RenderError({ message: `No manifest.json in ${dir}`, recording: dir });
  const { manifest, dropped } = yield* readManifest(manifestPath, opts.resetLook);
  const saved = opts.resetLook ? undefined : manifest.renderConfig;
  if (saved) log("Using the look saved by earlier renders (renderConfig in manifest.json; --reset-look drops it)");
  const cfg: ScenarioConfig = resolveConfig(manifest.config, saved, opts.config);
  const { width: W, height: H, fps } = cfg.output;
  const outFile = resolve(opts.outFile ?? join(dir, `output.${cfg.output.format}`));
  mkdirSync(dirname(outFile), { recursive: true });
  if (!manifest.frames.length) {
    return yield* new RenderError({ message: "Recording has no frames. Did the scenario call startRecording() and do something visible?", recording: dir });
  }

  const plan = planRender(manifest, cfg);
  const totalFrames = plan.instructions.length;
  const workers = clamp(cfg.output.workers ?? Math.min(6, cpus().length - 2), 1, 16);
  yield* nativeCanvas;
  if (W % 2 || H % 2) return yield* new RenderError({ message: `Output size ${W}x${H} must be even in both directions for H.264/VP9.`, recording: dir });
  log(`Rendering ${totalFrames} frames at ${W}x${H}@${fps} (${(plan.outDuration / 1000).toFixed(1)}s) with ${workers} native worker${workers > 1 ? "s" : ""}`);

  const segDir = join(dir, ".segments");
  rmSync(segDir, { recursive: true, force: true });
  mkdirSync(segDir, { recursive: true });
  const isWebm = cfg.output.format === "webm";
  const faststart = isWebm ? [] : ["-movflags", "+faststart"];
  // Audio is mixed in afterwards with the picture copied, so with audio the picture goes to a scratch file first.
  const hasAudio = plan.sounds.length > 0 || !!cfg.audio.music;
  const picture = hasAudio ? join(segDir, `picture.${cfg.output.format}`) : outFile;
  const ffmpeg = yield* Ffmpeg;

  const start = Date.now();
  let done = 0;
  const report = () => opts.onProgress?.(done, totalFrames);
  const background = yield* nativeBackground(cfg, segDir);
  // One encoder using every core: the frames are already BT.709 YUV, so it only encodes.
  const quality = cfg.output.lossless
    ? isWebm ? ["-lossless", "1"] : ["-qp", "0"]
    : ["-crf", String(cfg.output.crf)];
  const encoder = isWebm
    ? ["-c:v", "libvpx-vp9", "-b:v", "0", ...quality, "-row-mt", "1", "-deadline", "good", "-cpu-used", "2"]
    : ["-c:v", "libx264", "-preset", "medium", ...quality, "-pix_fmt", "yuv420p"];
  const frames = nativeFrames(plan.instructions, { setup: plan.setup, framesDir: join(dir, "frames"), background }, workers).pipe(
    Stream.tap(() =>
      Effect.sync(() => {
        done++;
        if (done % 30 === 0) report();
      }),
    ),
  );
  yield* ffmpeg.run(
    ["-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", `${W}x${H}`, "-framerate", String(fps), "-i", "-", ...encoder, ...COLOR, "-r", String(fps), ...faststart, picture],
    frames,
  );
  report();
  if (hasAudio) yield* mixAudio(picture, outFile, plan, cfg, dir, log);
  rmSync(segDir, { recursive: true, force: true });
  const took = Date.now() - start;
  log(`Encoded ${totalFrames} frames in ${(took / 1000).toFixed(1)}s (${(totalFrames / (took / 1000)).toFixed(1)} fps) -> ${outFile}`);

  // Remember this look, so a later render without overrides still looks like this one.
  const look = deepMerge<UserScenarioConfig>(saved ?? {}, lookOf(opts.config));
  if (dropped || JSON.stringify(look) !== JSON.stringify(manifest.renderConfig ?? {})) {
    yield* saveLook(manifestPath, look);
    log(Object.keys(look).length ? `Saved the look in ${manifestPath}; later renders start from it` : `Dropped the saved look from ${manifestPath}`);
  }

  let contactSheet: string | undefined;
  if (opts.contactSheet !== false) {
    // Named after the video (output.mp4 -> output-keyframes.jpg), so a render to another file keeps
    // the earlier sheet.
    const sheet = `${outFile.replace(/\.[^./\\]+$/, "")}-keyframes.jpg`;
    const secs = plan.outDuration / 1000;
    const every = Math.max(1, Math.round(secs / 12));
    const tiles = Math.max(1, Math.ceil(secs / every));
    const cols = Math.min(4, tiles);
    contactSheet = yield* ffmpeg
      .run(["-i", outFile, "-vf", `fps=1/${every},scale=480:-1,tile=${cols}x${Math.ceil(tiles / cols)}`, "-frames:v", "1", "-q:v", "4", sheet])
      .pipe(
        Effect.as(sheet),
        // The video is done and good; a missing sheet is only a warning. A sheet at that path is
        // from an earlier render, not this video, so none is reported.
        Effect.catchTag("FfmpegError", (e) => Effect.sync(() => void log(`Keyframe sheet failed: ${e.message}`))),
      );
  }
  return { outFile, contactSheet, durationMs: plan.outDuration, frames: totalFrames, renderer: "native" };
});

/** What `render` needs: ffmpeg, and worker threads to draw in. */
export const RenderLayer = Layer.mergeAll(Ffmpeg.layer, NodeWorkerPlatform.layerPlatform);

let runtime: ManagedRuntime.ManagedRuntime<Layer.Success<typeof RenderLayer>, never> | undefined;

/** {@link render} as a Promise. It rejects with the `RenderError`, `FfmpegError` or `BrowserError`. */
export function renderRecording(opts: RenderOptions): Promise<RenderResult> {
  runtime ??= ManagedRuntime.make(RenderLayer);
  return runtime.runPromise(render(opts));
}

const readManifestJson = (file: string) =>
  Effect.try({
    try: (): unknown => JSON.parse(readFileSync(file, "utf8")),
    catch: (cause) => new RenderError({ message: `${file} is not valid JSON: ${messageOf(cause)}`, recording: dirname(file), cause }),
  });

/**
 * The manifest, checked: one that does not decode fails with a `RenderError` that names the key.
 * `withoutLook` drops the saved look first, so `--reset-look` gets past one that no longer decodes.
 */
const readManifest = (file: string, withoutLook = false) =>
  Effect.flatMap(readManifestJson(file), (json) => {
    const hadLook = Predicate.isObject(json) && json.renderConfig !== undefined;
    return Effect.map(decodeManifest(withoutLook ? dropLook(json) : json, file), (manifest) => ({ manifest, dropped: withoutLook && hadLook }));
  });

const dropLook = (json: unknown) => {
  if (Predicate.isObject(json)) delete (json as { renderConfig?: unknown }).renderConfig;
  return json;
};

/**
 * The background as the native workers should draw it. A CSS background they cannot draw
 * themselves is rasterised once in Chromium and handed over as an image.
 */
const nativeBackground = Effect.fnUntraced(function* (cfg: ScenarioConfig, segDir: string) {
  const bg = cfg.frame.background;
  if (typeof bg === "object") return { image: isAbsolute(bg.image) ? bg.image : resolve(bg.image), fit: bg.fit } satisfies BackgroundSpec;
  const { createCanvas } = yield* nativeCanvas;
  const probe = createCanvas(4, 4).getContext("2d");
  if (paintBackground(probe, bg, 4, 4)) return { css: bg } satisfies BackgroundSpec;
  const png = join(segDir, "background.png");
  yield* Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => {
            ensureChromium(cfg.browser);
            return chromium.launch({ headless: true, executablePath: resolveExecutablePath(cfg.browser) });
          },
          catch: (cause) => new BrowserError({ message: `Could not start Chromium to draw the background: ${messageOf(cause)}`, cause }),
        }),
        // Closing a browser that already went away has nothing left to close.
        (b) => Effect.promise(() => b.close().catch(() => {})),
      );
      yield* Effect.tryPromise({
        try: async () => {
          const page = await browser.newPage({ viewport: { width: cfg.output.width, height: cfg.output.height }, deviceScaleFactor: 1 });
          await page.setContent(`<!doctype html><html><body style="margin:0;width:100vw;height:100vh;background:${bg.replace(/"/g, "&quot;")}"></body></html>`);
          await page.screenshot({ path: png, type: "png" });
        },
        catch: (cause) => new BrowserError({ message: `Could not draw the background ${bg}: ${messageOf(cause)}`, cause }),
      });
    }),
  );
  return { image: png, fit: "cover" } satisfies BackgroundSpec;
});

/**
 * A render worker. Built, it is the script next to this file. Run from source through tsx (inside
 * this repo), the worker registers tsx itself first: a worker does not inherit the loader.
 */
function spawnWorker(init: NativeWorkerInit): NodeWorker {
  if (!fromSource) return new NodeWorker(distFile("compositor/native-worker.js"), { workerData: init });
  const target = pathToFileURL(join(packageRoot, "src/compositor/native-worker.ts")).href;
  const boot = `import("tsx/esm/api").then((m) => { m.register(); return import(${JSON.stringify(target)}); });`;
  return new NodeWorker(boot, { eval: true, workerData: init });
}

/** Frames per message to a worker: enough to amortise the round trip, few enough to share out a slow stretch. */
const BATCH = 4;

interface RenderWorker {
  worker: Worker.Worker<NativeReply, NativeBatch>;
  /** The batch it is drawing. A worker draws one at a time. */
  reply?: Deferred.Deferred<ArrayBuffer[], RenderError>;
}

/**
 * Every frame of the plan drawn in native workers, as YUV, in order. Workers take small batches
 * as they come free, so a slow stretch (motion blur) holds up only the worker drawing it, while
 * the others draw ahead. How far ahead is bounded, so only so many frames wait to be written.
 * The workers stop with the stream, however it ends.
 */
export const nativeFrames = (
  instructions: FrameInstruction[],
  init: NativeWorkerInit,
  workers: number,
): Stream.Stream<Uint8Array, RenderError, Worker.WorkerPlatform> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const batches: FrameInstruction[][] = [];
      for (let i = 0; i < instructions.length; i += BATCH) batches.push(instructions.slice(i, i + BATCH));
      const platform = yield* Worker.WorkerPlatform;
      const exitCodes = new Map<number, number>();
      const spawn = (id: number) => {
        const w = spawnWorker(init);
        w.on("exit", (code) => exitCodes.set(id, code));
        return w;
      };
      // The first worker to fail fails every batch, not only the one it was drawing.
      const failed = yield* Deferred.make<never, RenderError>();
      const idle = yield* Queue.unbounded<RenderWorker>();
      const size = Math.min(workers, batches.length);
      for (let id = 0; id < size; id++) {
        const worker = yield* platform.spawn<NativeReply, NativeBatch>(id).pipe(
          Effect.provideService(Worker.Spawner, spawn),
          Effect.mapError((e) => new RenderError({ message: `Could not start a render worker: ${e.message}`, cause: e })),
        );
        const slot: RenderWorker = { worker };
        yield* worker
          .run((m) => {
            const reply = slot.reply;
            slot.reply = undefined;
            if (!reply) return Effect.void;
            return "error" in m ? Deferred.fail(reply, new RenderError({ message: m.error })) : Deferred.succeed(reply, m.frames);
          })
          .pipe(
            Effect.catch((e) => {
              // A crash reports the error it threw; a worker that only exited reports its exit code.
              const cause = e.reason.cause;
              const code = exitCodes.get(id);
              const message = cause instanceof Error ? cause.message : code !== undefined ? `Render worker exited with code ${code}` : e.message;
              return Deferred.fail(failed, new RenderError({ message, cause: e }));
            }),
            Effect.forkScoped,
          );
        yield* Queue.offer(idle, slot);
      }
      const draw = (instructions: FrameInstruction[], batch: number) =>
        Effect.acquireUseRelease(
          Queue.take(idle),
          (slot) =>
            Effect.gen(function* () {
              const reply = Deferred.makeUnsafe<ArrayBuffer[], RenderError>();
              slot.reply = reply;
              yield* slot.worker
                .send({ batch, instructions })
                .pipe(Effect.mapError((e) => new RenderError({ message: `Could not reach a render worker: ${e.message}`, cause: e })));
              return yield* Deferred.await(reply);
            }),
          (slot) => Queue.offer(idle, slot),
        ).pipe(Effect.raceFirst(Deferred.await(failed)));
      return Stream.fromIterable(batches).pipe(
        // In order, and up to three batches per worker in flight: the ones waiting for a worker
        // keep every worker busy while the next batch to write is still being drawn.
        Stream.mapEffect(draw, { concurrency: Math.max(2, size * 3) }),
        Stream.flattenIterable,
        Stream.map((frame) => new Uint8Array(frame)),
      );
    }),
  );

/** Lay the music bed and sound cues under the video. The picture is copied, not re-encoded. */
const mixAudio = Effect.fnUntraced(function* (
  video: string,
  outFile: string,
  plan: RenderPlan,
  cfg: ScenarioConfig,
  dir: string,
  log: (m: string) => void,
): Effect.fn.Return<void, RenderError | FfmpegError, Ffmpeg> {
  const dur = plan.outDuration / 1000;
  const inputs: string[] = ["-i", video];
  const chains: string[] = [];
  const labels: string[] = [];
  let n = 1;
  const find = (file: string) => {
    for (const p of [isAbsolute(file) ? file : resolve(file), join(dir, file)]) if (existsSync(p)) return Effect.succeed(p);
    return Effect.fail(new RenderError({ message: `Sound file not found: ${file}`, recording: dir }));
  };
  if (cfg.audio.music) {
    inputs.push("-stream_loop", "-1", "-i", yield* find(cfg.audio.music));
    const fo = Math.min(cfg.audio.fadeOut / 1000, dur / 2);
    chains.push(`[${n}:a]atrim=0:${dur.toFixed(3)},volume=${cfg.audio.musicVolume},afade=t=in:d=${(cfg.audio.fadeIn / 1000).toFixed(3)},afade=t=out:st=${(dur - fo).toFixed(3)}:d=${fo.toFixed(3)}[m]`);
    labels.push("[m]");
    n++;
  }
  for (const s of plan.sounds) {
    inputs.push("-i", yield* find(s.file));
    const ms = Math.round(s.at);
    chains.push(`[${n}:a]volume=${s.volume},adelay=${ms}|${ms}[s${n}]`);
    labels.push(`[s${n}]`);
    n++;
  }
  const mix = labels.length > 1 ? `${labels.join("")}amix=inputs=${labels.length}:normalize=0:duration=longest[a]` : `${labels[0]}anull[a]`;
  const isWebm = cfg.output.format === "webm";
  yield* (yield* Ffmpeg).run([
    ...inputs, "-filter_complex", [...chains, mix].join(";"), "-map", "0:v", "-map", "[a]",
    "-c:v", "copy", "-c:a", isWebm ? "libopus" : "aac", "-b:a", "192k", "-t", dur.toFixed(3),
    ...(isWebm ? [] : ["-movflags", "+faststart"]), outFile,
  ]);
  log(`Mixed ${labels.length} audio track${labels.length > 1 ? "s" : ""} under the video`);
});

/** Config sections that change the rendered video. Capture settings (viewport, browser, motion...) are never saved as the look. */
const LOOK_KEYS = ["output", "frame", "cursor", "zoom", "idleTrim", "keys", "captions", "cards", "audio"] as const;

function lookOf(config: UserScenarioConfig | undefined): UserScenarioConfig {
  const picked: Record<string, unknown> = {};
  for (const key of LOOK_KEYS) {
    const section = config?.[key];
    if (section && Object.keys(section).length) picked[key] = section;
  }
  const look = picked as UserScenarioConfig;
  // A relative image is found from wherever render runs; saved absolute, a later render from elsewhere still finds it.
  const bg = look.frame?.background;
  if (typeof bg === "object" && bg.image && !isAbsolute(bg.image)) look.frame = { ...look.frame, background: { ...bg, image: resolve(bg.image) } };
  if (typeof look.audio?.music === "string" && !isAbsolute(look.audio.music)) look.audio = { ...look.audio, music: resolve(look.audio.music) };
  return look;
}

/** Re-read before writing so manifest edits made during the render survive, and rename so a crash never leaves half a manifest. */
const saveLook = (manifestPath: string, look: UserScenarioConfig) =>
  Effect.gen(function* () {
    // The look in the file is about to be replaced, so it need not decode.
    const json = dropLook(yield* readManifestJson(manifestPath));
    yield* decodeManifest(json, manifestPath);
    // Checked, but written back as read rather than as decoded, so keys this version does not know survive.
    const raw = json as RecordingManifest;
    const { version, createdAt, config, ...rest } = raw;
    // Next to `config`, where someone editing the manifest sees what overrides it.
    const next = Object.keys(look).length ? { version, createdAt, config, renderConfig: look, ...rest } : raw;
    writeFileSync(`${manifestPath}.tmp`, JSON.stringify(next, null, 2));
    renameSync(`${manifestPath}.tmp`, manifestPath);
  });

export type { KeptRange };
