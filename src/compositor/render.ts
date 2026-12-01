import { readFileSync, existsSync, mkdirSync, writeFileSync, rmSync, renameSync } from "node:fs";
import { join, resolve, dirname, isAbsolute } from "node:path";
import { cpus } from "node:os";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { chromium, type Browser } from "playwright";
import type { RecordingManifest, ScenarioConfig, UserScenarioConfig, Point, RecordedEvent } from "../types.js";
import { deepMerge, resolveConfig, resolveCursorSize, resolveWindow } from "../config.js";
import { ensureChromium, resolveExecutablePath } from "../browser.js";
import { spawnFfmpeg, runFfmpeg } from "../ffmpeg.js";
import { clamp, lerp, resolveEasing } from "../motion.js";
import { compositorHtml } from "./page.js";
import { OVERLAY_FAMILY, overlayFontFiles } from "./fonts.js";
import { distFile, fromSource, packageRoot } from "../paths.js";
import type { Box, CompositorSetup, CursorDraw, FrameInstruction } from "./draw.js";
import type { BackgroundSpec, NativeBatch, NativeWorkerInit } from "./native-worker.js";
import { paintBackground } from "./background.js";
import {
  buildTimeline, cameraBusyWindows, outToSource, sourceToOut, planCamera, makeCameraEvaluator, extractCursor, cursorAt,
  frameIndexAt, crossesCut, planKeyToasts, keyHudAt, type KeptRange,
} from "./plan.js";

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
  /** Which renderer drew the frames. */
  renderer: "native" | "chromium";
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
  const captions = planCaptions(events);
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
    if ((cam.follow && cam.scale > 1.01 && cfg.zoom.followCursor) || fill) {
      const cx = target.x + followOffset.x, cy = target.y + followOffset.y;
      const inX = visW * 0.35, inY = visH * 0.35;
      let tx = followOffset.x, ty = followOffset.y;
      if (cur.x > cx + inX) tx += cur.x - (cx + inX);
      if (cur.x < cx - inX) tx -= cx - inX - cur.x;
      if (cur.y > cy + inY) ty += cur.y - (cy + inY);
      if (cur.y < cy - inY) ty -= cy - inY - cur.y;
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
    const cap = captionAt(captions, tSrc);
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

interface CaptionSpan { start: number; end: number; text: string }

function planCaptions(events: RecordedEvent[]): CaptionSpan[] {
  const caps = events.filter((e): e is Extract<RecordedEvent, { type: "caption" }> => e.type === "caption");
  const out: CaptionSpan[] = [];
  caps.forEach((c, i) => {
    if (!c.text) return;
    const next = caps[i + 1];
    const end = Math.min(c.t + (c.hold ?? readingTime(c.text)), next ? next.t : Infinity);
    out.push({ start: c.t, end, text: c.text });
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

/**
 * Render the final video: background frame, camera zoom, synthetic cursor, click ripples,
 * overlays, idle trimming. Deterministic and re-runnable with different looks.
 */
export async function renderRecording(opts: RenderOptions): Promise<RenderResult> {
  const log = opts.log ?? (() => {});
  const dir = resolve(opts.recordingDir);
  const manifestPath = join(dir, "manifest.json");
  if (!existsSync(manifestPath)) throw new Error(`No manifest.json in ${dir}`);
  const manifest: RecordingManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const saved = opts.resetLook ? undefined : manifest.renderConfig;
  if (saved) log("Using the look saved by earlier renders (renderConfig in manifest.json; --reset-look drops it)");
  const cfg: ScenarioConfig = resolveConfig(manifest.config, saved, opts.config);
  const { width: W, height: H, fps } = cfg.output;
  const outFile = resolve(opts.outFile ?? join(dir, `output.${cfg.output.format}`));
  mkdirSync(dirname(outFile), { recursive: true });
  if (!manifest.frames.length) throw new Error("Recording has no frames. Did the scenario call startRecording() and do something visible?");

  const plan = planRender(manifest, cfg);
  const totalFrames = plan.instructions.length;
  const workers = clamp(cfg.output.workers ?? Math.min(6, cpus().length - 2), 1, 16);
  const renderer = await pickRenderer(cfg.output.renderer, log);
  if (renderer === "native" && (W % 2 || H % 2)) throw new Error(`Output size ${W}x${H} must be even in both directions for H.264/VP9.`);
  log(`Rendering ${totalFrames} frames at ${W}x${H}@${fps} (${(plan.outDuration / 1000).toFixed(1)}s) with ${workers} ${renderer} worker${workers > 1 ? "s" : ""}`);

  const segDir = join(dir, ".segments");
  rmSync(segDir, { recursive: true, force: true });
  mkdirSync(segDir, { recursive: true });
  const isWebm = cfg.output.format === "webm";
  const faststart = isWebm ? [] : ["-movflags", "+faststart"];
  // Audio is mixed in afterwards with the picture copied, so with audio the picture goes to a scratch file first.
  const hasAudio = plan.sounds.length > 0 || !!cfg.audio.music;
  const picture = hasAudio ? join(segDir, `picture.${cfg.output.format}`) : outFile;

  const start = Date.now();
  let done = 0;
  const report = () => opts.onProgress?.(done, totalFrames);
  if (renderer === "native") {
    const background = await nativeBackground(cfg, segDir);
    // One encoder using every core: the frames are already BT.709 YUV, so it only encodes, and the
    // stream is tagged so players do not guess the colours.
    const color = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"];
    const encoder = isWebm
      ? ["-c:v", "libvpx-vp9", "-b:v", "0", "-crf", String(cfg.output.crf), "-row-mt", "1", "-deadline", "good", "-cpu-used", "2"]
      : ["-c:v", "libx264", "-preset", "medium", "-crf", String(cfg.output.crf), "-pix_fmt", "yuv420p"];
    const ff = spawnFfmpeg([
      "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", `${W}x${H}`, "-framerate", String(fps), "-i", "-",
      ...encoder, ...color, "-r", String(fps), ...faststart, picture,
    ]);
    await renderNative(plan, { setup: plan.setup, framesDir: join(dir, "frames"), background }, workers, async (frame) => {
      await ff.write(frame);
      done++;
      if (done % 30 === 0) report();
    });
    await ff.end();
    await ff.done;
  } else {
    const perWorker = Math.ceil(totalFrames / workers);
    const chunks: [number, number][] = [];
    for (let s = 0; s < totalFrames; s += perWorker) chunks.push([s, Math.min(totalFrames, s + perWorker)]);
    const segFiles = chunks.map((_, idx) => join(segDir, `seg-${String(idx).padStart(3, "0")}.${cfg.output.format}`));
    const encoderArgs = isWebm
      ? ["-c:v", "libvpx-vp9", "-b:v", "0", "-crf", String(cfg.output.crf), "-row-mt", "1", "-threads", "2"]
      : ["-c:v", "libx264", "-preset", "medium", "-crf", String(cfg.output.crf), "-pix_fmt", "yuv420p", "-threads", "2"];
    ensureChromium(cfg.browser);
    const bg = cfg.frame.background;
    const page = {
      ...plan.setup,
      background: typeof bg === "string" ? bg : "#000",
      backgroundImage: typeof bg === "object" ? "/bg/" + encodeURIComponent(isAbsolute(bg.image) ? bg.image : resolve(bg.image)) : undefined,
      backgroundFit: typeof bg === "object" ? bg.fit : undefined,
    };
    const lossless = cfg.output.lossless;
    await Promise.all(chunks.map(async ([from, to], idx) => {
      const browser = await chromium.launch({ headless: true, executablePath: resolveExecutablePath(cfg.browser), args: ["--hide-scrollbars"] });
      try {
        const tab = await openCompositorPage(browser, dir, page);
        const ff = spawnFfmpeg(["-f", "image2pipe", "-vcodec", lossless ? "png" : "mjpeg", "-framerate", String(fps), "-i", "-", ...encoderArgs, "-r", String(fps), segFiles[idx]]);
        for (let i = from; i < to; i++) {
          const b64: string = await tab.evaluate(({ ins, lossless }) => (window as any).__render(ins, lossless), { ins: plan.instructions[i], lossless });
          await ff.write(Buffer.from(b64, "base64"));
          done++;
          if (done % 30 === 0) report();
        }
        await ff.end();
        await ff.done;
      } finally {
        await browser.close().catch(() => {});
      }
    }));
    if (segFiles.length === 1) {
      await runFfmpeg(["-i", segFiles[0], "-c", "copy", ...faststart, picture]);
    } else {
      const list = join(segDir, "list.txt");
      writeFileSync(list, segFiles.map((s) => `file '${s.replace(/'/g, "'\\''")}'`).join("\n"));
      await runFfmpeg(["-f", "concat", "-safe", "0", "-i", list, "-c", "copy", ...faststart, picture]);
    }
  }
  report();
  if (hasAudio) await mixAudio(picture, outFile, plan, cfg, dir, log);
  rmSync(segDir, { recursive: true, force: true });
  const took = Date.now() - start;
  log(`Encoded ${totalFrames} frames in ${(took / 1000).toFixed(1)}s (${(totalFrames / (took / 1000)).toFixed(1)} fps) -> ${outFile}`);

  // Remember this look, so a later render without overrides still looks like this one.
  const look = deepMerge<UserScenarioConfig>(saved ?? {}, lookOf(opts.config));
  if (JSON.stringify(look) !== JSON.stringify(manifest.renderConfig ?? {})) {
    saveLook(manifestPath, look);
    log(Object.keys(look).length ? `Saved the look in ${manifestPath}; later renders start from it` : `Dropped the saved look from ${manifestPath}`);
  }

  let contactSheet: string | undefined;
  if (opts.contactSheet !== false) {
    // Named after the video (output.mp4 -> output-keyframes.jpg), so a render to another file keeps
    // the earlier sheet.
    contactSheet = `${outFile.replace(/\.[^./\\]+$/, "")}-keyframes.jpg`;
    const secs = plan.outDuration / 1000;
    const every = Math.max(1, Math.round(secs / 12));
    const tiles = Math.max(1, Math.ceil(secs / every));
    const cols = Math.min(4, tiles);
    await runFfmpeg([
      "-i", outFile, "-vf", `fps=1/${every},scale=480:-1,tile=${cols}x${Math.ceil(tiles / cols)}`,
      "-frames:v", "1", "-q:v", "4", contactSheet,
    ]).catch((e) => {
      log(`Keyframe sheet failed: ${e.message}`);
      // A sheet at that path is from an earlier render, not this video.
      contactSheet = undefined;
    });
  }
  return { outFile, contactSheet, durationMs: plan.outDuration, frames: totalFrames, renderer };
}

let nativeAvailable: Promise<string | null> | undefined;

/** Null when the native canvas module loads here, otherwise why it does not. */
export function nativeRendererError(): Promise<string | null> {
  nativeAvailable ??= import("@napi-rs/canvas").then(
    (m) => {
      // Loading is not enough: the platform binary is fetched separately and can be missing.
      m.createCanvas(2, 2).getContext("2d").fillRect(0, 0, 1, 1);
      return null;
    },
    (e) => (e instanceof Error ? e.message : String(e)),
  ).catch((e) => (e instanceof Error ? e.message : String(e)));
  return nativeAvailable;
}

async function pickRenderer(want: ScenarioConfig["output"]["renderer"], log: (m: string) => void): Promise<"native" | "chromium"> {
  if (want === "chromium") return "chromium";
  const err = await nativeRendererError();
  if (!err) return "native";
  if (want === "native") throw new Error(`The native renderer is not available on this machine: ${err}`);
  log(`Native renderer unavailable (${err.split("\n")[0]}); rendering in Chromium instead`);
  return "chromium";
}

/**
 * The background as the native workers should draw it. A CSS background they cannot draw
 * themselves is rasterised once in Chromium and handed over as an image.
 */
async function nativeBackground(cfg: ScenarioConfig, segDir: string): Promise<BackgroundSpec> {
  const bg = cfg.frame.background;
  if (typeof bg === "object") return { image: isAbsolute(bg.image) ? bg.image : resolve(bg.image), fit: bg.fit };
  const { createCanvas } = await import("@napi-rs/canvas");
  const probe = createCanvas(4, 4).getContext("2d");
  if (paintBackground(probe, bg, 4, 4)) return { css: bg };
  const png = join(segDir, "background.png");
  ensureChromium(cfg.browser);
  const browser = await chromium.launch({ headless: true, executablePath: resolveExecutablePath(cfg.browser) });
  try {
    const page = await browser.newPage({ viewport: { width: cfg.output.width, height: cfg.output.height }, deviceScaleFactor: 1 });
    await page.setContent(`<!doctype html><html><body style="margin:0;width:100vw;height:100vh;background:${bg.replace(/"/g, "&quot;")}"></body></html>`);
    await page.screenshot({ path: png, type: "png" });
  } finally {
    await browser.close().catch(() => {});
  }
  return { image: png, fit: "cover" };
}

/**
 * A render worker. Built, it is the script next to this file. Run from source through tsx (inside
 * this repo), the worker registers tsx itself first: a worker does not inherit the loader.
 */
function spawnWorker(init: NativeWorkerInit): Worker {
  if (!fromSource) return new Worker(distFile("compositor/native-worker.js"), { workerData: init });
  const target = pathToFileURL(join(packageRoot, "src/compositor/native-worker.ts")).href;
  const boot = `import("tsx/esm/api").then((m) => { m.register(); return import(${JSON.stringify(target)}); });`;
  return new Worker(boot, { eval: true, workerData: init });
}

/**
 * Draw every frame in native workers and hand them to `write` in order. Workers take small
 * batches from a queue, so a slow stretch (motion blur) does not hold the others up, and only a
 * bounded number of frames is ever waiting to be written.
 */
async function renderNative(plan: RenderPlan, init: NativeWorkerInit, workers: number, write: (frame: Buffer) => Promise<void>) {
  const BATCH = 4;
  const batches: FrameInstruction[][] = [];
  for (let i = 0; i < plan.instructions.length; i += BATCH) batches.push(plan.instructions.slice(i, i + BATCH));
  const pool = Array.from({ length: Math.min(workers, batches.length) }, () => spawnWorker(init));
  const ready = new Map<number, ArrayBuffer[]>();
  let next = 0; // next batch to hand out
  let written = 0; // next batch to write
  let failed: Error | null = null;
  let wake: (() => void) | null = null;
  const poke = () => { const w = wake; wake = null; w?.(); };
  const maxAhead = pool.length * 3;

  const feed = (w: Worker) => {
    if (failed || next >= batches.length || next - written >= maxAhead) return false;
    const batch = next++;
    w.postMessage({ batch, instructions: batches[batch] } satisfies NativeBatch);
    return true;
  };
  const idle: Worker[] = [];
  for (const w of pool) {
    w.on("message", (m: { ready?: boolean; batch?: number; frames?: ArrayBuffer[]; error?: string }) => {
      if (m.error) { failed ??= new Error(m.error); poke(); return; }
      if (m.batch !== undefined && m.frames) { ready.set(m.batch, m.frames); poke(); }
      if (!feed(w)) idle.push(w);
    });
    w.on("error", (e) => { failed ??= e instanceof Error ? e : new Error(String(e)); poke(); });
    w.on("exit", (code) => { if (code !== 0) { failed ??= new Error(`Render worker exited with code ${code}`); poke(); } });
  }
  try {
    while (written < batches.length) {
      if (failed) throw failed;
      const frames = ready.get(written);
      if (!frames) { await new Promise<void>((r) => (wake = r)); continue; }
      ready.delete(written);
      written++;
      for (const f of frames) await write(Buffer.from(f));
      // Writing made room ahead: wake workers that stopped for lack of it.
      while (idle.length && feed(idle[0])) idle.shift();
    }
  } finally {
    await Promise.all(pool.map((w) => w.terminate()));
  }
}

/** Lay the music bed and sound cues under the video. The picture is copied, not re-encoded. */
async function mixAudio(video: string, outFile: string, plan: RenderPlan, cfg: ScenarioConfig, dir: string, log: (m: string) => void) {
  const dur = plan.outDuration / 1000;
  const inputs: string[] = ["-i", video];
  const chains: string[] = [];
  const labels: string[] = [];
  let n = 1;
  const find = (file: string) => {
    for (const p of [isAbsolute(file) ? file : resolve(file), join(dir, file)]) if (existsSync(p)) return p;
    throw new Error(`Sound file not found: ${file}`);
  };
  if (cfg.audio.music) {
    inputs.push("-stream_loop", "-1", "-i", find(cfg.audio.music));
    const fo = Math.min(cfg.audio.fadeOut / 1000, dur / 2);
    chains.push(`[${n}:a]atrim=0:${dur.toFixed(3)},volume=${cfg.audio.musicVolume},afade=t=in:d=${(cfg.audio.fadeIn / 1000).toFixed(3)},afade=t=out:st=${(dur - fo).toFixed(3)}:d=${fo.toFixed(3)}[m]`);
    labels.push("[m]");
    n++;
  }
  for (const s of plan.sounds) {
    inputs.push("-i", find(s.file));
    const ms = Math.round(s.at);
    chains.push(`[${n}:a]volume=${s.volume},adelay=${ms}|${ms}[s${n}]`);
    labels.push(`[s${n}]`);
    n++;
  }
  const mix = labels.length > 1 ? `${labels.join("")}amix=inputs=${labels.length}:normalize=0:duration=longest[a]` : `${labels[0]}anull[a]`;
  const isWebm = cfg.output.format === "webm";
  await runFfmpeg([
    ...inputs, "-filter_complex", [...chains, mix].join(";"), "-map", "0:v", "-map", "[a]",
    "-c:v", "copy", "-c:a", isWebm ? "libopus" : "aac", "-b:a", "192k", "-t", dur.toFixed(3),
    ...(isWebm ? [] : ["-movflags", "+faststart"]), outFile,
  ]);
  log(`Mixed ${labels.length} audio track${labels.length > 1 ? "s" : ""} under the video`);
}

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
function saveLook(manifestPath: string, look: UserScenarioConfig) {
  const manifest: RecordingManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  delete manifest.renderConfig;
  const { version, createdAt, config, ...rest } = manifest;
  // Next to `config`, where someone editing the manifest sees what overrides it.
  const next = Object.keys(look).length ? { version, createdAt, config, renderConfig: look, ...rest } : manifest;
  writeFileSync(`${manifestPath}.tmp`, JSON.stringify(next, null, 2));
  renameSync(`${manifestPath}.tmp`, manifestPath);
}

async function openCompositorPage(browser: Browser, dir: string, setup: Record<string, unknown>) {
  const framesDir = join(dir, "frames");
  const page = await browser.newPage({ viewport: { width: setup.width as number, height: setup.height as number }, deviceScaleFactor: 1 });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/frames/")) {
      const file = join(framesDir, url.pathname.slice("/frames/".length));
      return route.fulfill({ body: readFileSync(file), contentType: file.endsWith(".png") ? "image/png" : "image/jpeg" });
    }
    if (url.pathname === "/") return route.fulfill({ body: compositorHtml, contentType: "text/html" });
    if (url.pathname.startsWith("/bg/")) return route.fulfill({ body: readFileSync(decodeURIComponent(url.pathname.slice(4))) });
    const font = fonts.find((f) => url.pathname === `/fonts/${f.weight}`);
    if (font) return route.fulfill({ body: readFileSync(font.path), contentType: "font/woff2" });
    return route.abort();
  });
  const fonts = overlayFontFiles();
  await page.goto("http://screenplay.local/");
  // Canvas text only uses a web font once it has loaded; drawing first would fall back for good.
  await page.evaluate(async ({ family, weights }) => {
    for (const w of weights) {
      const face = new FontFace(family, `url(/fonts/${w})`, { weight: String(w) });
      document.fonts.add(await face.load());
    }
  }, { family: OVERLAY_FAMILY, weights: fonts.map((f) => f.weight) });
  await page.evaluate((c) => (window as any).__setup(c), setup);
  // Rasterise the CSS background (gradient or image) once and hand it to the canvas as a layer.
  await page.evaluate(() => (window as any).__showCanvas(false));
  if (setup.backgroundImage) await page.waitForLoadState("networkidle").catch(() => {});
  const cdp = await page.context().newCDPSession(page);
  const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
  await cdp.detach();
  await page.evaluate((d) => (window as any).__setBackground(d), "data:image/png;base64," + shot.data);
  await page.evaluate(() => (window as any).__showCanvas(true));
  return page;
}

export type { KeptRange };
