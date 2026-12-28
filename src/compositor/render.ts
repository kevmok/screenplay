import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  renameSync,
  statSync,
} from "node:fs";
import { basename, join, resolve, dirname, isAbsolute, relative } from "node:path";
import { cpus } from "node:os";
import { pathToFileURL } from "node:url";
import { Worker as NodeWorker } from "node:worker_threads";
import { chromium } from "playwright";
import { Deferred, Effect, Layer, ManagedRuntime, Predicate, Queue, Stream } from "effect";
import * as Worker from "effect/workers/Worker";
import * as NodeWorkerPlatform from "@effect/platform-node/NodeWorker";
import type {
  CalloutsConfig,
  RecordingManifest,
  ScenarioConfig,
  UserScenarioConfig,
  Point,
  RecordedEvent,
  OutputSpec,
} from "../types.js";
import { auditStage, openStage, prepareStage, stageIO } from "../stage/take.js";
import { stageFrames } from "../stage/compositor.js";
import { auditTake } from "../privacy/audit.js";
import { autoConfig, createScanner, scanUrl } from "../privacy/auto-pii.js";
import { resolvePreset } from "../presets.js";
import { rasterizeOverlayLayer, type OverlayLayerSpec } from "../plugins/abi.js";
import { defaultPluginRegistry, type PluginRegistry } from "../plugins/registry.js";
import {
  applyEdits,
  editManifest,
  introLength,
  temporalInfo,
  type CalloutInfo,
  type CaptionInfo,
  type Edited,
  type SpotlightInfo,
  type StepInfo,
  type Unedited,
  type ZoomInfo,
} from "./edits.js";
import { readLayoutLog, snapshotAt, type LayoutLog } from "../layout-log.js";
import {
  chapterEdits,
  editedChapters,
  openChapters,
  planChapters,
  saveTakeLook,
  seconds,
  singleTakeEditError,
  writeYoutubeChapters,
  type ChapteredPlan,
  type ChapteredTake,
  type ChapterStart,
  type YoutubeChapters,
} from "./chapters.js";
import {
  checkEncoder,
  COLOR,
  draftDrawing,
  draftEncoder,
  drawingKey,
  drawingOf,
  encodeGif,
  encodeWebp,
  formatBytes,
  formatOfFile,
  isExportFormat,
  isImage,
  sizeLimit,
  videoEncoder,
  type ExportFormat,
  type OutputFormat,
} from "./outputs.js";
import {
  captionCues,
  formatSubtitles,
  sidecarFile,
  subtitleFormatOfFile,
  subtitleFormats,
  type SubtitleFormat,
} from "./subtitles.js";
import {
  deepMerge,
  defaultConfig,
  mapPipPath,
  resolveClickSfx,
  resolveConfig,
  resolveCursorSize,
  resolveKeySfx,
  resolveCursorStyle,
  resolveDevice,
  resolveLogo,
  resolvePip,
  resolveProgressBar,
  resolveTilt,
  resolveVoiceover,
  resolveWindow,
  withCardLogosFrom,
  withLogoFrom,
  withThemeFontFrom,
  type ResolvedLogo,
} from "../config.js";
import { hasComposableCardFields } from "../brand/cards.js";
import {
  clampLogoToSafeZone,
  containBrandedLayout,
  findActiveSubjectBox,
  isReflowEnabled,
  safeZoneCaptionOffset,
  solveReflowFrame,
} from "../brand/reflow.js";
import { deviceLayout, deviceWarning } from "./device.js";
import { ensureChromium, resolveExecutablePath } from "../browser.js";
import { BrowserError, RenderError, messageOf, type FfmpegError } from "../errors.js";
import { contactSheet, sampleTile, type PixelTile } from "../contact-sheet.js";
import { Ffmpeg } from "../ffmpeg.js";
import { clamp, lerp, resolveEasing } from "../motion.js";
import { decodeManifest } from "../schema/manifest.js";
import { overlayFont, overlayFontFiles, themeFaces, type FontFace } from "./fonts.js";
import {
  applyLocaleConfig,
  findLocaleConfig,
  loadCatalog,
  localeDirection,
  localizeCards,
  localizeManifest,
  normalizeLocale,
} from "../i18n/catalog.js";
import { lintSubtitleCues } from "../i18n/subtitles-i18n.js";
import { CALLOUT_COLOR, checkTheme, labelLook, overlayText } from "./theme.js";
import { distFile, fromSource, packageRoot } from "../paths.js";
import type {
  Box,
  CompositorSetup,
  CursorDraw,
  CursorPackSetup,
  FrameInstruction,
  LogoSetup,
  OverlaySpriteSetup,
} from "./draw.js";
import type {
  BackgroundSpec,
  DrawStats,
  NativeBatch,
  NativeLook,
  NativeReply,
  NativeWorkerData,
} from "./native-worker.js";
import { paintBackground } from "./background.js";
import { resolveBackgroundPreset } from "./presets.js";
import {
  bloodRenderer,
  buildRenderPlanV1,
  drawStatsOf,
  noVideotoolbox,
  runBloodRender,
} from "./blood-bridge.js";
import { planRedactions, typingHidden } from "./redact.js";
import {
  calloutPlacer,
  calloutsAt,
  frameReader,
  overlayBoxes,
  pageView,
  planCallouts,
  type BusyGrid,
} from "./callouts.js";
import { collapseRepeats } from "./repeats.js";
import {
  applyLift,
  chapterLifts,
  liftFingerprint,
  liftTiltBias,
  materializeLifts,
  planLifts,
  withoutLifts,
} from "./lift.js";
import { addTilt } from "./tilt.js";
import {
  backgroundCachePath,
  CHUNK_CACHE_MIN_SECONDS,
  CHUNK_SECONDS,
  concatMp4Segments,
  fingerprintPath,
  fullTakeCachePath,
  isRenderCacheEnabled,
  outputCodecKey,
  partitionChunks,
  pruneRenderCache,
  renderCacheDir,
  restoreCacheFile,
  segmentCacheKey,
  segmentCachePath,
  storeCacheFile,
  touchCacheFile,
} from "./cache.js";
import { pipLayout, pipPath, preparePip, preparePipVideo } from "./pip.js";
import { menusAt, planMenus, withMenuPicks } from "./menus.js";
import { nativeCanvas } from "./canvas.js";
import {
  buildTimeline,
  cameraBusyWindows,
  cardEntrance,
  cursorPose,
  kineticWord,
  outToSource,
  sourceToOut,
  planCamera,
  makeCameraEvaluator,
  extractCursor,
  extractTouches,
  cursorAt,
  touchesAt,
  frameIndexAt,
  crossesCut,
  planSizeError,
  holdStill,
  planKeyToasts,
  keyHudAt,
  readingTime,
  touchAt,
  type KeptRange,
  type LoadingSpeedUp,
} from "./plan.js";
import {
  duckedVolume,
  linesToSpeak,
  planSpeech,
  speakLines,
  voiceoverCacheDir,
  type SpeechPlan,
  type VoiceClips,
} from "./voiceover.js";
import { planSfxEvents, writeSfxWav, type SfxEvent } from "./sfx.js";
import type { ChildProcessSpawner } from "effect/process";
import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";

// Keep the worker entry point (and its native canvas import) out of the main process.
function addStats(into: DrawStats, stats: DrawStats) {
  for (const key of Object.keys(stats) as (keyof DrawStats)[]) into[key] += stats[key];
}

export { readingTime };

export { nativeRendererError } from "./canvas.js";

export interface RenderOptions {
  /** Directory containing manifest.json and frames/. */
  recordingDir: string;
  /** Output file. Default <recordingDir>/output.<format>. Its extension picks the format. */
  outFile?: string;
  /**
   * More files to write from the same take, each with its own preset (built-in or plugin). With
   * neither this nor `outFile`, the config's `outputs` are written, or one `output.<format>`.
   */
  outputs?: ReadonlyArray<OutputSpec | { preset?: string; file?: string }>;
  /**
   * Overrides on top of the config stored in the manifest and the look saved by earlier renders.
   * Their look (frame, cursor, zoom, output...) is saved in the manifest for later renders.
   */
  config?: UserScenarioConfig;
  /** Drop the look saved by earlier renders and start again from the manifest's config. */
  resetLook?: boolean;
  /**
   * A quick look at the video instead of the video: half its size, at most 30 fps, no motion blur,
   * and the fastest encoding preset. One MP4, `<recordingDir>/draft.mp4` unless `outFile` or the one
   * output names it, so it never writes over the take's video; one output with a preset drafts
   * that preset's look. A draft never saves the look, `config` included.
   */
  draft?: boolean;
  /** Also write a tiled keyframe sheet next to the video. Default true. */
  contactSheet?: boolean;
  log?: (msg: string) => void;
  onProgress?: (done: number, total: number) => void;
  /** Source of the first unfinished frame in a failed output, after cuts and retiming. */
  onFailureFrame?: (file: string) => void;
  /** Filled in with where the render workers' time went. scripts/profile-render.mjs reads it. */
  profile?: DrawStats;
  /** Active BCP 47 locale for catalog localization, font/voiceover overrides, subtitles, and CPS linting. */
  locale?: string;
  /** Skip persisting `config` into `manifest.renderConfig` (used by `--locales` matrix fan-out). */
  noSaveLook?: boolean;
  /** Optional plugin module paths to load for this render. */
  plugins?: ReadonlyArray<string>;
  /** Optional PluginRegistry instance. Defaults to `defaultPluginRegistry`. */
  pluginRegistry?: PluginRegistry;
  /** Additional declarative/RGBA overlay layers pre-rasterized before frame rendering. */
  pluginOverlays?: ReadonlyArray<OverlayLayerSpec>;
  /** Named plugin frame chrome descriptor to apply. */
  framePlugin?: string;
  /** Named plugin cursor sprite pack to apply. */
  cursorPack?: string;
  /** Custom plugin exporter format name (e.g. from `--format <plugin-exporter>`). */
  extraFormat?: string;
}

/** One file a render wrote. */
export interface RenderedOutput {
  file: string;
  contactSheet?: string;
  preset?: string;
  format: OutputFormat | string;
  /** The file's own size and frame rate: a GIF's, once fitted under its size limit. */
  width: number;
  height: number;
  fps: number;
  bytes: number;
}

export interface RenderResult {
  /** The first output's file and keyframe sheet. */
  outFile: string;
  contactSheet?: string;
  durationMs: number;
  /** Frames drawn, over every output. Outputs that look the same share theirs. */
  frames: number;
  /**
   * Which renderer drew the frames: `screenplay-gpu` ("blood", default on macOS Apple Silicon), or
   * Skia ("native") when forced or when a look falls back to it.
   */
  renderer: "native" | "blood";
  /** Every file written, in the order asked for. */
  outputs: RenderedOutput[];
  /** Subtitle files written: each `-o x.vtt`, and those `output.subtitles` puts next to a video. */
  subtitles: SubtitleFile[];
  /** What a file could not keep to, such as a GIF still over its size limit. */
  warnings: string[];
  /** The take's zooms, numbered as `edits` name them, with the edits made. */
  zooms: ZoomInfo[];
  /** Timing edits, on the same unedited clock as the zoom list. */
  temporal?: Edited["temporal"];
  /** The take's captions, spotlights and callouts, numbered and timed like its zooms. */
  captions: CaptionInfo[];
  spotlights: SpotlightInfo[];
  callouts: CalloutInfo[];
  /** The take's steps, numbered and timed like its zooms. */
  timeline: StepInfo[];
  /** A take recorded in chapters: each chapter in the video, and where it starts. */
  chapters?: ChapterStart[];
  /** A take recorded in chapters: the YouTube chapter list written next to the first file, or why none was. */
  youtube?: YoutubeChapters;
}

/** A subtitle file a render wrote. */
export interface SubtitleFile {
  file: string;
  format: SubtitleFormat;
  /** Captions in it. */
  cues: number;
}

/** Fade lengths for overlays, ms. */
const CAPTION_IN = 180,
  CAPTION_OUT = 240,
  SPOT_FADE = 280,
  CARD_FADE = 600;

export interface RenderPlan {
  setup: CompositorSetup;
  instructions: FrameInstruction[];
  /** Output length in ms, title cards included. */
  outDuration: number;
  /** Sound cues in output ms. `speech` is a voiceover's length in ms. `startAt` skips seconds of an input clip. */
  sounds: { at: number; file: string; volume: number; speech?: number; startAt?: number }[];
  /** Synthesized click/keystroke SFX events in output ms, present only when enabled. */
  sfx?: SfxEvent[];
  /** The loading spans the look plays faster. */
  loading: LoadingSpeedUp[];
}

/** Where the page and its window, or its device, sit in the output. */
export function layout(
  cfg: ScenarioConfig,
  vw: number,
  vh: number,
): { content: Box; window: Box; bar: CompositorSetup["bar"]; device: CompositorSetup["device"] } {
  const { width: W, height: H } = cfg.output;
  // A device replaces the window. Its body is the "window"; the page is on its screen.
  const look = resolveDevice(cfg.frame);
  if (look) {
    const device = deviceLayout(look, W, H, cfg.frame.padding, vw, vh, cfg.frame.shadow);
    return { content: device.page, window: device.body, bar: null, device };
  }
  const reflowActive = isReflowEnabled(cfg);
  const win = cfg.frame.fit === "fill" && !reflowActive ? null : resolveWindow(cfg.frame.window);
  const pad = cfg.frame.fit === "fill" && !reflowActive ? 0 : cfg.frame.padding;
  const barH = win ? Math.round(H * 0.04) : 0;
  if (reflowActive) {
    const contained = containBrandedLayout(W, H, vw, vh, pad, cfg.frame.safeZone ?? "none", barH);
    return {
      content: contained.content,
      window: contained.window,
      bar: win ? { height: barH, style: win.style, dark: win.dark, url: win.url } : null,
      device: null,
    };
  }
  const aspect = vw / vh;
  const availW = W - 2 * pad,
    availH = H - 2 * pad;
  let cw = availW,
    ch = availW / aspect;
  if (ch + barH > availH) {
    ch = availH - barH;
    cw = ch * aspect;
  }
  const wx = (W - cw) / 2,
    wy = (H - ch - barH) / 2;
  const window = { x: wx, y: wy, w: cw, h: ch + barH };
  const content = { x: wx, y: wy + barH, w: cw, h: ch };
  return {
    content,
    window,
    bar: win ? { height: barH, style: win.style, dark: win.dark, url: win.url } : null,
    device: null,
  };
}

/** PNG IHDR and JPEG start-of-frame headers. Other formats use Skia. */
export function logoDimensions(bytes: Buffer): { width: number; height: number } | undefined {
  if (
    bytes.length >= 24 &&
    bytes.toString("hex", 0, 8) === "89504e470d0a1a0a" &&
    bytes.toString("ascii", 12, 16) === "IHDR"
  )
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (bytes[0] !== 255 || bytes[1] !== 216) return;
  let i = 2;
  while (i < bytes.length && bytes[i] === 255) {
    while (bytes[i] === 255) i++;
    const marker = bytes[i++];
    if (marker === 218 || marker === 217 || i + 2 > bytes.length) return;
    if (marker === 1 || (marker >= 208 && marker <= 215)) continue;
    const size = bytes.readUInt16BE(i);
    if (size < 2 || i + size > bytes.length) return;
    if (marker >= 192 && marker <= 207 && ![196, 200, 204].includes(marker) && size >= 8)
      return { height: bytes.readUInt16BE(i + 3), width: bytes.readUInt16BE(i + 5) };
    i += size;
  }
}

export const setupLogo = Effect.fnUntraced(function* (
  plan: RenderPlan,
  cfg: ScenarioConfig,
  dir: string,
) {
  const logo = resolveLogo(cfg.frame.logo);
  let logoPath: string | undefined;
  let im: { width: number; height: number } | undefined;
  if (logo) {
    const candidates = isAbsolute(logo.path)
      ? [logo.path]
      : [resolve(logo.path), join(dir, logo.path)];
    logoPath = candidates.find((p) => existsSync(p));
    if (!logoPath) {
      return yield* new RenderError({
        message: `Logo file not found: ${logo.path}`,
        recording: dir,
      });
    }

    const bytes = yield* Effect.try({
      try: () => readFileSync(logoPath!),
      catch: (cause) =>
        new RenderError({
          message: `Could not read logo image ${logoPath}: ${messageOf(cause)}`,
          recording: dir,
          cause,
        }),
    });
    im = logoDimensions(bytes);
    if (!im) {
      const skia = yield* nativeCanvas;
      const img = new skia.Image();
      img.src = bytes;
      im = img;
    }
    if (!(im.width > 0 && im.height > 0)) {
      return yield* new RenderError({
        message: `Could not decode logo image ${logoPath}`,
        recording: dir,
      });
    }
  }
  const { width: W, height: H } = cfg.output;
  let logoSetup: LogoSetup | undefined;
  if (logo && logoPath && im) {
    const raw = logoLayout(logo, logoPath, im.width, im.height, W, H, plan.setup.uiBase);
    const clamped = clampLogoToSafeZone(raw, W, H, cfg.frame.safeZone);
    logoSetup = { ...raw, x: clamped.x, y: clamped.y };
  }
  const cardLogoPaths: Record<string, string> = {};
  for (const card of [cfg.cards.intro, cfg.cards.outro]) {
    if (!card || !card.logo) continue;
    const cardCandidates = isAbsolute(card.logo)
      ? [card.logo]
      : [resolve(card.logo), join(dir, card.logo)];
    const found = cardCandidates.find((p) => existsSync(p));
    if (!found) {
      return yield* new RenderError({
        message: `Card logo file not found: ${card.logo}`,
        recording: dir,
      });
    }
    cardLogoPaths[card.logo] = found;
  }
  plan.setup = {
    ...plan.setup,
    ...(logoSetup ? { logo: logoSetup } : {}),
    ...(Object.keys(cardLogoPaths).length ? { cardLogos: cardLogoPaths } : {}),
  };
});

/** Size and position a resolved corner logo from its natural image dimensions. */
export function logoLayout(
  logo: ResolvedLogo,
  absPath: string,
  naturalWidth: number,
  naturalHeight: number,
  outputWidth: number,
  outputHeight: number,
  uiBase: number,
): LogoSetup {
  const aspect = naturalWidth / naturalHeight;
  const h = logo.height * uiBase;
  const w = h * aspect;
  const m = logo.margin * uiBase;
  return {
    path: absPath,
    x: logo.position.endsWith("left") ? m : outputWidth - m - w,
    y: logo.position.startsWith("top") ? m : outputHeight - m - h,
    w,
    h,
    opacity: logo.opacity,
  };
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

/** Shared by the compositor and frame inspection, including pauses for cached speech. */
export function playback(
  edited: Pick<Edited, "manifest" | "timing">,
  cfg: ScenarioConfig,
  layoutLog: LayoutLog | null,
  voice: VoiceClips | null,
): {
  cameraKeys: ReturnType<typeof planCamera>;
  loading: LoadingSpeedUp[];
  events: RecordedEvent[];
  vo: ReturnType<typeof resolveVoiceover>;
  speech: SpeechPlan | null;
  ranges: KeptRange[];
  bodyDuration: number;
  introMs: number;
  outroMs: number;
  outDuration: number;
} {
  const { manifest } = edited;
  const cameraKeys = planCamera(manifest, cfg, layoutLog);
  // Cuts must not land inside a camera move, so the timeline is built knowing where they are.
  const timeline = edited.timing ?? buildTimeline(manifest, cfg, cameraBusyWindows(cameraKeys));
  const { loading } = timeline;
  const events = [...manifest.events].sort((a, b) => a.t - b.t);
  // The voiceover holds the video still where a line needs longer than the take gave it.
  const vo = voice && resolveVoiceover(cfg.voiceover);
  // A hold only has to miss the camera's moves themselves, not the margin a cut keeps round them.
  const speech = vo
    ? planSpeech(
        events,
        timeline.ranges,
        timeline.outDuration,
        vo,
        voice,
        cameraBusyWindows(cameraKeys, 0),
      )
    : null;
  const held = speech
    ? holdStill(timeline.ranges, speech.holds)
    : { ranges: timeline.ranges, added: 0 };
  const ranges = held.ranges;
  const bodyDuration = timeline.outDuration + held.added;
  const introMs = introLength(cfg);
  const outroMs = cfg.cards.outro ? (cfg.cards.outro.duration ?? 2400) : 0;
  const outDuration = introMs + bodyDuration + outroMs;
  return {
    cameraKeys,
    loading,
    events,
    vo,
    speech,
    ranges,
    bodyDuration,
    introMs,
    outroMs,
    outDuration,
  };
}

/** Render and preview share a single frame budget, including crossfades between chapters. */
export function planTake(
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  layout: LayoutLog | null,
  clips: VoiceClips | null,
  chaptered?: ChapteredTake,
  framesOf?: (
    relativeDir: string,
    m: RecordingManifest,
  ) => ((file: string) => BusyGrid | null) | null,
  locale?: string,
  sourceTimes?: number[],
) {
  return Effect.try({
    try: (): RenderPlan | ChapteredPlan => {
      if (!chaptered)
        return planRender(
          manifest,
          cfg,
          layout,
          clips,
          undefined,
          layout ? framesOf?.("", manifest) : null,
          0,
          locale,
          sourceTimes,
        );
      const fade =
        cfg.chapters.transition === "fade"
          ? Math.max(1, Math.round(((cfg.chapters.duration ?? 500) / 1000) * cfg.output.fps))
          : 0;
      let reserved = fade * (chaptered.chapters.length - 1);
      return planChapters(chaptered, withoutLifts(cfg), (m, c, unedited, ch) => {
        const plan = planRender(
          m,
          c,
          ch.layout,
          clips,
          chapterLifts(chaptered, cfg, ch.index, unedited),
          ch.layout ? framesOf?.(ch.rel, m) : null,
          reserved,
          locale,
        );
        reserved += plan.instructions.length;
        return plan;
      });
    },
    catch: (cause) =>
      cause instanceof RenderError ? cause : new RenderError({ message: messageOf(cause), cause }),
  });
}

/**
 * Plan every output frame up front: which source frame, where the camera and cursor are, and
 * every overlay. Pure, so it can be tested, and the workers that draw the frames can be stateless.
 * `voice` is the voiceover's clip for each line; without it, a look with `voiceover` on plans as
 * if it were off. `unedited` is the clock the look's redaction boxes are timed on: `recorded`
 * with `cfg`, unless `recorded` is a chapter whose edits are already made. `readFrame` measures
 * how busy a source frame is, for a callout's label to keep off what the layout log doesn't name.
 */
export function planRender(
  recorded: RecordingManifest,
  cfg: ScenarioConfig,
  layoutLog: LayoutLog | null = null,
  voice: VoiceClips | null = null,
  unedited: Unedited = { manifest: recorded, cfg },
  readFrame: ((file: string) => BusyGrid | null) | null = null,
  reservedFrames = 0,
  locale?: string,
  sourceTimes?: number[],
): RenderPlan {
  // Chapter edits are resolved before chapter cards are inserted. Keep their original clock.
  const edited =
    recorded !== unedited.manifest && temporalInfo(unedited.cfg).length
      ? editManifest(unedited.manifest, withoutLifts(unedited.cfg), layoutLog)
      : editManifest(recorded, withoutLifts(cfg), layoutLog);
  // render checks the edits before it plans, so this is for callers that don't.
  if ("error" in edited) throw new RenderError({ message: edited.error });
  const manifest = edited.manifest;
  const { width: W, height: H, fps } = cfg.output;
  const vw = manifest.viewport.width,
    vh = manifest.viewport.height;
  const {
    cameraKeys,
    loading,
    events,
    vo,
    speech,
    ranges,
    bodyDuration,
    introMs,
    outroMs,
    outDuration,
  } = playback(edited, cfg, layoutLog, voice);
  const sizeError = planSizeError(outDuration, fps, reservedFrames);
  if (sizeError) throw new RenderError({ message: sizeError });
  const totalFrames = Math.max(1, Math.ceil((outDuration / 1000) * fps));
  const camAt = makeCameraEvaluator(cameraKeys, vw, vh);
  const { samples, downs } = extractCursor(manifest.events);
  const touchTracks = extractTouches(manifest.events);
  // Typing stays off the overlay while the take or a box redacted anything, the boxes timed as planRedactions times them.
  // A pick from an app's menu bar is a label among the key overlay's pills.
  const keyToasts = withMenuPicks(
    planKeyToasts(manifest.events, cfg, typingHidden(unedited.manifest, unedited.cfg, layoutLog)),
    events,
  );
  const menuSpans = planMenus(events);
  const urls = events.filter((e): e is Extract<RecordedEvent, { type: "url" }> => e.type === "url");
  const auto = autoConfig(cfg);
  if (auto && auto.mode !== "warn") {
    const { scan } = createScanner(auto);
    for (const [i, e] of urls.entries())
      if (scanUrl(e.url, scan).length) urls[i] = { ...e, url: "[redacted]" };
  }
  const captions = planCaptions(events, ranges, speech);
  const spots = planSpotlights(events);
  const redactions = planRedactions(unedited.manifest, unedited.cfg, layoutLog);
  const lifts = planLifts(events, unedited, layoutLog);
  const callouts = planCallouts(events, cfg);
  // Off, the callouts are planned away; the look still sizes them, for a chaptered plan's setup.
  const calloutLook = cfg.callouts || (defaultConfig.callouts as CalloutsConfig);
  const calloutFont = calloutLook.fontSize * (H / 1080);
  const calloutMaxW = W * 0.32;
  const placeCallouts = calloutPlacer(W, H, calloutFont, calloutMaxW);
  const overlayLook = {
    captions: {
      ...cfg.captions,
      fontSize: cfg.captions.fontSize * (H / 1080),
      offset: safeZoneCaptionOffset(cfg.frame.safeZone, cfg.captions.position, cfg.captions.offset),
    },
    keys: {
      fontSize: cfg.keys.fontSize * (H / 1080),
      position: cfg.keys.position,
      offset: cfg.keys.offset,
    },
  };

  const { content, window, bar, device } = layout(cfg, vw, vh);
  const reflowActive = !device && isReflowEnabled(cfg);
  const fill = cfg.frame.fit === "fill" && !reflowActive;
  const cursorStyle = resolveCursorStyle(cfg.cursor.style, manifest.viewport);
  // In fill mode the page is magnified until it covers the output; the camera then pans inside it.
  const baseScale = fill ? Math.max(W / content.w, H / content.h) : 1;
  const uiBase = content.w / vw;
  const toComp = (p: Point) => ({ x: content.x + p.x * uiBase, y: content.y + p.y * uiBase });
  // The camera may show the whole composition (padding and background) or, filling, only the page.
  // On a device it shows only the page, on the screen, so a zoom never moves the body.
  const bounds = fill || device ? content : { x: 0, y: 0, w: W, h: H };
  // Where the camera's view is drawn: the whole output, or the page's box on the device's screen.
  const view = device ? content : { x: 0, y: 0, w: W, h: H };
  const progressBar = resolveProgressBar(cfg.chapters.progressBar, cfg.theme);

  const instructions: FrameInstruction[] = [];
  const cuts: boolean[] = [];
  // A touch shows only around a tap, where the finger came down, and fades between taps.
  const touchCursor = (t: number, toOut: (p: Point) => Point): CursorDraw => {
    const touch = touchAt(samples, downs, t);
    return touch
      ? { ...toOut(toComp(touch)), pressed: touch.pressed, visible: true, alpha: touch.alpha }
      : { x: 0, y: 0, pressed: false, visible: false };
  };
  let prevSrc = -1;
  let followOffset: Point = { x: 0, y: 0 };
  const followRate = 1 - Math.pow(0.001, 1 / fps / 0.35); // ~350ms time constant for follow easing
  for (let i = 0; i < totalFrames; i++) {
    const tAll = (i * 1000) / fps;
    const tBody = clamp(tAll - introMs, 0, bodyDuration);
    const tSrc = outToSource(ranges, tBody);
    sourceTimes?.push(tSrc);
    const fi = frameIndexAt(manifest.frames, tSrc);
    const cam = camAt(tSrc);
    const s = cam.scale * baseScale;
    const cur = toComp(cursorAt(samples, tSrc));
    const target = toComp({ x: cam.cx, y: cam.cy });
    const cut = prevSrc >= 0 && crossesCut(ranges, prevSrc, tSrc);
    if (cut) followOffset = { x: 0, y: 0 };
    // A held source moment must not continue a pan or blur into its neighbours.
    const frozen =
      !!edited.timing && tSrc === prevSrc && tAll >= introMs && tAll <= introMs + bodyDuration;
    const k = frozen ? 0 : followRate;
    cuts.push(cut || frozen);
    const visW = view.w / s,
      visH = view.h / s;
    // Filling, the crop pans after the cursor, except while a zoom frames its target.
    if ((cam.follow && cam.scale > 1.01 && cfg.zoom.followCursor) || (fill && !cam.framed)) {
      const cx = target.x + followOffset.x,
        cy = target.y + followOffset.y;
      const inX = visW * 0.35,
        inY = visH * 0.35;
      let tx = followOffset.x,
        ty = followOffset.y;
      if (cur.x > cx + inX) tx += cur.x - (cx + inX);
      if (cur.x < cx - inX) tx -= cx - inX - cur.x;
      if (cur.y > cy + inY) ty += cur.y - (cy + inY);
      if (cur.y < cy - inY) ty -= cy - inY - cur.y;
      if (cam.framed) {
        // What the zoom fitted, inside its margin, stays in view: the pan stops where its edge
        // would leave the frame, and where it is wider than the frame the camera stays centred on it.
        const fit = cam.scale * (1 + 2 * cfg.zoom.margin);
        const slackX = Math.max(0, (visW - content.w / fit) / 2),
          slackY = Math.max(0, (visH - content.h / fit) / 2);
        tx = clamp(tx, -slackX, slackX);
        ty = clamp(ty, -slackY, slackY);
      }
      followOffset = { x: lerp(followOffset.x, tx, k), y: lerp(followOffset.y, ty, k) };
    } else {
      followOffset = { x: lerp(followOffset.x, 0, k), y: lerp(followOffset.y, 0, k) };
    }
    // Keep the visible window inside the bounds so no empty edges appear.
    let px = clampCentre(target.x + followOffset.x, visW, bounds.x, bounds.w);
    let py = clampCentre(target.y + followOffset.y, visH, bounds.y, bounds.h);
    let effScale = s;
    if (reflowActive) {
      const vpCursor = cursorAt(samples, tSrc);
      const subjectBox = findActiveSubjectBox(events, layoutLog, tSrc, vpCursor);
      const reflow = solveReflowFrame({
        mode: cfg.frame.reflow ?? "auto",
        safeZone: cfg.frame.safeZone ?? "none",
        outputWidth: W,
        outputHeight: H,
        viewportWidth: vw,
        viewportHeight: vh,
        content,
        subjectBox,
        focusPoint: vpCursor,
        framed: cam.framed,
        cameraScale: cam.scale,
      });
      px = reflow.cam.px;
      py = reflow.cam.py;
      effScale = reflow.cam.scale;
    }
    prevSrc = tSrc;
    const toOut = (p: Point) => ({
      x: view.x + view.w / 2 + (p.x - px) * effScale,
      y: view.y + view.h / 2 + (p.y - py) * effScale,
    });
    const pressed = downs.some((d) => tSrc >= d.t && tSrc <= d.up);
    const ripples = cfg.cursor.clickRipple
      ? downs
          .filter((d) => tSrc >= d.t && tSrc - d.t < 450)
          .map((d) => ({ ...toOut(toComp(d)), p: (tSrc - d.t) / 450 }))
      : [];
    const activeTouches =
      cfg.cursor.enabled && touchTracks.length
        ? touchesAt(touchTracks, tSrc, cfg.cursor.clickRipple).map((touch) => ({
            id: touch.id,
            ...toOut(toComp(touch)),
            pressed: touch.pressed,
            alpha: touch.alpha,
            ...(touch.trail.length ? { trail: touch.trail.map((tp) => toOut(toComp(tp))) } : {}),
            ...(touch.ripple !== null ? { ripple: touch.ripple } : {}),
          }))
        : [];
    const urlEv = lastAtOrBefore(urls, tSrc) ?? urls[0];
    const spot = spotlightAt(spots, tSrc);
    const cap = captionAt(captions, tBody, cfg.captions.style === "kinetic");
    const hud = keyHudAt(keyToasts, tSrc);
    const menus = menuSpans.length
      ? menusAt(
          menuSpans,
          samples,
          cursorAt(samples, tSrc),
          tSrc,
          manifest.viewport,
          cfg.keys.platform,
          toComp,
          uiBase,
        )
      : [];
    // A redaction hides what the source frame shows, so it follows the frame's own time.
    const frameT = manifest.frames[fi].t;
    const hide = redactions.at(frameT, tSrc).map((r) => ({
      ...rectToComp(r, toComp, uiBase),
      style: r.style,
      amount: r.amount * uiBase,
    }));
    const shownCallouts = calloutsAt(callouts, frameT, tSrc).map((c) => {
      const box = rectToComp(c.rect, toComp, uiBase);
      const a = toOut(box),
        b = toOut({ x: box.x + box.w, y: box.y + box.h });
      return { ...c, box: { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y } };
    });
    const placed = shownCallouts.length
      ? placeCallouts(shownCallouts, {
          overlays: overlayBoxes(cap, hud, overlayLook, W, H),
          // The page as this frame shows it: the snapshot read by then, and the frame itself.
          ...(layoutLog
            ? {
                page: () =>
                  pageView(
                    snapshotAt(layoutLog, frameT),
                    (p) => toOut(toComp(p)),
                    readFrame?.(manifest.frames[fi].file) ?? null,
                  ),
              }
            : {}),
        })
      : [];
    instructions.push({
      file: manifest.frames[fi].file,
      ...(!device && cfg.frame.backdropMotion?.animatedMesh && { backdropTime: tAll / 1000 }),
      cam: { px, py, scale: effScale },
      cursor: !cfg.cursor.enabled
        ? null
        : cursorStyle === "touch"
          ? activeTouches.length
            ? null
            : touchCursor(tSrc, toOut)
          : {
              ...toOut(cur),
              pressed,
              visible: samples.length > 0,
              ...(cursorStyle === "arrow" && cursorPose(samples, downs, tSrc, cfg.cursor, cut)),
            },
      ...(activeTouches.length ? { touches: activeTouches } : {}),
      ripples,
      uiScale: uiBase * baseScale * Math.sqrt(cam.scale),
      hud,
      url: urlEv ? displayUrl(urlEv.url) : undefined,
      spotlight: spot ? { ...rectToComp(spot.rect, toComp, uiBase), alpha: spot.alpha } : null,
      ...(hide.length ? { redact: hide } : {}),
      ...(shownCallouts.length
        ? {
            callouts: shownCallouts.map((c, j) => ({
              text: c.span.text,
              style: c.span.style,
              alpha: c.alpha,
              ...c.box,
              ...placed[j],
            })),
          }
        : {}),
      caption: cap,
      card: cardAt(cfg, tAll, introMs, bodyDuration, outroMs),
      ...(menus.length ? { menus } : {}),
      ...(progressBar ? { progress: totalFrames > 1 ? i / (totalFrames - 1) : 1 } : {}),
    });
  }
  if (cfg.output.motionBlur.enabled) addMotionBlur(instructions, cuts, cfg, introMs, bodyDuration);
  const tilt = resolveTilt(cfg.frame.tilt);
  if (tilt)
    addTilt(
      instructions,
      cuts,
      cfg.output,
      tilt,
      !!cameraKeys[0]?.spring,
      lifts.length && cfg.frame.padding > 0
        ? (i) =>
            liftTiltBias(
              lifts,
              outToSource(ranges, clamp((i * 1000) / fps - introMs, 0, bodyDuration)),
            )
        : undefined,
    );

  if (lifts.length)
    instructions.forEach((f, i) => {
      const body = clamp((i * 1000) / fps - introMs, 0, bodyDuration);
      applyLift(f, lifts, outToSource(ranges, body), content, uiBase, redactions);
    });

  const sounds: RenderPlan["sounds"] = events
    .filter((e): e is Extract<RecordedEvent, { type: "sound" }> => e.type === "sound")
    .flatMap((e) => {
      const at = sourceToOut(ranges, e.t);
      return at === null ? [] : [{ at: introMs + at, file: e.file, volume: e.volume ?? 1 }];
    });
  for (const line of speech?.lines ?? [])
    sounds.push({
      at: introMs + line.start,
      file: line.file,
      volume: vo!.volume,
      speech: line.end - line.start,
    });
  const sfx = planSfxEvents(events, ranges, introMs, outDuration, cfg);

  const setup: CompositorSetup = {
    width: W,
    height: H,
    content,
    window,
    bar,
    device,
    borderRadius: fill ? 0 : cfg.frame.borderRadius,
    uiBase,
    ...(cfg.frame.pip ? { pip: pipLayout(resolvePip(cfg.frame.pip), W, H, uiBase) } : {}),
    // A device draws its own shadow, around its body.
    shadow: fill || device ? false : cfg.frame.shadow,
    ...(!device && cfg.frame.dynamicShadow && { dynamicShadow: true }),
    ...(!device && cfg.frame.backdropMotion && { backdropMotion: cfg.frame.backdropMotion }),
    cursor: {
      size: resolveCursorSize(cfg.cursor.size, H),
      style: cursorStyle,
      ...(cursorStyle === "arrow" && cfg.cursor.variant && { variant: cfg.cursor.variant }),
      color: cfg.cursor.color,
      clickScale: cfg.cursor.clickScale,
    },
    keys: overlayLook.keys,
    captions: {
      ...overlayLook.captions,
      ...(cfg.captions.style === "kinetic" && cfg.theme.accent && { accent: cfg.theme.accent }),
    },
    callouts: {
      fontSize: calloutFont,
      color: calloutLook.color ?? cfg.theme.accent ?? CALLOUT_COLOR,
      maxWidth: calloutMaxW,
    },
    font: overlayFont(cfg.theme.font, locale),
    ...labelLook(cfg.theme, H),
    ...(hasComposableCardFields(cfg.cards.intro || null) ||
    hasComposableCardFields(cfg.cards.outro || null)
      ? {
          cardStyle: {
            accent: calloutLook.color ?? cfg.theme.accent ?? CALLOUT_COLOR,
            ...(cfg.theme.text ? { text: cfg.theme.text } : {}),
            ...(cfg.theme.radius !== undefined ? { radius: cfg.theme.radius } : {}),
          },
        }
      : {}),
    ...(progressBar
      ? {
          progressBar: {
            ...progressBar,
            height: progressBar.height * uiBase,
            segments: [{ label: "", start: 0, end: 1 }],
          },
        }
      : {}),
  };
  return { setup, instructions, outDuration, sounds, loading, ...(sfx.length ? { sfx } : {}) };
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

function rectToComp(
  r: { x: number; y: number; width: number; height: number },
  toComp: (p: Point) => Point,
  k: number,
) {
  const p = toComp(r);
  return { x: p.x, y: p.y, w: r.width * k, h: r.height * k };
}

/** A caption's time on screen, in ms of the body of the video. */
interface CaptionSpan {
  spokenUntil?: number;
  fadeUntil: number;
  start: number;
  end: number;
  text: string;
}

/**
 * Captions in video time: a hold and a reading time are time the viewer has to read, so a
 * time-lapse or a cut under a caption must not shorten it. A spoken caption comes up with its
 * line and stays until the line ends, even past a clear.
 */
function planCaptions(
  events: RecordedEvent[],
  ranges: KeptRange[],
  speech: SpeechPlan | null,
): CaptionSpan[] {
  const spoken = new Map<RecordedEvent, SpeechPlan["lines"][number]>(
    speech?.lines.map((l) => [l.event, l]) ?? [],
  );
  const caps = events.flatMap((e) => {
    if (e.type !== "caption") return [];
    const line = spoken.get(e);
    // One set before the recording starts comes up with its first frame; one after it ends never does.
    const at = line
      ? line.start
      : ranges.length && e.t < ranges[0].srcStart
        ? 0
        : sourceToOut(ranges, e.t);
    return at === null ? [] : [{ ...e, at, spokenUntil: line?.end }];
  });
  const out: CaptionSpan[] = [];
  caps.forEach((c, i) => {
    if (!c.text) return;
    const next = caps[i + 1];
    const end = Math.max(
      c.spokenUntil ?? 0,
      Math.min(c.at + (c.hold ?? readingTime(c.text)), next ? next.at : Infinity),
    );
    // A fade must never carry an ended caption across a splice.
    const splice = ranges.find(
      (r, i) => i > 0 && r.srcStart > ranges[i - 1].srcEnd && r.outStart >= end - 1e-6,
    );
    out.push({
      start: c.at,
      spokenUntil: c.spokenUntil,
      end,
      fadeUntil: Math.min(end + CAPTION_OUT, splice?.outStart ?? Infinity),
      text: c.text,
    });
  });
  return out;
}

function captionAt(spans: CaptionSpan[], t: number, kinetic: boolean): FrameInstruction["caption"] {
  for (let i = spans.length - 1; i >= 0; i--) {
    const c = spans[i];
    if (t < c.start || t >= c.fadeUntil) continue;
    const alpha =
      t < c.start + CAPTION_IN
        ? (t - c.start) / CAPTION_IN
        : t > c.end
          ? 1 - (t - c.end) / CAPTION_OUT
          : 1;
    return {
      text: c.text,
      alpha: clamp(alpha, 0, 1),
      ...(kinetic && {
        word: kineticWord(c.text, (t - c.start) / Math.max(1, (c.spokenUntil ?? c.end) - c.start)),
      }),
    };
  }
  return null;
}

interface SpotSpan {
  start: number;
  end: number;
  rect: { x: number; y: number; width: number; height: number };
  from?: SpotSpan["rect"];
}

function planSpotlights(events: RecordedEvent[]): SpotSpan[] {
  const out: SpotSpan[] = [];
  for (const e of events) {
    if (e.type !== "spotlight") continue;
    const prev = out[out.length - 1];
    const open = prev && prev.end === Infinity;
    if (open) prev.end = e.t;
    // A spotlight moving straight to another target glides there instead of fading out and in.
    if (e.rect)
      out.push({ start: e.t, end: Infinity, rect: e.rect, from: open ? prev.rect : undefined });
  }
  return out;
}

function spotlightAt(
  spans: SpotSpan[],
  t: number,
): { rect: SpotSpan["rect"]; alpha: number } | null {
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
      ? {
          x: lerp(s.from.x, s.rect.x, e),
          y: lerp(s.from.y, s.rect.y, e),
          width: lerp(s.from.width, s.rect.width, e),
          height: lerp(s.from.height, s.rect.height, e),
        }
      : s.rect;
    const alpha = t > s.end ? 1 - ease((t - s.end) / SPOT_FADE) : s.from ? 1 : e;
    return { rect, alpha };
  }
  return null;
}

function cardAt(
  cfg: ScenarioConfig,
  t: number,
  introMs: number,
  bodyMs: number,
  outroMs: number,
): FrameInstruction["card"] {
  const { intro, outro } = cfg.cards;
  if (intro && t < introMs) {
    const alpha = t < introMs - CARD_FADE ? 1 : (introMs - t) / CARD_FADE;
    return {
      title: intro.title,
      subtitle: intro.subtitle,
      alpha: clamp(alpha, 0, 1),
      ...(intro.logo ? { logo: intro.logo } : {}),
      ...(intro.ctaLabel ? { ctaLabel: intro.ctaLabel } : {}),
      ...(intro.ctaUrl ? { ctaUrl: intro.ctaUrl } : {}),
      ...(intro.badge ? { badge: intro.badge } : {}),
      ...(intro.align ? { align: intro.align } : {}),
      ...(cfg.cards.entrance && {
        entrance: cardEntrance(cfg.cards.entrance, t, introMs, cfg.output.height),
      }),
    };
  }
  if (outro && t > introMs + bodyMs) {
    const alpha = Math.min(1, (t - introMs - bodyMs) / Math.min(CARD_FADE, outroMs));
    return {
      title: outro.title,
      subtitle: outro.subtitle,
      alpha: clamp(alpha, 0, 1),
      ...(outro.logo ? { logo: outro.logo } : {}),
      ...(outro.ctaLabel ? { ctaLabel: outro.ctaLabel } : {}),
      ...(outro.ctaUrl ? { ctaUrl: outro.ctaUrl } : {}),
      ...(outro.badge ? { badge: outro.badge } : {}),
      ...(outro.align ? { align: outro.align } : {}),
      ...(cfg.cards.entrance && {
        entrance: cardEntrance(
          cfg.cards.entrance,
          t - introMs - bodyMs,
          outroMs,
          cfg.output.height,
        ),
      }),
    };
  }
  return null;
}

/**
 * Give frames where the camera moves fast a set of sub-frame cameras to average, and frames
 * where only the cursor moves fast a short cursor trail. Sub-frames interpolate between this
 * frame and its neighbours, so a cut (a jump, not a move) is never blurred.
 */
function addMotionBlur(
  ins: FrameInstruction[],
  cuts: boolean[],
  cfg: ScenarioConfig,
  introMs: number,
  bodyMs: number,
) {
  const { samples: maxSamples, shutter } = cfg.output.motionBlur;
  const { width: W, height: H, fps } = cfg.output;
  const half = clamp(shutter, 0, 1) / 2;
  const camAt = (i: number, o: number) => {
    const a = ins[i];
    const b = o < 0 ? ins[i - 1] : ins[i + 1];
    if (!b) return { ...a.cam, cursor: a.cursor };
    const f = Math.abs(o);
    const cursor =
      a.cursor && b.cursor
        ? { ...a.cursor, x: lerp(a.cursor.x, b.cursor.x, f), y: lerp(a.cursor.y, b.cursor.y, f) }
        : a.cursor;
    // Scale interpolates in log space, like the camera itself.
    const scale = Math.exp(lerp(Math.log(a.cam.scale), Math.log(b.cam.scale), f));
    return { px: lerp(a.cam.px, b.cam.px, f), py: lerp(a.cam.py, b.cam.py, f), scale, cursor };
  };
  // How far, in output px, a point at the frame's edge travels while the shutter is open.
  const travel = (
    p: { px: number; py: number; scale: number },
    q: { px: number; py: number; scale: number },
  ) => {
    const pan = Math.hypot((q.px - p.px) * q.scale, (q.py - p.py) * q.scale);
    const zoom = (Math.abs(Math.log(q.scale / p.scale)) * Math.hypot(W, H)) / 2;
    return pan + zoom;
  };
  const blurred = ins.map((f, i) => {
    const t = (i * 1000) / fps;
    if (f.card && f.card.alpha >= 0.999) return f;
    if (t < introMs || t > introMs + bodyMs) return f;
    if (cuts[i] || cuts[i + 1]) return f;
    const a = camAt(i, -half),
      b = camAt(i, half);
    const move = travel(a, b);
    if (move > 2) {
      const n = clamp(Math.ceil(move / 1.5), 2, maxSamples);
      const subs = Array.from({ length: n }, (_, j) => camAt(i, -half + (2 * half * j) / (n - 1)));
      return {
        ...f,
        blur: subs.map((s) => ({
          px: s.px,
          py: s.py,
          scale: s.scale,
          cursor: s.cursor as CursorDraw | null,
        })),
      };
    }
    if (f.cursor && a.cursor && b.cursor) {
      const d = Math.hypot(b.cursor.x - a.cursor.x, b.cursor.y - a.cursor.y);
      if (d > 6) {
        const n = clamp(Math.ceil(d / 4), 2, maxSamples);
        const trail = Array.from(
          { length: n },
          (_, j) => camAt(i, -half + (2 * half * j) / (n - 1)).cursor!,
        ).map((c) => ({ x: c.x, y: c.y }));
        return { ...f, cursor: { ...f.cursor, trail } };
      }
    }
    return f;
  });
  for (const [i, frame] of blurred.entries()) ins[i] = frame;
}

/** A BT.709-tagged stream, so players do not guess the colours. */
/** An output with its settings worked out: the render's, then its preset's. */
interface Target {
  readonly spec: { preset?: string; file?: string };
  readonly cfg: ScenarioConfig;
  readonly file: string;
  readonly staged: string;
  /** Encoded for speed: see `RenderOptions.draft`. */
  readonly draft: boolean;
  /** A GIF or WebP of a look with a voiceover, which the render has already said it leaves out. */
  readonly voiced?: boolean;
}

/**
 * Render the final video: background frame, camera zoom, synthetic cursor, click ripples,
 * overlays, idle trimming. Deterministic and re-runnable with different looks.
 *
 * It writes every output asked for. Outputs whose frames look the same, such as an MP4 and a WebM
 * of one look, are drawn once and the frames handed to each encoder as they are drawn; the
 * others are drawn one after another, each with every worker. The workers start once and draw
 * every look, since starting one costs more than drawing a short look.
 *
 * On failure or interruption, the previous output survives until its replacement is complete.
 * The scratch folder remains for diagnosis and the look is not saved.
 */
export const render = Effect.fn("render.render")(function* (
  opts: RenderOptions,
): Effect.fn.Return<
  RenderResult,
  RenderError | FfmpegError | BrowserError,
  Ffmpeg | Worker.WorkerPlatform | ChildProcessSpawner.ChildProcessSpawner
> {
  const log = opts.log ?? (() => {});
  const dir = resolve(opts.recordingDir);
  const manifestPath = join(dir, "manifest.json");
  // Parallel tracks share one timeline. Only v1 takes concatenate independent chapter plans.
  const stage = yield* openStage(dir, !!opts.resetLook, readManifest);
  const chaptered = stage ? undefined : yield* openChapters(dir, opts.resetLook);
  if (!stage && !chaptered && !existsSync(manifestPath))
    return yield* new RenderError({ message: `No manifest.json in ${dir}`, recording: dir });
  const { manifest, dropped } =
    stage ?? chaptered ?? (yield* readManifest(manifestPath, opts.resetLook));
  if (chaptered) {
    for (const ch of chaptered.chapters) yield* materializeLifts(join(dir, ch.rel), ch.manifest);
  } else if (!stage) yield* materializeLifts(dir, manifest);
  for (const w of chaptered?.left ?? []) log(`! ${w}`);
  const saved =
    opts.resetLook || !manifest.renderConfig
      ? undefined
      : sanitizeLookForSave(manifest.renderConfig);
  const activeLocale = opts.locale ? normalizeLocale(opts.locale) : undefined;
  const baseForI18n = resolveConfig(manifest.config, saved, opts.config);
  const pluginPaths = [...new Set([...(baseForI18n.plugins ?? []), ...(opts.plugins ?? [])])];
  const activeRegistry: PluginRegistry = pluginPaths.length
    ? (opts.pluginRegistry ?? defaultPluginRegistry).clone()
    : (opts.pluginRegistry ?? defaultPluginRegistry);
  if (pluginPaths.length) {
    for (const pluginPath of pluginPaths) {
      yield* activeRegistry
        .loadModuleEffect(pluginPath)
        .pipe(
          Effect.mapError(
            (cause) => new RenderError({ message: cause.message, recording: dir, cause }),
          ),
        );
    }
  }
  const activeFrameEntry = opts.framePlugin ? activeRegistry.getFrame(opts.framePlugin) : undefined;
  if (opts.framePlugin && !activeFrameEntry) {
    return yield* new RenderError({
      message: `No frame plugin named "${opts.framePlugin}" is registered.`,
      recording: dir,
    });
  }
  const activeCursorEntry = opts.cursorPack ? activeRegistry.getCursor(opts.cursorPack) : undefined;
  if (opts.cursorPack && !activeCursorEntry) {
    return yield* new RenderError({
      message: `No cursor pack plugin named "${opts.cursorPack}" is registered.`,
      recording: dir,
    });
  }
  const framePluginPatch: UserScenarioConfig | undefined = activeFrameEntry
    ? {
        frame: {
          padding: Math.max(
            activeFrameEntry.item.padding.top,
            activeFrameEntry.item.padding.right,
            activeFrameEntry.item.padding.bottom,
            activeFrameEntry.item.padding.left,
          ),
          borderRadius: activeFrameEntry.item.borderRadius,
          shadow: activeFrameEntry.item.shadow,
          ...(activeFrameEntry.item.background
            ? { background: activeFrameEntry.item.background }
            : {}),
        },
      }
    : undefined;
  // Custom plugin exporter short-circuit (e.g. `--format my-bundle`).
  if (opts.extraFormat) {
    const exporter = activeRegistry.getExporter(opts.extraFormat);
    if (!exporter) {
      return yield* new RenderError({
        message: `No exporter plugin named "${opts.extraFormat}" is registered.`,
        recording: dir,
      });
    }
    const outFile = opts.outFile ?? opts.outputs?.[0]?.file;
    const expCfg = framePluginPatch
      ? resolveConfig(manifest.config, saved, opts.config, framePluginPatch)
      : baseForI18n;
    const res = yield* Effect.suspend(() => {
      const produced = exporter.run({
        recordingDir: dir,
        outFile: outFile ? resolve(outFile) : undefined,
        config: expCfg,
        manifest,
        log,
      });
      return Effect.isEffect(produced)
        ? produced
        : Effect.tryPromise({
            try: () => produced,
            catch: (cause) =>
              new RenderError({
                message: `Exporter plugin "${exporter.name}" failed: ${messageOf(cause)}`,
                recording: dir,
                cause,
              }),
          });
    });
    return {
      outFile: res.file,
      durationMs: manifest.duration,
      frames: 0,
      renderer: "native",
      outputs: [
        {
          file: res.file,
          format: res.format,
          width: res.width ?? expCfg.viewport.width,
          height: res.height ?? expCfg.viewport.height,
          fps: res.fps ?? 0,
          bytes: res.bytes,
        },
      ],
      subtitles: [],
      warnings: chaptered?.left ?? [],
      zooms: [],
      captions: [],
      spotlights: [],
      callouts: [],
      timeline: [],
    };
  }
  const catalog = activeLocale
    ? yield* loadCatalog(baseForI18n.i18n?.catalog, dir).pipe(
        Effect.mapError(
          (cause) => new RenderError({ message: cause.message, recording: dir, cause }),
        ),
      )
    : undefined;
  const defaultLocale = baseForI18n.i18n?.defaultLocale;
  const renderManifest =
    activeLocale && catalog
      ? localizeManifest(manifest, catalog, activeLocale, defaultLocale)
      : manifest;
  const activeLocaleCfg = activeLocale ? findLocaleConfig(baseForI18n, activeLocale) : undefined;
  const activeDir = activeLocale ? localeDirection(activeLocale, activeLocaleCfg) : undefined;
  if (saved)
    log(
      `Using the look saved by earlier renders (renderConfig in ${stage || chaptered ? "take.json" : "manifest.json"}; --reset-look drops it)`,
    );
  if (!manifest.frames.length) {
    return yield* new RenderError({
      message:
        "Recording has no frames. Did the scenario call startRecording() and do something visible?",
      recording: dir,
    });
  }

  const asked = [...(opts.outFile ? [{ file: opts.outFile }] : []), ...(opts.outputs ?? [])];
  if (opts.draft) {
    if (asked.length > 1)
      return yield* new RenderError({
        message:
          "A draft is one file: give it one output file or one preset at most, and render the rest without draft.",
        recording: dir,
      });
    const named =
      asked[0]?.file && (formatOfFile(asked[0].file) ?? subtitleFormatOfFile(asked[0].file));
    if (named && named !== "mp4")
      return yield* new RenderError({
        message: `A draft is an MP4, so it can't be ${basename(asked[0].file!)}: name it .mp4, or render without draft.`,
        recording: dir,
      });
  }
  // A draft of a preset has the preset's look, at half its size.
  const specs: ReadonlyArray<{ preset?: string; file?: string }> = opts.draft
    ? [{ ...asked[0], file: asked[0]?.file ?? join(dir, "draft.mp4") }]
    : asked.length
      ? asked
      : (resolveConfig(manifest.config, saved, opts.config).outputs ?? [{}]);
  if (!specs.length)
    return yield* new RenderError({
      message: "The config's outputs list is empty, so there is nothing to write.",
      recording: dir,
    });
  const targets: Target[] = [];
  // Non-video interactive/doc outputs (`tour`, `mdx`, `md`, `player`): bypass ffmpeg and GPU.
  const exportTargets: {
    spec: { preset?: string; file?: string };
    cfg: ScenarioConfig;
    format: ExportFormat;
    file?: string;
  }[] = [];
  // Subtitle files asked for with `-o x.vtt`: no frames are drawn for them.
  const subtitleTargets: (Omit<Target, "staged"> & { format: SubtitleFormat })[] = [];
  const silentImages: string[] = [];
  for (const spec of specs) {
    let presetConfig: UserScenarioConfig | undefined;
    if (spec.preset) {
      const found = resolvePreset(spec.preset, activeRegistry);
      if (!found) {
        return yield* new RenderError({
          message: `No preset named "${spec.preset}". Register a preset plugin or use a built-in preset.`,
          recording: dir,
        });
      }
      presetConfig = found.config;
    }
    // Relative theme fonts from outside a scenario resolve from cwd; relative logos in a
    // recording's manifest or saved look resolve from the recording folder.
    const merged = withThemeFontFrom(
      resolveConfig(
        withCardLogosFrom(withLogoFrom(manifest.config, dir), dir),
        saved && withCardLogosFrom(withLogoFrom(saved, dir), dir),
        opts.config && withCardLogosFrom(withLogoFrom(opts.config)),
        framePluginPatch,
        presetConfig,
      ),
    );
    const localized = activeLocale ? applyLocaleConfig(merged, activeLocale) : merged;
    const resolved =
      activeLocale && catalog
        ? {
            ...localized,
            cards: localizeCards(localized.cards, catalog, activeLocale, defaultLocale),
          }
        : localized;
    // The file's extension names the format, so `-o demo.gif` makes a GIF without a config.
    const subtitles = spec.file && subtitleFormatOfFile(spec.file);
    if (subtitles) {
      subtitleTargets.push({
        spec,
        cfg: resolved,
        file: resolve(spec.file!),
        format: subtitles,
        draft: false,
      });
      continue;
    }
    const format = (spec.file && formatOfFile(spec.file)) || resolved.output.format;
    if (isExportFormat(format)) {
      if (opts.draft) {
        return yield* new RenderError({
          message: `A draft is an MP4, so it can't export "${format}": render without --draft.`,
          recording: dir,
        });
      }
      exportTargets.push({
        spec,
        cfg: { ...resolved, output: { ...resolved.output, format } },
        format,
        file: spec.file ? resolve(spec.file) : undefined,
      });
      continue;
    }
    const drawn = opts.draft
      ? draftDrawing(resolved)
      : drawingOf({ ...resolved, output: { ...resolved.output, format } });
    // A GIF or WebP has no sound, so it plays without the voiceover and without the holds made for it.
    const cfg =
      isImage(drawn.output.format) && drawn.voiceover ? { ...drawn, voiceover: false } : drawn;
    const file = resolve(spec.file ?? join(dir, `${spec.preset ?? "output"}.${format}`));
    const voiced = cfg !== drawn;
    if (voiced) silentImages.push(basename(file));
    const { width: W, height: H } = cfg.output;
    if (W % 2 || H % 2)
      return yield* new RenderError({
        message: `Output size ${W}x${H} must be even in both directions (${file}).`,
        recording: dir,
      });
    if (!isImage(format) && cfg.output.lossless && sizeLimit(cfg) !== undefined) {
      return yield* new RenderError({
        message: `${file} is lossless, which no size limit can hold: drop output.maxBytes or lossless.`,
        recording: dir,
      });
    }
    const twin = targets.find((t) => t.file === file);
    if (twin)
      return yield* new RenderError({
        message: `Two outputs write ${file}. Give one of them its own file.`,
        recording: dir,
      });
    const staged = join(dirname(file), `.out-${randomUUID()}.tmp.${format}`);
    targets.push({ spec, cfg, file, staged, draft: !!opts.draft, ...(voiced ? { voiced } : {}) });
  }

  // Non-video exports bypass ffmpeg, screenplay-gpu, and the Skia frame worker pool entirely.
  const runExports = (videoFile?: string) =>
    Effect.gen(function* () {
      const results: RenderedOutput[] = [];
      let durationMs = manifest.duration;
      for (const et of exportTargets) {
        if (et.format === "tour") {
          const { exportTour } = yield* Effect.promise(() => import("../exporters/tour.js"));
          const res = yield* exportTour({
            recordingDir: dir,
            outPath: et.file,
            config: opts.config,
            resetLook: opts.resetLook,
            log,
          });
          durationMs = res.document.durationMs;
          results.push({
            file: res.htmlFile,
            preset: et.spec.preset,
            format: "tour",
            width: res.document.viewport.width,
            height: res.document.viewport.height,
            fps: 0,
            bytes: res.bytes,
          });
        } else if (et.format === "mdx" || et.format === "md") {
          const { exportGuide } = yield* Effect.promise(() => import("../exporters/mdx.js"));
          const res = yield* exportGuide({
            recordingDir: dir,
            outFile: et.file,
            format: et.format,
            config: opts.config,
            resetLook: opts.resetLook,
            log,
          });
          results.push({
            file: res.file,
            preset: et.spec.preset,
            format: et.format,
            width: et.cfg.viewport.width,
            height: et.cfg.viewport.height,
            fps: 0,
            bytes: res.bytes,
          });
        } else {
          const { exportPlayer } = yield* Effect.promise(() => import("../exporters/player.js"));
          const targetDir = et.file
            ? /\.html$/i.test(et.file)
              ? dirname(et.file)
              : et.file
            : join(dir, "player");
          const videoSrc = videoFile
            ? relative(targetDir, videoFile).split("\\").join("/")
            : undefined;
          const res = yield* exportPlayer({
            recordingDir: dir,
            outPath: et.file,
            videoSrc,
            config: opts.config,
            resetLook: opts.resetLook,
            log,
          });
          durationMs = res.timeline.durationMs;
          results.push({
            file: res.htmlFile,
            preset: et.spec.preset,
            format: "player",
            width: res.timeline.width,
            height: res.timeline.height,
            fps: res.timeline.fps,
            bytes: statSync(res.htmlFile).size,
          });
        }
      }
      return { results, durationMs };
    });

  // Edits that can't be made, and encoders that aren't there, fail here, before any frame is
  // drawn. An edit that names an element finds it in the take's layout log, and a callout's label
  // keeps off what it names.
  const all = [...targets, ...subtitleTargets];
  if (!all.length && exportTargets.length) {
    const { results: exported, durationMs } = yield* runExports();
    return {
      outFile: exported[0].file,
      durationMs,
      frames: 0,
      renderer: "native",
      outputs: exported,
      subtitles: [],
      warnings: chaptered?.left ?? [],
      zooms: [],
      captions: [],
      spotlights: [],
      callouts: [],
      timeline: [],
    };
  }
  const layoutLog =
    !chaptered &&
    (all.some(
      (t) => t.cfg.edits?.length || t.cfg.zoom.auto || autoConfig(t.cfg) || isReflowEnabled(t.cfg),
    ) ||
      manifest.events.some((e) => e.type === "callout" || e.type === "autoZoomOn"))
      ? yield* readLayoutLog(dir)
      : null;
  const privacyLook = all[0].cfg;
  if (chaptered) {
    for (const ch of chaptered.chapters)
      yield* auditTake(join(dir, ch.rel), ch.manifest, privacyLook, ch.layout, log);
  } else yield* auditTake(dir, manifest, privacyLook, layoutLog, log);
  const layouts = new Map<ScenarioConfig, ReturnType<typeof prepareStage>>();
  if (stage) yield* auditStage(stage, privacyLook, log);
  const edits: Edited[] = [];
  for (const t of all) {
    if (stage)
      layouts.set(
        t.cfg,
        yield* stageIO(() => prepareStage(stage, renderManifest, t.cfg, layoutLog)),
      );
    const stray = chaptered ? undefined : singleTakeEditError(t.cfg);
    const check = chaptered
      ? chapterEdits(chaptered, withoutLifts(t.cfg))
      : stray
        ? { error: stray }
        : applyEdits(renderManifest, withoutLifts(t.cfg), layoutLog);
    if ("error" in check) return yield* new RenderError({ message: check.error, recording: dir });
    edits.push(check);
  }
  for (const t of targets) yield* checkEncoder(t.cfg);

  if (silentImages.length) {
    const one = silentImages.length === 1;
    const kind = silentImages.every((f) => /\.gif$/i.test(f))
      ? "GIF"
      : silentImages.every((f) => /\.webp$/i.test(f))
        ? "WebP"
        : "GIF or WebP";
    log(
      `A ${kind} has no sound, so ${silentImages.join(", ")} leave${one ? "s" : ""} the voiceover and any music and sound cues out, and play${one ? "s" : ""} without the pauses made for the voiceover`,
    );
  }
  // A plan needs each line's length, so every line is spoken first, once for each voice asked for.
  // Subtitles on their own are timed as the video of their look plays, holds and all.
  const voices = new Map<string, Set<string>>();
  for (const [i, t] of all.entries()) {
    const key = voiceKey(t.cfg);
    if (!key) continue;
    const lines = linesToSpeak(
      chaptered ? editedChapters(chaptered, withoutLifts(t.cfg)) : [edits[i].manifest],
      t.cfg,
    );
    voices.set(key, new Set([...(voices.get(key) ?? []), ...lines]));
  }
  const clips = new Map<string, VoiceClips>();
  for (const [key, lines] of voices) {
    const t = all.find((x) => voiceKey(x.cfg) === key)!;
    clips.set(
      key,
      yield* speakLines(
        [...lines],
        resolveVoiceover(t.cfg.voiceover)!,
        voiceoverCacheDir(dir, activeLocale),
        log,
        activeLocale,
      ),
    );
  }
  const clipsFor = (cfg: ScenarioConfig) => clips.get(voiceKey(cfg) ?? "") ?? null;
  // A label picks its side from the source frame too, so the frames are read where one may be
  // drawn. Subtitles alone draw nothing, and their timing doesn't depend on where a label goes.
  const canvas =
    targets.some((t, i) => t.cfg.callouts !== false && edits[i].callouts.some((c) => !c.removed)) &&
    (chaptered ? chaptered.chapters.some((c) => c.layout) : layoutLog)
      ? yield* nativeCanvas
      : null;
  const planOf = (cfg: ScenarioConfig, sourceTimes?: number[]) =>
    planTake(
      renderManifest,
      cfg,
      layoutLog,
      clipsFor(cfg),
      chaptered,
      (rel, m) =>
        canvas
          ? frameReader(canvas, join(dir, rel, "frames"), m.viewport.width, m.viewport.height)
          : null,
      activeLocale,
      sourceTimes,
    );

  // Outputs that draw the same frames, in the order they were first asked for.
  const groups = new Map<string, Target[]>();
  for (const t of targets) {
    // A GIF's or WebP's frames are drawn as RGBA, a video's as YUV, so the two never share a drawing.
    const key = `${isImage(t.cfg.output.format) ? "rgba" : "yuv"} ${drawingKey(t.cfg)}`;
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  const plans = yield* Effect.forEach([...groups.values()], (group) => {
    const sourceTimes: number[] = [];
    return Effect.map(planOf(group[0].cfg, stage ? sourceTimes : undefined), (plan) => ({
      group,
      plan,
      sourceTimes,
    }));
  });
  const recorded = stage
    ? stage.surfaces.flatMap((s) => s.manifest.events)
    : chaptered
      ? chaptered.chapters.flatMap((c) => c.manifest.events)
      : manifest.events;
  if (targets.some((t) => t.cfg.redact === false) && recorded.some((e) => e.type === "redact"))
    log(
      "! redact: false: this render shows what the take's redactions hide. Its look is not saved, so the next render hides them again",
    );
  if (targets.some((t) => t.cfg.callouts === false) && recorded.some((e) => e.type === "callout"))
    log(
      `callouts: false: the video leaves out the take's callouts. The look keeps it; --config '{"callouts":{}}' brings them back`,
    );
  for (const { group, plan } of plans) yield* setupLogo(plan, group[0].cfg, dir);
  const totalFrames = plans.reduce((n, p) => n + p.plan.instructions.length, 0);
  // A theme's colours and font are checked against the text each look draws, before any frame is.
  const themeNotes: string[] = [];
  const themeFonts: FontFace[] = [];
  if (plans.length) {
    for (const { group, plan } of plans) {
      const theme = group[0].cfg.theme;
      if (!Object.keys(theme).length) continue;
      themeNotes.push(
        ...(yield* checkTheme(
          theme,
          overlayText(plan.instructions, !!plan.setup.bar?.url),
          yield* nativeCanvas,
          dir,
        )),
      );
      for (const face of themeFaces(theme.font))
        if (!themeFonts.some((f) => f.path === face.path)) themeFonts.push(face);
    }
  }

  const root = opts.noSaveLook
    ? join(dir, `.segments-${randomUUID().slice(0, 12)}`)
    : join(dir, ".segments");
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  // Pre-rasterize plugin overlay sprites and custom cursor packs once before frame rendering.
  const rawOverlaySpecs: ReadonlyArray<{ layer: OverlayLayerSpec; baseDir?: string }> = [
    ...activeRegistry
      .listOverlays()
      .map((entry) => ({ layer: entry.item, baseDir: entry.baseDir })),
    ...(opts.pluginOverlays ?? []).map((layer) => ({ layer })),
  ];
  const overlayCacheDir = join(root, "plugin-overlays");
  const rasterizedOverlays: OverlaySpriteSetup[] = [];
  for (const entry of rawOverlaySpecs) {
    const sprite = yield* rasterizeOverlayLayer(entry.layer, overlayCacheDir, entry.baseDir).pipe(
      Effect.mapError(
        (cause) => new RenderError({ message: cause.message, recording: dir, cause }),
      ),
    );
    rasterizedOverlays.push({
      key: sprite.key,
      path: sprite.path,
      at: sprite.at,
      until: sprite.until,
      rect: { x: sprite.rect.x, y: sprite.rect.y, w: sprite.rect.w, h: sprite.rect.h },
      opacity: sprite.opacity,
    });
  }
  const cursorPackSetup: CursorPackSetup | undefined = activeCursorEntry
    ? {
        arrow: {
          path: activeCursorEntry.baseDir
            ? resolve(activeCursorEntry.baseDir, activeCursorEntry.item.arrow.path)
            : resolve(activeCursorEntry.item.arrow.path),
          hotspot: { ...activeCursorEntry.item.arrow.hotspot },
          ...(activeCursorEntry.item.arrow.width !== undefined
            ? { width: activeCursorEntry.item.arrow.width }
            : {}),
          ...(activeCursorEntry.item.arrow.height !== undefined
            ? { height: activeCursorEntry.item.arrow.height }
            : {}),
        },
        ...(activeCursorEntry.item.pointer
          ? {
              pointer: {
                path: activeCursorEntry.baseDir
                  ? resolve(activeCursorEntry.baseDir, activeCursorEntry.item.pointer.path)
                  : resolve(activeCursorEntry.item.pointer.path),
                hotspot: { ...activeCursorEntry.item.pointer.hotspot },
              },
            }
          : {}),
        ...(activeCursorEntry.item.ibeam
          ? {
              ibeam: {
                path: activeCursorEntry.baseDir
                  ? resolve(activeCursorEntry.baseDir, activeCursorEntry.item.ibeam.path)
                  : resolve(activeCursorEntry.item.ibeam.path),
                hotspot: { ...activeCursorEntry.item.ibeam.hotspot },
              },
            }
          : {}),
        ...(activeCursorEntry.item.grab
          ? {
              grab: {
                path: activeCursorEntry.baseDir
                  ? resolve(activeCursorEntry.baseDir, activeCursorEntry.item.grab.path)
                  : resolve(activeCursorEntry.item.grab.path),
                hotspot: { ...activeCursorEntry.item.grab.hotspot },
              },
            }
          : {}),
      }
    : undefined;
  if (rasterizedOverlays.length || cursorPackSetup) {
    for (const { group, plan } of plans) {
      const fps = group[0].cfg.output.fps;
      if (rasterizedOverlays.length) {
        plan.setup.overlaySprites = rasterizedOverlays;
        for (let i = 0; i < plan.instructions.length; i++) {
          const tSec = i / fps;
          const active = rasterizedOverlays
            .filter((sp) => tSec >= sp.at && tSec <= sp.until)
            .map((sp) => ({
              key: sp.key,
              x: sp.rect.x,
              y: sp.rect.y,
              w: sp.rect.w,
              h: sp.rect.h,
              opacity: sp.opacity,
            }));
          if (active.length) {
            plan.instructions[i] = { ...plan.instructions[i], overlaySprites: active };
          }
        }
      }
      if (cursorPackSetup) {
        plan.setup.cursorPack = cursorPackSetup;
      }
    }
  }
  const start = Date.now();
  const groupProgress = plans.map(() => 0);
  const report = () => {
    const sum = groupProgress.reduce((a, b) => a + b, 0);
    opts.onProgress?.(sum, totalFrames);
  };
  const written = new Map<Target, RenderedOutput>();
  const deviceNotes = targets.flatMap((t) => deviceWarning(t.cfg, manifest.viewport) ?? []);
  const warnings: string[] = [
    ...new Set([...edits.flatMap((e) => e.notes), ...deviceNotes, ...themeNotes]),
  ];

  // Deduplicate mixed 48 kHz stereo WAV preparation across concurrent outputs sharing an audio timeline.
  const digests = new Map<string, string>();
  const audioJobs = new Map<string, Deferred.Deferred<PreparedAudio, RenderError | FfmpegError>>();
  const hasAudioFor = (plan: RenderPlan, cfg: ScenarioConfig) =>
    plan.sounds.length > 0 ||
    !!cfg.audio.music ||
    !!(plan.sfx?.length && (resolveClickSfx(cfg.audio.clicks) || resolveKeySfx(cfg.audio.keys)));
  const getMixedAudio = (
    plan: RenderPlan,
    cfg: ScenarioConfig,
  ): Effect.Effect<PreparedAudio, RenderError | FfmpegError, Ffmpeg> =>
    Effect.suspend(() => {
      const clickSfx = resolveClickSfx(cfg.audio.clicks);
      const keySfx = resolveKeySfx(cfg.audio.keys);
      const musicFile = cfg.audio.music
        ? isAbsolute(cfg.audio.music)
          ? cfg.audio.music
          : resolve(cfg.audio.music)
        : null;
      const key = JSON.stringify([
        plan.outDuration,
        plan.sounds.map((s) => ({
          ...s,
          digest: fingerprintPath(resolveAudioPath(s.file, dir), digests),
        })),
        plan.sfx ?? [],
        musicFile ? fingerprintPath(musicFile, digests) : null,
        cfg.audio.musicVolume,
        cfg.audio.fadeIn,
        cfg.audio.fadeOut,
        clickSfx,
        keySfx,
      ]);
      const existing = audioJobs.get(key);
      if (existing) return Deferred.await(existing);
      const deferred = Deferred.makeUnsafe<PreparedAudio, RenderError | FfmpegError>();
      audioJobs.set(key, deferred);
      const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
      return prepareMixedAudioWav(
        plan,
        cfg,
        dir,
        join(root, `audio-${hash}.wav`),
        join(root, `audio-${hash}`),
        key,
        log,
      ).pipe(
        Effect.tap((prepared) => Deferred.succeed(deferred, prepared)),
        Effect.tapError((err) => Deferred.fail(deferred, err)),
      );
    });

  const workersOf = (cfg: ScenarioConfig) =>
    clamp(cfg.output.workers ?? Math.min(6, cpus().length - 2), 1, 16);
  // The screenplay-gpu to draw each look with, or null for Skia.
  const gpus = yield* Effect.forEach(plans, ({ group, plan }) =>
    stage || plan.instructions.some((f) => f.touches && f.touches.length > 0)
      ? Effect.succeed(null)
      : bloodRenderer(
          group.map((t) => t.cfg),
          log,
          plan.setup,
        ),
  );
  // Asked for by name, the hardware encoder is not swapped for x264 without a word.
  for (const [g, { group }] of plans.entries())
    for (const { cfg, file } of group) {
      if (cfg.output.format !== "mp4" || cfg.output.encoder !== "videotoolbox") continue;
      const why =
        noVideotoolbox(cfg) ??
        (gpus[g] ? undefined : "only screenplay-gpu writes with it, and Skia draws this video");
      if (why)
        warnings.push(
          `output.encoder is "videotoolbox", but ${why}, so ${cfg.output.codec === "hevc" ? "x265" : "x264"} encodes ${basename(file)}.`,
        );
    }
  // As many workers as the busiest look can use.
  const poolSize = Math.max(
    0,
    ...plans.map(({ group, plan }, g) =>
      stage || gpus[g] ? 0 : workersFor(plan.instructions.length, workersOf(group[0].cfg)),
    ),
  );
  let usedCache = false;
  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const t of targets) {
            rmSync(t.staged, { force: true });
            rmSync(`${t.staged}.remux.mp4`, { force: true });
          }
        }),
      );
      const pool = yield* renderPool(poolSize, opts.profile, themeFonts);
      const runGroup = Effect.fnUntraced(function* (
        { group, plan, sourceTimes }: (typeof plans)[number],
        g: number,
      ) {
        const cfg = group[0].cfg;
        const { width: W, height: H, fps } = cfg.output;
        const workers = workersOf(cfg);
        const gpu = gpus[g];
        const names = group.map((t) => basename(t.file)).join(", ");
        log(
          `Rendering ${group[0].draft ? "a draft of " : ""}${plan.instructions.length} frames at ${W}x${H}@${fps} (${(plan.outDuration / 1000).toFixed(1)}s) with ${stage ? "the Skia stage" : gpu ? "screenplay-gpu" : `${workers} native worker${workers > 1 ? "s" : ""}`}${targets.length > 1 ? ` for ${names}` : ""}`,
        );
        if (plan.loading.length) log(loadingLine(plan.loading));
        const segDir = join(root, `draw-${g}`);
        mkdirSync(segDir, { recursive: true });
        const background = yield* nativeBackground(cfg, segDir, group[0].draft ? undefined : dir);
        if (cfg.frame.pip && plan.setup.pip) {
          // On Blood, skip PNG extraction and stream directly via AVAssetReader + CVMetalTextureCache.
          const sound = gpu
            ? yield* preparePipVideo({
                pip: resolvePip(cfg.frame.pip),
                output: cfg.output,
                duration: plan.outDuration,
                instructions: plan.instructions,
                dir,
              })
            : yield* preparePip({
                pip: resolvePip(cfg.frame.pip),
                size: plan.setup.pip.size,
                output: cfg.output,
                duration: plan.outDuration,
                instructions: plan.instructions,
                dir,
                segDir,
              });
          if (sound) plan.sounds.push(sound);
        }
        // A chaptered plan names each frame by its chapter's folder.
        const framesDir = chaptered ? dir : join(dir, "frames");
        const sheet = sheetPath(group, targets);
        const indices = new Set<number>();
        if (opts.contactSheet !== false) {
          const count = Math.min(12, plan.instructions.length);
          for (let i = 0; i < count; i++)
            indices.add(Math.floor(((i + 0.5) * plan.instructions.length) / count));
        }
        const label = (index: number) => `${(index / fps).toFixed(1)}s`;
        const stagedSheet = join(segDir, `keyframes-${randomUUID()}.jpg`);
        const pipVideo = cfg.frame.pip ? pipPath(resolvePip(cfg.frame.pip).path, dir) : undefined;
        const drawingHash = (instructions: FrameInstruction[], codecKey: string) =>
          segmentCacheKey({
            setup: plan.setup,
            instructions,
            framesDir,
            background,
            codecKey: codecKey + liftFingerprint(framesDir, instructions, digests),
            memo: digests,
            pipVideo,
          });
        const firstCodec =
          !stage &&
          isRenderCacheEnabled(group[0].draft) &&
          (indices.size || cfg.output.format === "mp4")
            ? outputCodecKey(cfg, gpu ? "blood" : "native", gpu, digests)
            : undefined;
        const fullDrawing = firstCodec ? drawingHash(plan.instructions, firstCodec) : undefined;
        const sheetCache =
          indices.size && fullDrawing
            ? join(renderCacheDir(dir), `sheet-${fullDrawing}.jpg`)
            : undefined;
        const saveSheet = (tiles: PixelTile[] = []) =>
          Effect.gen(function* () {
            if (!indices.size) return;
            if (sheetCache) usedCache = true;
            if (!sheetCache || !restoreCacheFile(sheetCache, sheet)) {
              // Only this render can have written the in-pass sheet. A partial hit
              // needs every pick, including those in segments we did not draw.
              if (!existsSync(stagedSheet)) {
                if (tiles.length === indices.size) {
                  yield* contactSheet(tiles, stagedSheet, {
                    columns: 4,
                    cellWidth: 480,
                    aspect: W / H,
                    quality: 90,
                  });
                } else {
                  const { drawPreviewTiles } = yield* Effect.promise(
                    () => import("./preview-sheet.js"),
                  );
                  if (gpu && cfg.frame.pip && plan.setup.pip) {
                    yield* preparePip({
                      pip: resolvePip(cfg.frame.pip),
                      size: plan.setup.pip.size,
                      output: cfg.output,
                      duration: plan.outDuration,
                      instructions: plan.instructions,
                      dir,
                      segDir,
                    });
                  }
                  const picks = Array.from(indices, (index) => ({ index, label: label(index) }));
                  yield* drawPreviewTiles(
                    plan,
                    cfg,
                    framesDir,
                    background,
                    picks,
                    stagedSheet,
                    480,
                    4,
                  );
                }
              }
              yield* Effect.try({
                try: () => {
                  if (sheetCache) storeCacheFile(sheetCache, stagedSheet);
                  storeCacheFile(sheet, stagedSheet);
                },
                catch: (cause) => new RenderError({ message: messageOf(cause), cause }),
              });
            }
            for (const target of group) written.get(target)!.contactSheet = sheet;
          }).pipe(
            Effect.catch((e) =>
              Effect.sync(() => {
                rmSync(sheet, { force: true });
                log(`Keyframe sheet failed: ${e.message}`);
              }),
            ),
          );
        const canCacheMp4 = (t: Target) =>
          !stage &&
          isRenderCacheEnabled(t.draft) &&
          t.cfg.output.format === "mp4" &&
          !t.cfg.output.lossless &&
          sizeLimit(t.cfg) === undefined;
        const segmentsForCache = (t: Target) => {
          if (!canCacheMp4(t)) return undefined;
          if (
            chaptered &&
            t.cfg.chapters.transition === "cut" &&
            "chapterRanges" in plan &&
            plan.chapterRanges.length >= 2
          ) {
            return plan.chapterRanges.map((r, index) => ({
              index,
              label: `chapter ${r.chapter}`,
              instructions: plan.instructions.slice(r.startFrame, r.endFrame),
            }));
          }
          if (!chaptered && plan.outDuration >= CHUNK_CACHE_MIN_SECONDS * 1000) {
            const chunks = partitionChunks(plan.instructions, t.cfg.output.fps, CHUNK_SECONDS);
            if (chunks.length >= 2)
              return chunks.map((c) => ({
                index: c.index,
                label: `chunk ${c.index}`,
                instructions: c.instructions,
              }));
          }
          return undefined;
        };

        if (gpu) {
          const targetFrames = Array.from<number>({ length: group.length }).fill(0);
          const updateGroupProgress = () => {
            const sum = targetFrames.reduce((a, b) => a + b, 0);
            groupProgress[g] = Math.floor(sum / group.length);
            report();
          };
          const renderBloodTarget = Effect.fnUntraced(function* (t: Target, i: number) {
            const targetSegDir = join(segDir, `out-${i}`);
            mkdirSync(targetSegDir, { recursive: true });
            mkdirSync(dirname(t.file), { recursive: true });
            const image = isImage(t.cfg.output.format);
            const withAudio = hasAudioFor(plan, t.cfg) && !image;
            const cacheable = canCacheMp4(t);
            const audioInfo = withAudio ? yield* getMixedAudio(plan, t.cfg) : undefined;
            const codecKey = cacheable
              ? i === 0
                ? firstCodec
                : outputCodecKey(t.cfg, "blood", gpu, digests)
              : undefined;
            const fullSegKey =
              codecKey && (i === 0 ? fullDrawing : drawingHash(plan.instructions, codecKey));
            const fullCache =
              fullSegKey && fullTakeCachePath(dir, fullSegKey, audioInfo?.fingerprint ?? "silent");
            if (fullCache && existsSync(fullCache) && restoreCacheFile(fullCache, t.staged)) {
              usedCache = true;
              log(`Cache HIT (full): ${basename(t.file)}`);
              targetFrames[i] = plan.instructions.length;
              updateGroupProgress();
              const bytes = statSync(t.staged).size;
              return {
                output: {
                  file: t.file,
                  preset: t.spec.preset,
                  format: t.cfg.output.format,
                  width: W,
                  height: H,
                  fps,
                  bytes,
                },
                warning: overLimit(t.file, bytes, t.cfg),
              };
            }
            const segs = segmentsForCache(t);
            if (segs && codecKey) {
              usedCache = true;
              const entries = segs.map((s) => {
                const key = drawingHash(s.instructions, codecKey);
                const cachePath = segmentCachePath(dir, key);
                return { ...s, key, cachePath, hit: existsSync(cachePath) };
              });
              const dirty = entries.filter((e) => !e.hit);
              const hits = entries.length - dirty.length;
              let completedFrames = entries
                .filter((e) => e.hit)
                .reduce((n, e) => n + e.instructions.length, 0);
              if (completedFrames > 0) {
                targetFrames[i] = completedFrames;
                updateGroupProgress();
              }
              const fonts = [...overlayFontFiles(), ...themeFaces(t.cfg.theme.font)];
              yield* Effect.forEach(
                dirty,
                (entry) =>
                  Effect.gen(function* () {
                    const entryDir = join(targetSegDir, `seg-${entry.index}`);
                    const tmpOut = join(entryDir, "segment.mp4");
                    mkdirSync(entryDir, { recursive: true });
                    const v1 = yield* Effect.try({
                      try: () =>
                        buildRenderPlanV1({
                          framesDir,
                          background,
                          cfg: t.cfg,
                          setup: plan.setup,
                          instructions: entry.instructions,
                          outputPath: tmpOut,
                          fonts,
                          draft: t.draft,
                          fastStart: false,
                          seconds: entry.instructions.length / t.cfg.output.fps,
                          withAudio: false,
                        }),
                      catch: (cause) =>
                        new RenderError({
                          message: `Could not read the take's frames: ${messageOf(cause)}`,
                          cause,
                        }),
                    });
                    const drawn = yield* runBloodRender(gpu, v1, entryDir);
                    if (opts.profile) addStats(opts.profile, drawStatsOf(drawn));
                    storeCacheFile(entry.cachePath, tmpOut);
                    completedFrames += entry.instructions.length;
                    targetFrames[i] = completedFrames;
                    updateGroupProgress();
                  }),
                { concurrency: 2 },
              );
              for (const entry of entries) if (entry.hit) touchCacheFile(entry.cachePath);
              yield* concatMp4Segments({
                segments: entries.map((e) => e.cachePath),
                outFile: t.staged,
                segDir: targetSegDir,
                audioFile: audioInfo?.wavFile,
                durationSec: plan.outDuration / 1000,
                fastStart: !t.draft,
              });
              if (fullCache) storeCacheFile(fullCache, t.staged);
              log(
                `Render cache: ${hits}/${entries.length} segment${entries.length > 1 ? "s" : ""} hit, rendered ${dirty.length} -> ${basename(t.file)}`,
              );
              const bytes = statSync(t.staged).size;
              return {
                output: {
                  file: t.file,
                  preset: t.spec.preset,
                  format: t.cfg.output.format,
                  width: W,
                  height: H,
                  fps,
                  bytes,
                },
                warning: overLimit(t.file, bytes, t.cfg),
              };
            }
            const r = yield* bloodTarget(
              t,
              gpu,
              plan,
              { framesDir, background },
              targetSegDir,
              dir,
              log,
              (frame) => {
                targetFrames[i] = frame;
                updateGroupProgress();
              },
              opts.profile,
              i === 0 && indices.size && !(sheetCache && existsSync(sheetCache))
                ? stagedSheet
                : undefined,
              audioInfo,
            );
            if (fullCache) {
              usedCache = true;
              storeCacheFile(fullCache, t.staged);
            }
            return r;
          });
          // Overlap independent Blood targets sharing the same drawing with bounded concurrency.
          const bloodResults = yield* Effect.forEach(group, (t, i) => renderBloodTarget(t, i), {
            concurrency: 2,
          });
          for (const [i, r] of bloodResults.entries()) {
            written.set(group[i], r.output);
            if (r.warning) warnings.push(r.warning);
          }
          yield* saveSheet();
          groupProgress[g] = plan.instructions.length;
          report();
          return;
        }
        // Skia path: reuse full-take and chapter/chunk cache for single cacheable MP4 outputs.
        let singleCache: string | undefined;
        if (group.length === 1 && canCacheMp4(group[0])) {
          const t = group[0];
          const withAudio = hasAudioFor(plan, t.cfg);
          const audioInfo = withAudio ? yield* getMixedAudio(plan, t.cfg) : undefined;
          const codecKey = firstCodec!;
          const fullCache = fullTakeCachePath(
            dir,
            fullDrawing!,
            audioInfo?.fingerprint ?? "silent",
          );
          if (existsSync(fullCache) && restoreCacheFile(fullCache, t.staged)) {
            usedCache = true;
            log(`Cache HIT (full): ${basename(t.file)}`);
            const bytes = statSync(t.staged).size;
            written.set(t, {
              file: t.file,
              preset: t.spec.preset,
              format: t.cfg.output.format,
              width: W,
              height: H,
              fps,
              bytes,
            });
            const warn = overLimit(t.file, bytes, t.cfg);
            if (warn) warnings.push(warn);
            yield* saveSheet();
            groupProgress[g] = plan.instructions.length;
            report();
            return;
          }
          const segs = segmentsForCache(t);
          if (!segs) singleCache = fullCache;
          if (segs) {
            usedCache = true;
            const targetSegDir = join(segDir, "out-0");
            mkdirSync(targetSegDir, { recursive: true });
            const entries = segs.map((s) => {
              const key = drawingHash(s.instructions, codecKey);
              const cachePath = segmentCachePath(dir, key);
              return { ...s, key, cachePath, hit: existsSync(cachePath) };
            });
            const dirty = entries.filter((e) => !e.hit);
            const hits = entries.length - dirty.length;
            let completedFrames = entries
              .filter((e) => e.hit)
              .reduce((n, e) => n + e.instructions.length, 0);
            if (completedFrames > 0) {
              groupProgress[g] = completedFrames;
              report();
            }
            const tiles: PixelTile[] = [];
            const rawArgs = [
              "-f",
              "rawvideo",
              "-pix_fmt",
              "yuv420p",
              "-s",
              `${W}x${H}`,
              "-framerate",
              String(fps),
              "-i",
              "-",
            ];
            for (const entry of dirty) {
              const entryDir = join(targetSegDir, `seg-${entry.index}`);
              const tmpOut = join(entryDir, "segment.mp4");
              mkdirSync(entryDir, { recursive: true });
              const segStart = segs
                .slice(0, entry.index)
                .reduce((n, s) => n + s.instructions.length, 0);
              let localIdx = 0;
              const segStream = pool
                .frames(entry.instructions, {
                  setup: plan.setup,
                  framesDir,
                  background,
                  pixels: "yuv420p",
                })
                .pipe(
                  Stream.tap((bytes) =>
                    Effect.sync(() => {
                      const globalIdx = segStart + localIdx;
                      if (!hits && indices.has(globalIdx))
                        tiles.push(sampleTile(bytes, W, H, false, label(globalIdx)));
                      localIdx++;
                      groupProgress[g] = completedFrames + localIdx;
                      if (localIdx % 30 === 0) report();
                    }),
                  ),
                );
              const enc = t.draft
                ? draftEncoder(t.cfg)
                : videoEncoder(t.cfg, entry.instructions.length / fps, false);
              yield* (yield* Ffmpeg).run(
                [...rawArgs, ...enc, ...COLOR, "-r", String(fps), tmpOut],
                segStream,
              );
              storeCacheFile(entry.cachePath, tmpOut);
              completedFrames += entry.instructions.length;
            }
            for (const entry of entries) if (entry.hit) touchCacheFile(entry.cachePath);
            yield* concatMp4Segments({
              segments: entries.map((e) => e.cachePath),
              outFile: t.staged,
              segDir: targetSegDir,
              audioFile: audioInfo?.wavFile,
              durationSec: plan.outDuration / 1000,
              fastStart: !t.draft,
            });
            storeCacheFile(fullCache, t.staged);
            log(
              `Render cache: ${hits}/${entries.length} segment${entries.length > 1 ? "s" : ""} hit, rendered ${dirty.length} -> ${basename(t.file)}`,
            );
            const bytes = statSync(t.staged).size;
            written.set(t, {
              file: t.file,
              preset: t.spec.preset,
              format: t.cfg.output.format,
              width: W,
              height: H,
              fps,
              bytes,
            });
            const warn = overLimit(t.file, bytes, t.cfg);
            if (warn) warnings.push(warn);
            yield* saveSheet(tiles);
            groupProgress[g] = plan.instructions.length;
            report();
            return;
          }
        }
        const pixels = stage || isImage(cfg.output.format) ? "rgba" : "yuv420p";
        const tiles: PixelTile[] = [];
        let index = 0;
        const stream = stage
          ? yield* stageFrames(stage, cfg, plan, background, sourceTimes, layouts.get(cfg)!)
          : pool.frames(plan.instructions, { setup: plan.setup, framesDir, background, pixels });
        const frames = stream.pipe(
          Stream.tap((bytes) =>
            Effect.sync(() => {
              if (indices.has(index))
                tiles.push(sampleTile(bytes, W, H, pixels === "rgba", label(index)));
              index++;
              groupProgress[g] = index;
              if (index % 30 === 0) report();
            }),
          ),
        );
        const encodeAll = (
          streams: ReadonlyArray<
            Stream.Stream<Uint8Array, RenderError | BrowserError, Worker.WorkerPlatform>
          >,
        ) =>
          Effect.forEach(
            group,
            (t, i) => encodeTarget(t, streams[i], plan, join(segDir, `out-${i}`), dir, log, pixels),
            { concurrency: "unbounded" },
          );
        // One output takes the frames as they come. Several share them: the drawing waits for the
        // slowest encoder, so no frame piles up in memory.
        const results =
          group.length === 1
            ? yield* encodeAll([frames])
            : yield* Effect.scoped(
                Effect.flatMap(
                  Stream.broadcastN(frames, { n: group.length, capacity: 4 }),
                  encodeAll,
                ),
              );
        for (const [i, r] of results.entries()) {
          written.set(group[i], r.output);
          if (r.warning) warnings.push(r.warning);
        }
        if (singleCache) {
          storeCacheFile(singleCache, group[0].staged);
          usedCache = true;
        }
        yield* saveSheet(tiles);
      });
      const publishGroup = Effect.fnUntraced(function* (p: (typeof plans)[number], g: number) {
        yield* runGroup(p, g).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              const frame = p.plan.instructions[groupProgress[g]] ?? p.plan.instructions.at(-1);
              if (frame) opts.onFailureFrame?.(frame.file);
            }),
          ),
        );
        for (const t of p.group) {
          yield* Effect.try({
            try: () => renameSync(t.staged, t.file),
            catch: (cause) =>
              new RenderError({
                message: `Could not publish ${t.file}: ${messageOf(cause)}`,
                cause,
              }),
          });
        }
      });
      // Run independent Blood groups concurrently (concurrency 2) while keeping Skia sequential on its shared worker pool.
      const bloodPlans = plans.map((p, g) => ({ p, g })).filter(({ g }) => gpus[g] !== null);
      const skiaPlans = plans.map((p, g) => ({ p, g })).filter(({ g }) => gpus[g] === null);
      if (bloodPlans.length) {
        yield* Effect.forEach(bloodPlans, ({ p, g }) => publishGroup(p, g), { concurrency: 2 });
      }
      for (const { p, g } of skiaPlans) {
        yield* publishGroup(p, g);
      }
    }),
  );
  if (usedCache) pruneRenderCache(renderCacheDir(dir));
  report();
  rmSync(root, { recursive: true, force: true });
  const took = Date.now() - start;
  if (targets.length)
    log(
      `Encoded ${totalFrames} frames in ${(took / 1000).toFixed(1)}s (${(totalFrames / (took / 1000)).toFixed(1)} fps) -> ${targets.map((t) => t.file).join(", ")}`,
    );

  // Subtitles on the clock of the video they go with: a sidecar reads the plan its video was
  // drawn from, and a `-o x.vtt` plans its own, which draws nothing.
  const sidecarFor = (videoFile: string, format: SubtitleFormat) => {
    const stem = videoFile.replace(/\.[^./\\]+$/, "");
    const suffix = activeLocale && !stem.endsWith(`.${activeLocale}`) ? activeLocale : undefined;
    return sidecarFile(videoFile, format, suffix);
  };
  const asks = [
    ...plans.flatMap(({ group, plan }) =>
      group.flatMap((t) =>
        subtitleFormats(t.cfg.output.subtitles).map((format) => ({
          file: sidecarFor(t.file, format),
          format,
          plan,
          cfg: t.cfg,
        })),
      ),
    ),
    ...subtitleTargets.map((t) => ({
      file: t.file,
      format: t.format,
      plan: undefined,
      cfg: t.cfg,
    })),
  ];
  const subtitles: SubtitleFile[] = [];
  let firstPlan = plans[0]?.plan;
  for (const ask of asks) {
    // Two outputs of one take can name the same sidecar (an MP4 and a WebM, both output.*): the first writes it.
    if (subtitles.some((s) => s.file === ask.file)) continue;
    const plan = ask.plan ?? (yield* planOf(ask.cfg));
    firstPlan ??= plan;
    const cues = captionCues(plan.instructions, ask.cfg.output.fps);
    if (!cues.length) {
      warnings.push(
        `The take has no captions, so ${ask.file} was not written. Add s.caption() steps to the scenario for subtitles.`,
      );
      continue;
    }
    for (const w of lintSubtitleCues(cues, activeLocale)) warnings.push(w.message);
    mkdirSync(dirname(ask.file), { recursive: true });
    writeFileSync(
      ask.file,
      formatSubtitles(
        cues,
        ask.format,
        activeLocale ? { locale: activeLocale, dir: activeDir } : undefined,
      ),
    );
    subtitles.push({ file: ask.file, format: ask.format, cues: cues.length });
    log(`Wrote ${cues.length} caption${cues.length > 1 ? "s" : ""} to ${ask.file}`);
  }
  if (!targets.length && !subtitles.length) {
    return yield* new RenderError({
      message: `The take has no captions, so there are no subtitles to write to ${subtitleTargets.map((t) => t.file).join(", ")}.`,
      recording: dir,
    });
  }

  // Remember this look, so a later render without overrides still looks like this one. A
  // preset's settings belong to its file and are never part of it. A draft is for trying a look,
  // so it keeps none.
  const changes = sanitizeLookForSave(opts.config ?? {}, dir);
  const look = deepMerge<UserScenarioConfig>(saved ?? {}, changes);
  // `edits: []` has done its job of replacing the saved edits.
  if (look.edits?.length === 0) delete look.edits;
  if (opts.draft || opts.noSaveLook) {
    if (opts.draft && opts.config && Object.keys(changes).length)
      log("A draft does not save the look: render without --draft to keep it");
  } else if (dropped || JSON.stringify(look) !== JSON.stringify(manifest.renderConfig ?? {})) {
    const lookFile = stage?.takePath ?? chaptered?.takePath ?? manifestPath;
    yield* stage || chaptered ? saveTakeLook(lookFile, look) : saveLook(manifestPath, look);
    log(
      Object.keys(look).length
        ? `Saved the look in ${lookFile}; later renders start from it`
        : `Dropped the saved look from ${lookFile}`,
    );
  }

  const videoOutputs = targets.map((t) => written.get(t)!);
  const { results: exportedOutputs } = exportTargets.length
    ? yield* runExports(videoOutputs.find((o) => o.format === "mp4" || o.format === "webm")?.file)
    : { results: [] as RenderedOutput[] };
  const outputs = [...videoOutputs, ...exportedOutputs];
  for (const w of warnings) log(`! ${w}`);
  const { zooms, captions, spotlights, callouts, timeline } = edits[0];
  const temporal = temporalInfo(all[0].cfg);
  // A render of subtitles alone plans nothing to draw, and reports its first subtitle file as its file.
  const first = firstPlan!;
  const starts =
    "chapterStarts" in first
      ? first.chapterStarts.map((c) => ({ ...c, at: seconds(c.at) }))
      : undefined;
  const youtube =
    starts && videoOutputs.length
      ? writeYoutubeChapters(videoOutputs[0].file, dir, starts, first.outDuration / 1000, log)
      : undefined;
  return {
    outFile: outputs[0]?.file ?? subtitles[0].file,
    contactSheet: outputs[0]?.contactSheet,
    durationMs: plans[0]?.plan.outDuration ?? first.outDuration,
    frames: totalFrames,
    renderer: gpus.length > 0 && gpus.every((gpu) => gpu) ? "blood" : "native",
    outputs,
    subtitles,
    warnings: [...(chaptered?.left ?? []), ...warnings],
    ...(temporal.length ? { temporal } : {}),
    zooms,
    captions,
    spotlights,
    callouts,
    timeline,
    ...(starts ? { chapters: starts, youtube } : {}),
  };
});

/**
 * Encode one output from the frames drawn for it, then lay its sound under it. An MP4 or WebM
 * with sound is encoded to a scratch file first, and the sound mixed in with the picture copied.
 */
const encodeTarget = Effect.fnUntraced(function* (
  t: Target,
  frames: Stream.Stream<Uint8Array, RenderError | BrowserError, Worker.WorkerPlatform>,
  plan: RenderPlan,
  segDir: string,
  dir: string,
  log: (m: string) => void,
  pixels: "rgba" | "yuv420p",
): Effect.fn.Return<
  { output: RenderedOutput; warning?: string },
  RenderError | FfmpegError | BrowserError,
  Ffmpeg | Worker.WorkerPlatform
> {
  const ffmpeg = yield* Ffmpeg;
  const { cfg, staged: file } = t;
  const { width: W, height: H, fps, format } = cfg.output;
  mkdirSync(segDir, { recursive: true });
  mkdirSync(dirname(file), { recursive: true });
  const raw = [
    "-f",
    "rawvideo",
    "-pix_fmt",
    pixels,
    "-s",
    `${W}x${H}`,
    "-framerate",
    String(fps),
    "-i",
    "-",
  ];
  const hasSfx = !!(
    plan.sfx?.length &&
    (resolveClickSfx(cfg.audio.clicks) || resolveKeySfx(cfg.audio.keys))
  );
  const hasAudio = plan.sounds.length > 0 || !!cfg.audio.music || hasSfx;
  const base = { file: t.file, preset: t.spec.preset, format };
  if (isImage(format)) {
    const image =
      format === "gif"
        ? yield* encodeGif(raw, frames, file, cfg, segDir, log)
        : yield* encodeWebp(raw, frames, file, cfg, segDir, log);
    if (hasAudio && !t.voiced)
      log(
        `A ${format === "gif" ? "GIF" : "WebP"} has no sound, so ${basename(t.file)} leaves the music and sound cues out`,
      );
    return {
      output: {
        ...base,
        width: image.width,
        height: image.height,
        fps: image.fps,
        bytes: image.bytes,
      },
      warning: image.warning,
    };
  }
  const seconds = plan.outDuration / 1000;
  const picture = hasAudio ? join(segDir, `picture.${format}`) : file;
  const encoder = t.draft ? draftEncoder(cfg) : videoEncoder(cfg, seconds, hasAudio);
  yield* ffmpeg.run(
    [
      ...raw,
      ...(pixels === "rgba"
        ? ["-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p"]
        : []),
      ...encoder,
      ...COLOR,
      "-r",
      String(fps),
      ...(format === "webm" || hasAudio ? [] : ["-movflags", "+faststart"]),
      picture,
    ],
    frames,
  );
  if (hasAudio) yield* mixAudio(picture, file, plan, cfg, dir, log, segDir);
  const bytes = statSync(file).size;
  return {
    output: { ...base, width: W, height: H, fps, bytes },
    warning: overLimit(t.file, bytes, cfg),
  };
});

const overLimit = (file: string, bytes: number, cfg: ScenarioConfig) => {
  const limit = sizeLimit(cfg);
  return limit !== undefined && bytes > limit
    ? `${file} is ${formatBytes(bytes)}, over its ${formatBytes(limit)} limit. Lower output.fps or the size, or trim the take.`
    : undefined;
};

/**
 * Draw and encode one output with `screenplay-gpu` (./blood-bridge.ts). For VideoToolbox MP4s
 * with audio, passes the pre-mixed 48 kHz WAV directly so `AVAssetWriter` writes H.264/HEVC + AAC
 * in one pass (falling back to FFmpeg remux if the binary didn't report `audioMuxed`).
 */
const bloodTarget = Effect.fnUntraced(function* (
  t: Target,
  gpu: string,
  plan: RenderPlan,
  look: Pick<NativeLook, "framesDir" | "background">,
  segDir: string,
  dir: string,
  log: (m: string) => void,
  onFrame: (frame: number) => void,
  profile?: DrawStats,
  keyframeSheet?: string,
  audioInfo?: PreparedAudio,
): Effect.fn.Return<
  { output: RenderedOutput; warning?: string },
  RenderError | FfmpegError,
  Ffmpeg | ChildProcessSpawner.ChildProcessSpawner
> {
  const { cfg, staged: file } = t;
  const { format } = cfg.output;
  mkdirSync(segDir, { recursive: true });
  mkdirSync(dirname(file), { recursive: true });
  const image = isImage(format);
  const hasSfx = !!(
    plan.sfx?.length &&
    (resolveClickSfx(cfg.audio.clicks) || resolveKeySfx(cfg.audio.keys))
  );
  const hasAudio = plan.sounds.length > 0 || !!cfg.audio.music || hasSfx;
  const withAudio = hasAudio && !image;
  const useDirectAudio =
    withAudio &&
    !!audioInfo &&
    format === "mp4" &&
    cfg.output.encoder !== "x264" &&
    !noVideotoolbox(cfg);
  const picture = withAudio && !useDirectAudio ? join(segDir, `picture.${format}`) : file;
  const limit = sizeLimit(cfg);
  const v1 = yield* Effect.try({
    try: () =>
      buildRenderPlanV1({
        ...look,
        cfg,
        setup: plan.setup,
        instructions: plan.instructions,
        outputPath: picture,
        fonts: [...overlayFontFiles(), ...themeFaces(cfg.theme.font)],
        draft: t.draft,
        fastStart: withAudio && !useDirectAudio ? false : !t.draft,
        ...(useDirectAudio && audioInfo ? { audioFile: audioInfo.wavFile } : {}),
        ...(keyframeSheet ? { keyframeSheet } : {}),
        seconds: plan.outDuration / 1000,
        withAudio,
      }),
    catch: (cause) =>
      new RenderError({
        message: `Could not read the take's frames: ${messageOf(cause)}`,
        cause,
      }),
  });
  const drawn = yield* runBloodRender(gpu, v1, segDir, onFrame);
  if (profile) addStats(profile, drawStatsOf(drawn));
  if (useDirectAudio && audioInfo) {
    if (!drawn.audioMuxed) {
      // Fallback for older screenplay-gpu builds or test doubles that ignore `audioFile`.
      const tmp = `${file}.remux.mp4`;
      yield* muxWavUnderVideo(
        file,
        tmp,
        audioInfo.wavFile,
        plan.outDuration / 1000,
        false,
        !t.draft,
      );
      renameSync(tmp, file);
    }
    logAudioMixed(audioInfo, log);
  } else if (withAudio) {
    if (audioInfo) {
      yield* muxWavUnderVideo(
        picture,
        file,
        audioInfo.wavFile,
        plan.outDuration / 1000,
        format === "webm",
        !t.draft,
      );
      logAudioMixed(audioInfo, log);
    } else {
      yield* mixAudio(picture, file, plan, cfg, dir, log, segDir);
    }
  } else if (hasAudio && !t.voiced) {
    log(
      `A ${format === "gif" ? "GIF" : "WebP"} has no sound, so ${basename(t.file)} leaves the music and sound cues out`,
    );
  }
  const bytes = statSync(file).size;
  const { width, height, fps } = drawn.fit ?? cfg.output;
  const rate = image ? Math.round(fps * 100) / 100 : fps;
  if (drawn.fit && limit !== undefined)
    log(
      `${t.file} was ${formatBytes(drawn.fit.originalBytes)}, over its ${formatBytes(limit)} limit. Encoded again at ${width}x${height} and ${rate} fps.`,
    );
  return {
    output: { file: t.file, preset: t.spec.preset, format, width, height, fps: rate, bytes },
    warning:
      image && limit !== undefined && bytes > limit
        ? `${t.file} is ${formatBytes(bytes)}, over its ${formatBytes(limit)} limit, at ${width}x${height} and ${rate} fps, the smallest tried. Trim the take, or render an MP4.`
        : overLimit(t.file, bytes, cfg),
  };
});

/** One look shares one sheet. Disambiguate files with the same stem but different drawings. */
function sheetPath(group: Target[], targets: Target[]) {
  const stem = (t: Target) => t.file.replace(/\.[^./\\]+$/, "");
  const first = group[0];
  const shared = targets.some((t) => !group.includes(t) && stem(t) === stem(first));
  return `${stem(first)}${shared ? `-${first.cfg.output.format}` : ""}-keyframes.jpg`;
}

const voiceKey = (cfg: ScenarioConfig) => {
  const vo = resolveVoiceover(cfg.voiceover);
  return vo && JSON.stringify([vo.voice, vo.rate, vo.command]);
};

/** What `render` needs: ffmpeg, worker threads to draw in, and processes for a voiceover's speech engine. */
export const RenderLayer = Layer.mergeAll(
  Ffmpeg.layer,
  NodeWorkerPlatform.layerPlatform,
  NodeChildProcessSpawner.layer.pipe(
    Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
  ),
);

let runtime: ManagedRuntime.ManagedRuntime<Layer.Success<typeof RenderLayer>, never> | undefined;

/** {@link render} as a Promise. It rejects with the `RenderError`, `FfmpegError` or `BrowserError`. */
export function renderRecording(opts: RenderOptions): Promise<RenderResult> {
  runtime ??= ManagedRuntime.make(RenderLayer);
  return runtime.runPromise(render(opts));
}

const readManifestJson = (file: string) =>
  Effect.try({
    try: (): unknown => JSON.parse(readFileSync(file, "utf8")),
    catch: (cause) =>
      new RenderError({
        message: `${file} is not valid JSON: ${messageOf(cause)}`,
        recording: dirname(file),
        cause,
      }),
  });

/**
 * The manifest, checked: one that does not decode fails with a `RenderError` that names the key.
 * `withoutLook` drops the saved look first, so `--reset-look` gets past one that no longer decodes.
 */
export const readManifest = (file: string, withoutLook = false) =>
  Effect.flatMap(readManifestJson(file), (json) => {
    const hadLook = Predicate.isObject(json) && json.renderConfig !== undefined;
    return Effect.map(decodeManifest(withoutLook ? dropLook(json) : json, file), (manifest) => ({
      manifest,
      dropped: withoutLook && hadLook,
    }));
  });

const dropLook = (json: unknown) => {
  if (Predicate.isObject(json)) delete (json as { renderConfig?: unknown }).renderConfig;
  return json;
};

function simpleBackground(css: string) {
  let valid = true;
  const color = (s: string) => {
    if (
      !/^(?:#(?:[a-f0-9]{3,4}|[a-f0-9]{6}|[a-f0-9]{8})|black|white|transparent|rgba?\([\d.,% /]+\))$/i.test(
        s,
      )
    )
      valid = false;
  };
  const noop = () => {};
  const gradient = () => ({ addColorStop: (_: number, s: string) => color(s) });
  const probe = {
    set fillStyle(s: unknown) {
      if (typeof s === "string") color(s);
    },
    fillRect: noop,
    save: noop,
    restore: noop,
    translate: noop,
    scale: noop,
    createLinearGradient: gradient,
    createRadialGradient: gradient,
  };
  return paintBackground(probe, css, 4, 4) && valid;
}

/**
 * The background as the native workers should draw it. A CSS background they cannot draw
 * themselves is rasterised once in Chromium, cached in `<take>/.render-cache/`, and handed over as an image.
 */
export const nativeBackground = Effect.fnUntraced(function* (
  cfg: ScenarioConfig,
  segDir: string,
  takeDir?: string,
) {
  const raw = cfg.frame.background;
  if (typeof raw === "object")
    return {
      image: isAbsolute(raw.image) ? raw.image : resolve(raw.image),
      fit: raw.fit,
    } satisfies BackgroundSpec;
  const bg = resolveBackgroundPreset(raw);
  // Run the same gradient parser without rasterizing common CSS. Let Skia check
  // unfamiliar colour functions and named colours before falling back to Chromium.
  if (simpleBackground(bg)) return { css: bg } satisfies BackgroundSpec;
  const { createCanvas } = yield* nativeCanvas;
  const probe = createCanvas(4, 4).getContext("2d");
  if (paintBackground(probe, bg, 4, 4)) return { css: bg } satisfies BackgroundSpec;
  const cacheable = !!takeDir && isRenderCacheEnabled();
  const cachedPng = cacheable
    ? backgroundCachePath(takeDir, bg, cfg.output.width, cfg.output.height)
    : undefined;
  if (cachedPng && existsSync(cachedPng)) {
    touchCacheFile(cachedPng);
    return { image: cachedPng, fit: "cover" } satisfies BackgroundSpec;
  }
  const png = join(segDir, "background.png");
  yield* Effect.scoped(
    Effect.gen(function* () {
      const browser = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => {
            ensureChromium(cfg.browser);
            return chromium.launch({
              headless: true,
              executablePath: resolveExecutablePath(cfg.browser),
            });
          },
          catch: (cause) =>
            new BrowserError({
              message: `Could not start Chromium to draw the background: ${messageOf(cause)}`,
              cause,
            }),
        }),
        // Closing a browser that already went away has nothing left to close.
        (b) => Effect.promise(() => b.close().catch(() => {})),
      );
      yield* Effect.tryPromise({
        try: async () => {
          const page = await browser.newPage({
            viewport: { width: cfg.output.width, height: cfg.output.height },
            deviceScaleFactor: 1,
          });
          await page.setContent(
            `<!doctype html><html><body style="margin:0;width:100vw;height:100vh;background:${bg.replace(/"/g, "&quot;")}"></body></html>`,
          );
          await page.screenshot({ path: png, type: "png" });
        },
        catch: (cause) =>
          new BrowserError({
            message: `Could not draw the background ${bg}: ${messageOf(cause)}`,
            cause,
          }),
      });
    }),
  );
  if (cachedPng) {
    storeCacheFile(cachedPng, png);
    return { image: cachedPng, fit: "cover" } satisfies BackgroundSpec;
  }
  return { image: png, fit: "cover" } satisfies BackgroundSpec;
});

/**
 * A render worker. Built, it is the script next to this file. Run from source through tsx (inside
 * this repo), the worker registers tsx itself first: a worker does not inherit the loader.
 */
function spawnWorker(data: NativeWorkerData): NodeWorker {
  if (!fromSource)
    return new NodeWorker(distFile("compositor/native-worker.js"), { workerData: data });
  const target = pathToFileURL(join(packageRoot, "src/compositor/native-worker.ts")).href;
  const boot = `import("tsx/esm/api").then((m) => { m.register(); return import(${JSON.stringify(target)}); });`;
  return new NodeWorker(boot, { eval: true, workerData: data });
}

/** Frames per message to a worker: enough to amortise the round trip, few enough to share out a slow stretch. */
const BATCH = 4;

/** The workers a look of `frames` frames can keep busy, of the `workers` asked for. */
export const workersFor = (frames: number, workers: number) =>
  Math.min(workers, Math.ceil(frames / BATCH));

interface RenderWorker {
  worker: Worker.Worker<NativeReply, NativeBatch>;
  /** The batch it is drawing, and where its frames go. A worker draws one at a time. */
  batch?: number;
  reply?: Deferred.Deferred<ArrayBuffer[], RenderError>;
  /** The look it was sent last, by its number in the pool. */
  look?: number;
}

/** Render workers that draw the looks of one render, one look after another. */
export interface RenderPool {
  /**
   * Every frame of a look's plan, as YUV or RGBA, in order. A run of equal frames is drawn once
   * and its pixels sent for each frame of it (`collapseRepeats`). Workers take small batches as
   * they come free, so a slow stretch (motion blur) holds up only the worker drawing it, while the
   * others draw ahead. How far ahead is bounded, so only so many frames wait to be written.
   */
  readonly frames: (
    instructions: FrameInstruction[],
    look: NativeLook,
  ) => Stream.Stream<Uint8Array, RenderError>;
}

/**
 * `size` native workers, which stop with the scope, however it ends. Starting a worker costs more
 * than drawing a short look, so they draw every look of a render: each is sent a look with its
 * first batch of it. What the frames cost is added to `stats`. Each worker loads the bundled Inter
 * and `themeFonts`, the font files of the render's themes, checked by `checkTheme` first.
 */
export const renderPool = Effect.fnUntraced(function* (
  size: number,
  stats?: DrawStats,
  themeFonts: FontFace[] = [],
) {
  const platform = yield* Worker.WorkerPlatform;
  const exitCodes = new Map<number, number>();
  const data: NativeWorkerData = { fonts: [...overlayFontFiles(), ...themeFonts] };
  const spawn = (id: number) => {
    const w = spawnWorker(data);
    w.on("exit", (code) => exitCodes.set(id, code));
    return w;
  };
  // The first worker to fail fails every batch, not only the one it was drawing.
  const failed = yield* Deferred.make<never, RenderError>();
  const idle = yield* Queue.unbounded<RenderWorker>();
  for (let id = 0; id < size; id++) {
    const worker = yield* platform.spawn<NativeReply, NativeBatch>(id).pipe(
      Effect.provideService(Worker.Spawner, spawn),
      Effect.mapError(
        (e) =>
          new RenderError({ message: `Could not start a render worker: ${e.message}`, cause: e }),
      ),
    );
    const slot: RenderWorker = { worker };
    yield* worker
      .run((m) => {
        // A reply to a batch no one waits for, as a look that stopped early leaves, is not the
        // reply to the batch sent after it.
        if (m.batch !== slot.batch) return Effect.void;
        const reply = slot.reply;
        slot.reply = undefined;
        if (!reply) return Effect.void;
        if ("error" in m) return Deferred.fail(reply, new RenderError({ message: m.error }));
        if (stats) addStats(stats, m.stats);
        return Deferred.succeed(reply, m.frames);
      })
      .pipe(
        Effect.catch((e) => {
          // A crash reports the error it threw; a worker that only exited reports its exit code.
          const cause = e.reason.cause;
          const code = exitCodes.get(id);
          const message =
            cause instanceof Error
              ? cause.message
              : code !== undefined
                ? `Render worker exited with code ${code}`
                : e.message;
          return Deferred.fail(failed, new RenderError({ message, cause: e }));
        }),
        Effect.forkScoped,
      );
    yield* Queue.offer(idle, slot);
  }
  let looks = 0,
    sent = 0;
  const frames = (instructions: FrameInstruction[], look: NativeLook) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const id = looks++;
        // For the first look, found while the workers start, which takes about as long.
        const { drawn, repeats } = yield* Effect.try({
          try: () => collapseRepeats(instructions, look.framesDir),
          catch: (cause) =>
            new RenderError({
              message: `Could not read the take's frames: ${messageOf(cause)}`,
              cause,
            }),
        });
        const batches: { from: number; instructions: FrameInstruction[] }[] = [];
        for (let i = 0; i < drawn.length; i += BATCH)
          batches.push({ from: i, instructions: drawn.slice(i, i + BATCH) });
        const draw = (instructions: FrameInstruction[]) =>
          Effect.acquireUseRelease(
            Queue.take(idle),
            (slot) =>
              Effect.gen(function* () {
                const reply = Deferred.makeUnsafe<ArrayBuffer[], RenderError>();
                const batch = sent++;
                const first = slot.look !== id;
                slot.batch = batch;
                slot.reply = reply;
                slot.look = id;
                yield* slot.worker
                  .send(first ? { batch, instructions, look } : { batch, instructions })
                  .pipe(
                    Effect.mapError(
                      (e) =>
                        new RenderError({
                          message: `Could not reach a render worker: ${e.message}`,
                          cause: e,
                        }),
                    ),
                  );
                return yield* Deferred.await(reply);
              }),
            (slot) => Queue.offer(idle, slot),
          ).pipe(Effect.raceFirst(Deferred.await(failed)));
        // Each frame drawn, as many times as the frames it stands for. The copies are the same
        // bytes, which no encoder changes.
        const repeated = (batch: (typeof batches)[number]) =>
          Effect.map(draw(batch.instructions), (frames) =>
            frames.flatMap((frame, k) =>
              Array<Uint8Array>(repeats[batch.from + k]).fill(new Uint8Array(frame)),
            ),
          );
        return Stream.fromIterable(batches).pipe(
          // In order, and up to three batches per worker in flight: the ones waiting for a worker
          // keep every worker busy while the next batch to write is still being drawn.
          Stream.mapEffect(repeated, { concurrency: Math.max(2, size * 3) }),
          Stream.flattenIterable,
        );
      }),
    );
  return { frames } satisfies RenderPool;
});

/** Every frame of one look's plan, drawn on workers of its own. See {@link RenderPool}. */
export const nativeFrames = (
  instructions: FrameInstruction[],
  look: NativeLook,
  workers: number,
  stats?: DrawStats,
): Stream.Stream<Uint8Array, RenderError, Worker.WorkerPlatform> =>
  Stream.unwrap(
    Effect.map(renderPool(workersFor(instructions.length, workers), stats), (pool) =>
      pool.frames(instructions, look),
    ),
  );

interface PreparedAudio {
  wavFile: string;
  fingerprint: string;
  trackCount: number;
  voiceLines: number;
  sfxCount: number;
  hasMusic: boolean;
}

function resolveAudioPath(file: string, dir: string): string {
  for (const p of [isAbsolute(file) ? file : resolve(file), join(dir, file)])
    if (existsSync(p)) return p;
  return isAbsolute(file) ? file : join(dir, file);
}

function logAudioMixed(info: PreparedAudio, log: (m: string) => void): void {
  const sfxNote = info.sfxCount
    ? ` (${info.sfxCount} synthesized sound effect${info.sfxCount > 1 ? "s" : ""})`
    : "";
  log(
    `Mixed ${info.trackCount} audio track${info.trackCount > 1 ? "s" : ""} under the video${info.voiceLines ? `, ${info.voiceLines} of them voiceover lines${info.hasMusic ? ", with the music ducked under them" : ""}` : ""}${sfxNote}`,
  );
}

/** Build a single 48 kHz stereo PCM WAV mixing music (ducked under VO), sound cues, and SFX. */
const prepareMixedAudioWav = Effect.fnUntraced(function* (
  plan: RenderPlan,
  cfg: ScenarioConfig,
  dir: string,
  wavFile: string,
  workDir: string,
  fingerprint: string,
  _log: (m: string) => void,
): Effect.fn.Return<PreparedAudio, RenderError | FfmpegError, Ffmpeg> {
  mkdirSync(workDir, { recursive: true });
  const clickSfx = resolveClickSfx(cfg.audio.clicks);
  const keySfx = resolveKeySfx(cfg.audio.keys);
  const hasSfx = !!(plan.sfx?.length && (clickSfx || keySfx));
  const acquireSfx = hasSfx
    ? Effect.try({
        try: () =>
          writeSfxWav(join(workDir, "sfx.wav"), plan.sfx!, plan.outDuration, {
            clicks: clickSfx,
            keys: keySfx,
          }),
        catch: (cause) =>
          new RenderError({
            message: `Could not synthesize sound effects: ${messageOf(cause)}`,
            recording: dir,
            cause,
          }),
      })
    : Effect.undefined;
  return yield* Effect.acquireUseRelease(
    acquireSfx,
    (sfxFile) =>
      Effect.gen(function* () {
        const dur = plan.outDuration / 1000;
        const inputs: string[] = [];
        const chains: string[] = [];
        const labels: string[] = [];
        let n = 0;
        const find = (file: string) => {
          for (const p of [isAbsolute(file) ? file : resolve(file), join(dir, file)])
            if (existsSync(p)) return Effect.succeed(p);
          return Effect.fail(
            new RenderError({ message: `Sound file not found: ${file}`, recording: dir }),
          );
        };
        if (cfg.audio.music) {
          inputs.push("-stream_loop", "-1", "-i", yield* find(cfg.audio.music));
          const fo = Math.min(cfg.audio.fadeOut / 1000, dur / 2);
          const speech = plan.sounds.flatMap((s) => (s.speech ? [{ at: s.at, ms: s.speech }] : []));
          chains.push(
            `[${n}:a]atrim=0:${dur.toFixed(3)},${duckedVolume(cfg.audio.musicVolume, speech)},afade=t=in:d=${(cfg.audio.fadeIn / 1000).toFixed(3)},afade=t=out:st=${(dur - fo).toFixed(3)}:d=${fo.toFixed(3)}[m]`,
          );
          labels.push("[m]");
          n++;
        }
        for (const s of plan.sounds) {
          if (s.startAt !== undefined) inputs.push("-ss", String(s.startAt), "-t", dur.toFixed(3));
          inputs.push("-i", yield* find(s.file));
          const ms = Math.round(s.at);
          chains.push(`[${n}:a]volume=${s.volume},adelay=${ms}|${ms}[s${n}]`);
          labels.push(`[s${n}]`);
          n++;
        }
        if (sfxFile) {
          inputs.push("-i", sfxFile);
          chains.push(`[${n}:a]anull[sfx]`);
          labels.push("[sfx]");
          n++;
        }
        const mix =
          labels.length > 1
            ? `${labels.join("")}amix=inputs=${labels.length}:normalize=0:duration=longest[a]`
            : `${labels[0]}anull[a]`;
        yield* (yield* Ffmpeg).run([
          ...inputs,
          "-filter_complex",
          [...chains, mix].join(";"),
          "-map",
          "[a]",
          "-ar",
          "48000",
          "-ac",
          "2",
          "-c:a",
          "pcm_s16le",
          "-t",
          dur.toFixed(3),
          wavFile,
        ]);
        return {
          wavFile,
          fingerprint,
          trackCount: labels.length,
          voiceLines: plan.sounds.filter((s) => s.speech).length,
          sfxCount: sfxFile ? plan.sfx!.length : 0,
          hasMusic: !!cfg.audio.music,
        } satisfies PreparedAudio;
      }),
    (sfxFile) =>
      Effect.sync(() => {
        if (sfxFile) rmSync(sfxFile, { force: true });
      }),
  );
});

const muxWavUnderVideo = Effect.fnUntraced(function* (
  video: string,
  outFile: string,
  wavFile: string,
  durSec: number,
  isWebm: boolean,
  fastStart: boolean,
) {
  yield* (yield* Ffmpeg).run([
    "-i",
    video,
    "-i",
    wavFile,
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-c:v",
    "copy",
    "-c:a",
    isWebm ? "libopus" : "aac",
    "-b:a",
    "192k",
    "-t",
    durSec.toFixed(3),
    ...(isWebm || !fastStart ? [] : ["-movflags", "+faststart"]),
    outFile,
  ]);
});

/** Lay the music bed, sound cues, and synthesized SFX under the video. The picture is copied, not re-encoded. */
const mixAudio = Effect.fnUntraced(function* (
  video: string,
  outFile: string,
  plan: RenderPlan,
  cfg: ScenarioConfig,
  dir: string,
  log: (m: string) => void,
  segDir: string,
): Effect.fn.Return<void, RenderError | FfmpegError, Ffmpeg> {
  const clickSfx = resolveClickSfx(cfg.audio.clicks);
  const keySfx = resolveKeySfx(cfg.audio.keys);
  const hasSfx = !!(plan.sfx?.length && (clickSfx || keySfx));
  const acquireSfx = hasSfx
    ? Effect.try({
        try: () =>
          writeSfxWav(join(segDir, "sfx.wav"), plan.sfx!, plan.outDuration, {
            clicks: clickSfx,
            keys: keySfx,
          }),
        catch: (cause) =>
          new RenderError({
            message: `Could not synthesize sound effects: ${messageOf(cause)}`,
            recording: dir,
            cause,
          }),
      })
    : Effect.undefined;
  yield* Effect.acquireUseRelease(
    acquireSfx,
    (sfxFile) =>
      Effect.gen(function* () {
        const dur = plan.outDuration / 1000;
        const inputs: string[] = ["-i", video];
        const chains: string[] = [];
        const labels: string[] = [];
        let n = 1;
        const find = (file: string) => {
          for (const p of [isAbsolute(file) ? file : resolve(file), join(dir, file)])
            if (existsSync(p)) return Effect.succeed(p);
          return Effect.fail(
            new RenderError({ message: `Sound file not found: ${file}`, recording: dir }),
          );
        };
        if (cfg.audio.music) {
          inputs.push("-stream_loop", "-1", "-i", yield* find(cfg.audio.music));
          const fo = Math.min(cfg.audio.fadeOut / 1000, dur / 2);
          // Under a voiceover the music ducks while each line speaks.
          const speech = plan.sounds.flatMap((s) => (s.speech ? [{ at: s.at, ms: s.speech }] : []));
          chains.push(
            `[${n}:a]atrim=0:${dur.toFixed(3)},${duckedVolume(cfg.audio.musicVolume, speech)},afade=t=in:d=${(cfg.audio.fadeIn / 1000).toFixed(3)},afade=t=out:st=${(dur - fo).toFixed(3)}:d=${fo.toFixed(3)}[m]`,
          );
          labels.push("[m]");
          n++;
        }
        for (const s of plan.sounds) {
          if (s.startAt !== undefined) inputs.push("-ss", String(s.startAt), "-t", dur.toFixed(3));
          inputs.push("-i", yield* find(s.file));
          const ms = Math.round(s.at);
          chains.push(`[${n}:a]volume=${s.volume},adelay=${ms}|${ms}[s${n}]`);
          labels.push(`[s${n}]`);
          n++;
        }
        if (sfxFile) {
          inputs.push("-i", sfxFile);
          chains.push(`[${n}:a]anull[sfx]`);
          labels.push("[sfx]");
          n++;
        }
        const mix =
          labels.length > 1
            ? `${labels.join("")}amix=inputs=${labels.length}:normalize=0:duration=longest[a]`
            : `${labels[0]}anull[a]`;
        const isWebm = cfg.output.format === "webm";
        yield* (yield* Ffmpeg).run([
          ...inputs,
          "-filter_complex",
          [...chains, mix].join(";"),
          "-map",
          "0:v",
          "-map",
          "[a]",
          "-c:v",
          "copy",
          "-c:a",
          isWebm ? "libopus" : "aac",
          "-b:a",
          "192k",
          "-t",
          dur.toFixed(3),
          ...(isWebm ? [] : ["-movflags", "+faststart"]),
          outFile,
        ]);
        const lines = plan.sounds.filter((s) => s.speech).length;
        const sfxNote = sfxFile
          ? ` (${plan.sfx!.length} synthesized sound effect${plan.sfx!.length > 1 ? "s" : ""})`
          : "";
        log(
          `Mixed ${labels.length} audio track${labels.length > 1 ? "s" : ""} under the video${lines ? `, ${lines} of them voiceover lines${cfg.audio.music ? ", with the music ducked under them" : ""}` : ""}${sfxNote}`,
        );
      }),
    (sfxFile) =>
      Effect.sync(() => {
        if (sfxFile) rmSync(sfxFile, { force: true });
      }),
  );
});

/** The render log's line about the loading spans it sped up, so the author knows the pace was edited. */
export function loadingLine(spans: LoadingSpeedUp[]): string {
  const shown = spans.reduce((n, s) => n + s.shown, 0) / 1000;
  const out = spans.reduce((n, s) => n + s.out, 0) / 1000;
  const speeds = [...new Set(spans.map((s) => `${s.speed}x`))].join(", ");
  const n = spans.length;
  return `Sped up ${n} loading span${n > 1 ? "s" : ""} ${speeds}: ${shown.toFixed(1)}s of loading indicators play in ${out.toFixed(1)}s. --config '{"loading":false}' plays ${n > 1 ? "them" : "it"} in real time`;
}

/** Config sections that change the rendered video. Capture settings (viewport, browser, motion...) are never saved as the look. */
const LOOK_KEYS = [
  "output",
  "frame",
  "cursor",
  "zoom",
  "idleTrim",
  "loading",
  "keys",
  "captions",
  "cards",
  "audio",
  "edits",
  "redact",
  "callouts",
  "theme",
  "chapters",
  "voiceover",
] as const;

export function sanitizeLookForSave(config: UserScenarioConfig, dir?: string): UserScenarioConfig {
  const picked: Record<string, unknown> = {};
  for (const key of LOOK_KEYS) {
    const section = config[key];
    // `edits: []` is kept, so it replaces the saved edits with none.
    if (section && (Array.isArray(section) || Object.keys(section).length)) picked[key] = section;
  }
  // Loading spans in real time, and a video without callouts, are looks like any other, so later renders keep them.
  if (config.loading === false) picked.loading = false;
  // `callouts: {}` is kept too, so it turns saved `callouts: false` back on.
  if (config.callouts !== undefined) picked.callouts = config.callouts;
  const look = picked as UserScenarioConfig;
  // A voiceover turned on or off is the look either way. `true` is kept as `{}`, so it merges
  // with the voice saved before rather than replacing it.
  if (config.voiceover !== undefined)
    look.voiceover = config.voiceover === true ? {} : config.voiceover;
  // What a take hides was recorded with it; at render time only the style and the boxes are the look.
  if (look.redact === false || Array.isArray(look.redact)) delete look.redact;
  else if (look.redact) {
    const { targets: _targets, ...rest } = look.redact;
    if (Object.keys(rest).length) look.redact = rest;
    else delete look.redact;
  }
  if (!dir) return look;
  // Save absolute paths so a later render from another folder can find these files.
  const bg = look.frame?.background;
  const pip = look.frame?.pip;
  if (pip) look.frame = { ...look.frame, pip: mapPipPath(pip, (file) => pipPath(file, dir)) };
  if (typeof bg === "object" && bg.image && !isAbsolute(bg.image))
    look.frame = { ...look.frame, background: { ...bg, image: resolve(bg.image) } };
  if (typeof look.audio?.music === "string" && !isAbsolute(look.audio.music))
    look.audio = { ...look.audio, music: resolve(look.audio.music) };
  return withCardLogosFrom(withLogoFrom(withThemeFontFrom(look)));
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
    const next = Object.keys(look).length
      ? { version, createdAt, config, renderConfig: look, ...rest }
      : raw;
    writeFileSync(`${manifestPath}.tmp`, JSON.stringify(next, null, 2));
    renameSync(`${manifestPath}.tmp`, manifestPath);
  });

export type { KeptRange };
