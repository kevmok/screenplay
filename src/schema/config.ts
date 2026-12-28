/**
 * The scenario config as schemas. The config types in `../types.ts` are derived from these, so
 * a field added here is typed and checked in one place.
 */
import { Effect, Predicate, Schema, SchemaAST, Struct } from "effect";
import type { Types } from "effect";
import { AutoPii, Network } from "../privacy/config.js";
import { TerminalConfig } from "../surfaces/config.js";
import { ConfigError } from "../errors.js";
import { describeIssue } from "./issue.js";

export const EasingName = Schema.Literals([
  "linear",
  "smooth",
  "snappy",
  "spring",
  "easeOut",
  "easeIn",
]);
export type EasingName = typeof EasingName.Type;
/** A named curve, or a cubic bezier's four control values. */
export const Easing = Schema.Union([
  EasingName,
  Schema.mutable(Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite, Schema.Finite])),
]);
export type Easing = Types.DeepMutable<typeof Easing.Type>;
export const isEasing = Schema.is(Easing);

export const ViewportConfig = Schema.Struct({
  /** CSS pixel width of the browser viewport. Default 1920. */
  width: Schema.Finite,
  /** CSS pixel height of the browser viewport. Default 1080. */
  height: Schema.Finite,
  /** Device scale factor. 2 gives a crisp "retina" capture and headroom for zoom. Default 2. */
  deviceScaleFactor: Schema.Finite,
  /**
   * Lay the page out as a phone browser does: the page's `<meta name="viewport">` is honoured,
   * so a mobile site gets its mobile layout. Default false.
   */
  isMobile: Schema.optional(Schema.Boolean),
  /**
   * A touch screen: the page sees touch support and a coarse pointer, so hover styles meant for a
   * mouse stay off, and the drawn cursor defaults to a touch indicator. Default false.
   */
  hasTouch: Schema.optional(Schema.Boolean),
});
export interface ViewportConfig extends Types.DeepMutable<typeof ViewportConfig.Type> {}

export const MotionBlurConfig = Schema.Struct({
  /** Default true. */
  enabled: Schema.Boolean,
  /** Most sub-frames averaged per output frame. Slow moves use fewer. Default 16. */
  samples: Schema.Finite,
  /** Fraction of a frame the shutter is open, 0 to 1. 0.5 is a film camera's 180 degrees. Default 0.35. */
  shutter: Schema.Finite,
});
export interface MotionBlurConfig extends Types.DeepMutable<typeof MotionBlurConfig.Type> {}

/**
 * A file size: bytes as a number, or a string with a unit, `"10MB"`, `"800KB"`. The units are
 * decimal (1 MB is 1,000,000 bytes), which keeps a file under a limit given in either kind.
 */
export const ByteSize = Schema.Union([
  Schema.Finite.check(Schema.isGreaterThan(0)),
  Schema.String.check(
    Schema.isPattern(/^\s*\d+(\.\d+)?\s*(B|KB|MB|GB)\s*$/i, {
      expected: 'a size such as "10MB", "800KB" or a number of bytes',
    }),
  ),
]);
export type ByteSize = typeof ByteSize.Type;

export const PresetName = Schema.Literals([
  "readme",
  "webp",
  "github",
  "landscape",
  "vertical",
  "square",
  "portrait",
  "phone",
  "appstore-iphone-69",
  "appstore-iphone-55",
  "appstore-iphone-47",
  "appstore-ipad-13",
  "play-promo",
  "play-feature-graphic",
]);
export type PresetName = typeof PresetName.Type;

/** One file a render writes. */
export const OutputSpec = Schema.Struct({
  /** A built-in preset whose settings this file takes on top of the render's. */
  preset: Schema.optional(PresetName),
  /** The file, from the folder the render runs in. Its extension picks the format. Default `<take>/<preset or "output">.<format>`. */
  file: Schema.optional(Schema.String),
});
export interface OutputSpec extends Types.DeepMutable<typeof OutputSpec.Type> {}

export const GifConfig = Schema.Struct({
  /**
   * The GIF's longer side in pixels; the other side follows the video's shape. It is never larger
   * than the video. Default 960, so a 1920x1080 video makes a 960x540 GIF.
   */
  size: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(16)),
  /**
   * Frames per second, at most 50: browsers play a GIF frame shorter than 2/100 s for 1/10 s, which
   * slows the whole GIF down. Default 20, whose frames last exactly 5/100 s.
   */
  fps: Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
  /** Colours in the palette, shared by every frame. Fewer makes a smaller file. Default 256. */
  colors: Schema.Finite.check(Schema.isInt(), Schema.isBetween({ minimum: 2, maximum: 256 })),
  /** Play over and over. `false` plays once and stops on the last frame. Default true. */
  loop: Schema.Boolean,
  /**
   * What makes the GIF. `ffmpeg` uses one palette for the whole take with ordered dithering.
   * `gifski` makes a palette per frame with temporal dithering, for smoother gradients and
   * photos at a similar size; it needs a `gifski` binary on PATH or at GIFSKI_PATH
   * (`brew install gifski`). Default "ffmpeg".
   */
  encoder: Schema.Literals(["ffmpeg", "gifski"]),
});
export interface GifConfig extends Types.DeepMutable<typeof GifConfig.Type> {}

export const WebpConfig = Schema.Struct({
  /** The WebP's longer side in pixels; the other side follows the video's shape. Never larger than the video. Default 960. */
  size: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(16)),
  /** Frames per second, at most 50, which browsers play at the speed they were made. Default 20. */
  fps: Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
  /** libwebp's quality, 0 to 100. Higher is sharper and larger. Ignored when lossless. Default 85. */
  quality: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  /** Encode every frame without loss. Many times larger. Default false. */
  lossless: Schema.Boolean,
  /** Play over and over. `false` plays once and stops on the last frame. Default true. */
  loop: Schema.Boolean,
});
export interface WebpConfig extends Types.DeepMutable<typeof WebpConfig.Type> {}

/** A subtitle file's format: WebVTT for the web, SRT for editors and upload forms that want it. */
export const SubtitleFormat = Schema.Literals(["vtt", "srt"]);

/** A box on the page, in viewport CSS pixels, as `screenplay frame` draws them. */
export const PageBox = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite.check(Schema.isGreaterThan(0)),
  height: Schema.Finite.check(Schema.isGreaterThan(0)),
});
export interface PageBox extends Types.DeepMutable<typeof PageBox.Type> {}

/** An element as a scenario names one, found at render time in the take's layout log. `nth` counts from 1. */
export const NamedElement = Schema.Struct({
  role: Schema.String,
  name: Schema.String,
  nth: Schema.optional(Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1))),
});
export interface NamedElement extends Types.DeepMutable<typeof NamedElement.Type> {}

/** Seconds into the video: a number, or a string such as `"4.2s"`. */
export const EditSeconds = Schema.Union([
  Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  Schema.String.check(
    Schema.isPattern(/^\s*\d+(\.\d+)?\s*s\s*$/, { expected: 'seconds, such as 4.2 or "4.2s"' }),
  ),
]);
export type EditSeconds = typeof EditSeconds.Type;

export const StagePreset = Schema.Literals(["single", "split", "main-pip", "grid"]);
export type StagePreset = typeof StagePreset.Type;

export const LiftSettings = Schema.Struct({
  /** Distance towards the viewer, in page CSS pixels. */
  elevation: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Defocus radius in page CSS pixels. */
  backdropBlur: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  dim: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  scale: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1)),
  specular: Schema.Boolean,
});

const Nth = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1));

export const CalloutStyle = Schema.Literals(["arrow", "box"]);
export const CalloutSide = Schema.Literals(["top", "bottom", "left", "right"]);

/**
 * A change to a take made at render time, so a zoom, caption, spotlight or callout in the wrong
 * place needs no new recording. Each edit names one kind. A number changes the take's own one, as
 * the render's `zooms`, `captions`, `spotlights` and `callouts` lists number them: `remove: true`
 * takes it out, and the other keys move or change it. Anything else adds one: a zoom, spotlight
 * or callout onto a named element or a box, a caption with its text. Times are seconds into the video as it plays
 * without edits; `step` starts it at a step of the render's `timeline` instead. In a take
 * recorded in chapters, `chapter` names the chapter, and numbers and times count within it.
 */
export const Edit = Schema.Struct({
  /** Change the stage layout at a video time, in seconds. */
  layout: Schema.optional(StagePreset),
  surfaces: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  focus: Schema.optional(Schema.String),
  /** In a take recorded in chapters, the chapter: its name, or its number from 1. */
  chapter: Schema.optional(Schema.Union([Schema.String, Nth])),
  /** Retune a recorded element plate between at and until. */
  lift: Schema.optional(Schema.Literal(true)),
  elevation: Schema.optional(LiftSettings.fields.elevation),
  backdropBlur: Schema.optional(LiftSettings.fields.backdropBlur),
  dim: Schema.optional(LiftSettings.fields.dim),
  specular: Schema.optional(LiftSettings.fields.specular),
  /** The zoom to change, from 1, or the element or box to add one on. Without any kind, an edit with `box` adds a zoom. */
  zoom: Schema.optional(Schema.Union([Nth, NamedElement, PageBox])),
  /** The spotlight to change, from 1, or the element or box to add one on. */
  spotlight: Schema.optional(Schema.Union([Nth, NamedElement, PageBox])),
  /** The caption to change, from 1, or the text of one to add. */
  caption: Schema.optional(Schema.Union([Nth, Schema.String])),
  /** The callout to change, from 1, or the element or box to add one on, with `text`. */
  callout: Schema.optional(Schema.Union([Nth, NamedElement, PageBox])),
  /** Take it out. */
  remove: Schema.optional(Schema.Literal(true)),
  /** Cut a span (`[at, until]` or `[at, at + hold]`) out of the video at render time. */
  cut: Schema.optional(Schema.Literal(true)),
  /** Freeze on the frame at `at`/`step` for `hold` seconds at render time. */
  freeze: Schema.optional(Schema.Literal(true)),
  /** Play a span (`[at, until]` or `[at, at + hold]`) at this speed multiplier (> 1 speeds up, < 1 slows down). */
  speed: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  /** Optional ease-in/out ramp duration in seconds for a `speed` edit. */
  ramp: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  /** When it starts, in seconds into the video. */
  at: Schema.optional(EditSeconds),
  /** Start at this step of the render's timeline, by its number or its name (a mark's name, or words of the step). */
  step: Schema.optional(Schema.Union([Nth, Schema.String])),
  /** When it ends, in seconds into the video: a zoom starts moving out, a spotlight or callout fades. */
  until: Schema.optional(EditSeconds),
  /** How long it lasts from its start, in seconds of video. Instead of `until`. */
  hold: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  /** What a changed zoom or spotlight frames, or a changed callout points at: a box in viewport CSS pixels, or a named element. */
  box: Schema.optional(Schema.Union([PageBox, NamedElement])),
  /** The zoom's scale, instead of the one that fits its box. */
  scale: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1))),
  /** A changed caption's or callout's new words, or an added callout's. */
  text: Schema.optional(Schema.String),
  /** A callout's style: `arrow` points at its element, `box` draws round it. */
  style: Schema.optional(CalloutStyle),
  /** The side of its element a callout's label goes on. */
  side: Schema.optional(CalloutSide),
});
export interface Edit extends Types.DeepMutable<typeof Edit.Type> {}

export const OutputConfig = Schema.Struct({
  /** Output video width in pixels. Default 1920. */
  width: Schema.Finite,
  /** Output video height in pixels. Default 1080. */
  height: Schema.Finite,
  /** Output frames per second. Default 60. A GIF uses `gif.fps` instead, and a WebP `webp.fps`. */
  fps: Schema.Finite,
  /**
   * Container/codec or interactive export format. Default mp4 (H.264). `webm` is VP9. `mov` is
   * QuickTime (ProRes 422 HQ when `codec: "prores"`, otherwise H.264/HEVC). `gif` is a silent GIF,
   * shaped by `gif`, and `webp` a silent animated WebP, shaped by `webp`. `tour`, `mdx`, `md`,
   * and `player` emit interactive non-video outputs and bypass ffmpeg/GPU encoding. An output file
   * ending in `.mp4`, `.mov`, `.webm`, `.gif`, `.webp`, `.html`, `.mdx` or `.md` picks the format
   * itself.
   */
  format: Schema.Literals(["mp4", "mov", "webm", "gif", "webp", "tour", "mdx", "md", "player"]),
  /** Video codec. Default H.264. HEVC uses H.265 with the hvc1 sample entry. `prores` writes ProRes 422 HQ in `.mov`. */
  codec: Schema.Literals(["h264", "hevc", "prores"]),
  /** Constant rate factor for the encoder. Lower is better quality. Default 18. Ignored for a GIF. */
  crf: Schema.Finite,
  /**
   * What encodes an MP4. `x264` selects software encoding with libx264 for H.264 or libx265
   * for HEVC. `videotoolbox` is macOS's hardware encoder, which takes `crf` as the nearest quality of
   * its own. Only `screenplay-gpu` writes with it: where it can't be used (Skia draws the video, the
   * machine is not a Mac, or `lossless` or `maxBytes` is set) software encodes instead and the render
   * warns. `auto` uses `videotoolbox` where available and software encoding elsewhere.
   * Other formats ignore it. Default "auto".
   */
  encoder: Schema.Literals(["auto", "videotoolbox", "x264"]),
  /**
   * Encode without loss: x264 at `-qp 0`, lossless x265 or lossless VP9, so the video holds exactly the frames
   * the compositor drew (BT.709 4:2:0, as always). `crf` is ignored. Files are many times larger,
   * and many players, Safari and QuickTime among them, cannot open the H.264 profile this needs
   * (High 4:4:4 Predictive): it is a master for an editor, not for sharing. Default false.
   */
  lossless: Schema.Boolean,
  /** The GIF a `gif` render writes: its size, frame rate, palette and looping. */
  gif: GifConfig,
  /** The animated WebP a `webp` render writes: its size, frame rate, quality and looping. */
  webp: WebpConfig,
  /**
   * Also write the take's captions as subtitles next to the file: `"vtt"`, `"srt"` or both,
   * `demo.mp4` -> `demo.vtt`. Each cue starts and ends where the caption fades in and out in the
   * file. A take with no captions writes none. Default none.
   */
  subtitles: Schema.optional(
    Schema.Union([SubtitleFormat, Schema.mutable(Schema.Array(SubtitleFormat))]),
  ),
  /**
   * The most the file may weigh. A video's bitrate is capped to fit; a GIF or WebP that comes out
   * larger is made again at a lower frame rate and size until it fits. Not with `lossless`. A GIF
   * or WebP is held to 10 MB, GitHub's image limit, unless this says otherwise; `false` lifts every limit.
   */
  maxBytes: Schema.optional(Schema.Union([ByteSize, Schema.Literal(false)])),
  /** Parallel render workers. Default: CPU count minus 2, capped at 6. */
  workers: Schema.optional(Schema.Finite),
  /** Blur fast camera and cursor moves the way a real camera's shutter would. */
  motionBlur: MotionBlurConfig,
});
export interface OutputConfig extends Types.DeepMutable<typeof OutputConfig.Type> {}

export const WindowStyle = Schema.Literals(["macos", "minimal"]);

export const WindowConfig = Schema.Struct({
  /** `macos` draws traffic lights; `minimal` a plain bar. */
  style: WindowStyle,
  /** Dark title bar. Default false. */
  dark: Schema.Boolean,
  /** Show the page's address in the bar. Default true. */
  url: Schema.Boolean,
});
export interface WindowConfig extends Types.DeepMutable<typeof WindowConfig.Type> {}

export const ShadowConfig = Schema.Struct({
  blur: Schema.Finite,
  offsetY: Schema.Finite,
  color: Schema.String,
});
export interface ShadowConfig extends Types.DeepMutable<typeof ShadowConfig.Type> {}

const FrameShadow = Schema.Union([ShadowConfig, Schema.Literal(false)]);

export const DeviceKind = Schema.Literals(["phone", "tablet"]);
export type DeviceKind = typeof DeviceKind.Type;

export const DeviceConfig = Schema.Struct({
  /** Default "phone". */
  kind: DeviceKind,
  /** The body: a graphite rim with a black bezel, or a silver rim with a white one. Default "dark". */
  color: Schema.Literals(["dark", "light"]),
  /**
   * A status bar with the time, signal and battery, in the colour of the page's top edge. `false`
   * leaves it out, for a page that draws its own. A phone on its side has none, as a phone in
   * landscape hides it. Default true.
   */
  statusBar: Schema.Boolean,
  /**
   * How the status bar sits relative to the page: `"above"` (default) places it in its own strip
   * above the page; `"overlay"` draws it over the top of a full-screen page that respects
   * `env(safe-area-inset-*)`.
   */
  statusBarMode: Schema.optional(Schema.Literals(["above", "overlay"])),
  /** Status bar icon style: `"ios"` (default) or `"android"`. */
  platform: Schema.optional(Schema.Literals(["ios", "android"])),
  /** The time in the status bar. Default "9:30". Use "9:41" for clean store screenshots/videos. */
  time: Schema.String,
  /** Battery fill percentage, 0 to 100. Default 80 (pass 100 for store-ready chrome). */
  battery: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  /** A phone's camera cutout: a round `hole` or a `pill`. A tablet's camera sits in its bezel. Default "hole". */
  camera: Schema.Literals(["hole", "pill"]),
  /** The bar along the bottom of the screen. Default true. */
  homeIndicator: Schema.Boolean,
});
export interface DeviceConfig extends Types.DeepMutable<typeof DeviceConfig.Type> {}

export const LogoPosition = Schema.Literals([
  "top-left",
  "top-right",
  "bottom-left",
  "bottom-right",
]);
export type LogoPosition = typeof LogoPosition.Type;

export const LogoConfig = Schema.Struct({
  /** Image file (PNG, JPEG, WebP) drawn in a corner of the frame. */
  path: Schema.String,
  /** Corner anchor. Default "bottom-right". */
  position: Schema.optional(LogoPosition),
  /** Logo height in composition px (scaled by `uiBase`). Default 36. */
  height: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  /** Opacity from 0 to 1. Default 0.85. */
  opacity: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  /** Distance from the chosen corner in composition px (scaled by `uiBase`). Default 28. */
  margin: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
});
export interface LogoConfig extends Types.DeepMutable<typeof LogoConfig.Type> {}

const NonNegative = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const Pip = Schema.Struct({
  path: Schema.NonEmptyString,
  /** Default "bottom-right". */
  position: Schema.optional(
    Schema.Literals(["bottom-right", "bottom-left", "top-right", "top-left"]),
  ),
  /** Side in composition pixels, capped at 45% of the shorter output side. Default 200. */
  size: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  /** Default "circle". A squircle has rounded corners with a radius of 24% of the side. */
  shape: Schema.optional(Schema.Literals(["circle", "squircle"])),
  /** Inset from both edges in composition pixels. Default 28. */
  margin: Schema.optional(NonNegative),
  /** Stroke width in composition pixels. Default 3. Set to 0 for no border. */
  border: Schema.optional(NonNegative),
  /** CSS colour of the stroke. Default "rgba(255,255,255,0.88)". */
  borderColor: Schema.optional(Schema.String),
  /** Draw a soft drop shadow. Default true. */
  shadow: Schema.optional(Schema.Boolean),
  /** Seconds to skip at the start of the clip, including its audio. Default 0. */
  startAt: Schema.optional(NonNegative),
  /** Audio gain for MP4 and WebM. Default 1. Set to 0 to mute. */
  volume: Schema.optional(NonNegative),
});

export const ReflowMode = Schema.Literals(["auto", "track-element", "contain-branded"]);
export type ReflowMode = typeof ReflowMode.Type;

export const SafeZoneName = Schema.Literals(["none", "reels", "shorts", "tiktok", "linkedin"]);
export type SafeZoneName = typeof SafeZoneName.Type;

export const FrameConfig = Schema.Struct({
  /**
   * Picture-in-picture video, as a path or a clip with a custom look. Plays from the start of
   * the output, including time behind title cards, and disappears when the clip ends.
   */
  pip: Schema.optional(Schema.Union([Schema.NonEmptyString, Pip])),
  /** Padding around the browser content, in output pixels. Default 96. */
  padding: Schema.Finite,
  /** CSS color, gradient, preset name (`midnight`, `aurora`, ...), or `{ image: "path" }`. Default a soft gradient. */
  background: Schema.Union([
    Schema.String,
    Schema.Struct({
      image: Schema.String,
      fit: Schema.optional(Schema.Literals(["cover", "contain"])),
    }),
  ]),
  /** Corner logo or watermark image path or config. */
  logo: Schema.optional(Schema.Union([Schema.String, LogoConfig])),
  /** Corner radius of the browser content, in output pixels. Default 16. */
  borderRadius: Schema.Finite,
  /** Drop shadow behind the content. `false` disables. */
  shadow: FrameShadow,
  /** Let the window cast a shifting, softer shadow as the camera lifts and rotates. */
  dynamicShadow: Schema.optional(Schema.Boolean),
  backdropMotion: Schema.optional(
    Schema.Struct({
      /** Fraction of camera travel and zoom, from fixed (0) to locked to the page (1). */
      parallax: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
      /** Triangular dither strength from 0 to 1. */
      grain: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
      /** Slowly move the background's gradient mesh. */
      animatedMesh: Schema.optional(Schema.Boolean),
    }),
  ),
  /**
   * Tilt the page (or device frame, when `frame.device` is set) with zooms and pans. Default false.
   * `true` uses up to 5 degrees and a perspective distance of 1400 output pixels.
   */
  tilt: Schema.optional(
    Schema.Union([
      Schema.Boolean,
      Schema.Struct({
        maxDeg: Schema.optional(Schema.Finite),
        perspective: Schema.optional(Schema.Finite),
      }),
    ]),
  ),
  /**
   * Draw the page inside a browser window with a title bar. `"macos"` or `"minimal"` for the
   * defaults, an object to tune it, `"native"` to keep a native desktop app's own title bar
   * (corners masked, shadow and background added, no synthetic bar), or `false` for the bare page.
   * Default false (native takes default to `"native"`).
   */
  window: Schema.Union([
    Schema.Literal(false),
    Schema.Literal("native"),
    WindowStyle,
    WindowConfig.mapFields(Struct.map(Schema.optional)),
  ]),
  /**
   * Draw the page on the screen of a generic phone or tablet instead of in a browser window:
   * `"phone"` or `"tablet"` for the defaults, an object to tune it, `false` for none. The screen
   * takes the page's shape, the body sits centred inside `padding`, and camera zooms happen on the
   * screen while the body stays still. It replaces `window`, and `fit: "fill"` draws no device.
   * Default false.
   */
  device: Schema.Union([
    Schema.Literal(false),
    DeviceKind,
    DeviceConfig.mapFields(Struct.map(Schema.optional)),
  ]),
  /**
   * `contain` (default) shows the whole page inside the padded frame. `fill` crops the page to
   * fill the output and pans to follow the cursor, or holds on a zoom's target while one is on: use
   * it for 9:16 and 1:1 cuts of a 16:9 capture.
   */
  fit: Schema.Literals(["contain", "fill"]),
  /**
   * Subject-aware multi-aspect reflow strategy for narrow outputs (`9:16`, `1:1`, `4:5`).
   * `auto` tracks the active element when it fits cleanly and falls back to `contain-branded`
   * when a wide dialog or table exceeds the narrow crop width.
   */
  reflow: Schema.optional(ReflowMode),
  /**
   * Social platform UI safe-zone preset that clears captions, logos, and contained cards from
   * platform chrome overlays (Reels, Shorts, TikTok, LinkedIn).
   */
  safeZone: Schema.optional(SafeZoneName),
});
export interface FrameConfig extends Types.DeepMutable<typeof FrameConfig.Type> {}

export const CaptionsConfig = Schema.Struct({
  /** Kinetic captions accent each spoken word in turn. Default pill. */
  style: Schema.optional(Schema.Literals(["pill", "kinetic"])),
  /** Font size in output px at 1080p. Default 36. */
  fontSize: Schema.Finite,
  /** Default bottom. */
  position: Schema.Literals(["bottom", "top"]),
  /** Distance from the frame edge as a fraction of output height. Default 0.06. */
  offset: Schema.Finite,
  /** Widest a caption gets, as a fraction of output width, before it wraps. Default 0.72. */
  maxWidth: Schema.Finite,
});
export interface CaptionsConfig extends Types.DeepMutable<typeof CaptionsConfig.Type> {}

export const TitleCardAlign = Schema.Literals(["center", "left"]);
export type TitleCardAlign = typeof TitleCardAlign.Type;

export const TitleCard = Schema.Struct({
  title: Schema.String,
  subtitle: Schema.optional(Schema.String),
  /** How long the card is on screen, including its fade, ms. Default 2400. */
  duration: Schema.optional(Schema.Finite),
  /** Optional logo image path drawn on the card. */
  logo: Schema.optional(Schema.String),
  /** Optional call-to-action button label (e.g. "Try it free"). */
  ctaLabel: Schema.optional(Schema.String),
  /** Optional call-to-action URL displayed alongside or below the button. */
  ctaUrl: Schema.optional(Schema.String),
  /** Optional short eyebrow badge pill (e.g. "NEW IN V2"). */
  badge: Schema.optional(Schema.String),
  /** Horizontal text and element alignment. Default "center". */
  align: Schema.optional(TitleCardAlign),
});
export interface TitleCard extends Types.DeepMutable<typeof TitleCard.Type> {}

export const CardsConfig = Schema.Struct({
  /** Stagger the title and subtitle. Omit for the original whole-card fade. */
  entrance: Schema.optional(Schema.Literals(["fade", "spring", "slide-up"])),
  /** A title card before the first frame, fading into the video. */
  intro: Schema.optional(Schema.Union([TitleCard, Schema.Literal(false)])),
  /** A card after the last frame, fading in over it. */
  outro: Schema.optional(Schema.Union([TitleCard, Schema.Literal(false)])),
});
export interface CardsConfig extends Types.DeepMutable<typeof CardsConfig.Type> {}

export const ProgressBarConfig = Schema.Struct({
  /** Vertical edge anchor. Default "bottom". */
  position: Schema.optional(Schema.Literals(["top", "bottom"])),
  /** Bar thickness in composition px (scaled by `uiBase`). Default 4. */
  height: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  /** Filled bar color. Default the theme's `accent`, or "#ffffff". */
  color: Schema.optional(Schema.String),
  /** Unfilled track color. Default "rgba(255,255,255,0.22)". */
  trackColor: Schema.optional(Schema.String),
  /** Show a compact label pill for the active chapter segment. Default false. */
  labels: Schema.optional(Schema.Boolean),
});
export interface ProgressBarConfig extends Types.DeepMutable<typeof ProgressBarConfig.Type> {}

export const ChaptersConfig = Schema.Struct({
  /**
   * How one chapter gives way to the next in a take recorded in chapters: `"cut"`, `"card"` (a
   * title card naming the next chapter), a held crossfade or an overlap of live frames. Default "cut".
   */
  transition: Schema.Literals(["cut", "card", "fade", "whip-pan", "slide", "zoom-through"]),
  /** How long a card, fade or live overlap lasts, ms. Default 2400 for a card, its fades included, and 500 for a fade. */
  duration: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  /** Draw an animated segmented progress bar along the top or bottom edge. Default false. */
  progressBar: Schema.optional(Schema.Union([Schema.Boolean, ProgressBarConfig])),
  /** Record independent chapters (with their own `setup`) concurrently in separate tabs. Default true. */
  parallel: Schema.Boolean,
});
export interface ChaptersConfig extends Types.DeepMutable<typeof ChaptersConfig.Type> {}

/**
 * A local text-to-speech command: one string, split into words as a shell would split it but never
 * run by one, or the words themselves. It must write its audio to `{out}`.
 */
export const VoiceCommand = Schema.Union([
  Schema.String,
  Schema.mutable(Schema.Array(Schema.String)),
]).check(
  Schema.makeFilter((c) => (typeof c === "string" ? c : c.join(" ")).includes("{out}"), {
    expected:
      'a command that writes its audio to {out}, such as "piper --model en.onnx --output_file {out}"',
  }),
);
export type VoiceCommand = Types.DeepMutable<typeof VoiceCommand.Type>;

export const VoiceoverConfig = Schema.Struct({
  /** The voice: a name `say -v '?'` lists, or what a command's `{voice}` gets. Default the system's. */
  voice: Schema.optional(Schema.String),
  /** Speaking rate in words per minute, as `say -r` takes it, or what a command's `{rate}` gets. Default the engine's. */
  rate: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 50, maximum: 600 }))),
  /**
   * A local text-to-speech command to speak with instead of macOS `say`, such as Piper or
   * espeak-ng. It is run without a shell. `{out}` is the file it writes; `{text}` is the line, as
   * one argument, and without `{text}` the line goes to its stdin; `{voice}` and `{rate}` are the
   * settings above.
   */
  command: Schema.optional(VoiceCommand),
  /** Speech volume, 0 to 4. Default 1. */
  volume: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 4 }))),
  /** Speak each caption's words. `false` speaks only the `s.say()` lines. Default true. */
  captions: Schema.optional(Schema.Boolean),
});
export interface VoiceoverConfig extends Types.DeepMutable<typeof VoiceoverConfig.Type> {}

export const AudioConfig = Schema.Struct({
  /** Background music file, looped to the video's length and faded out at the end. */
  music: Schema.optional(Schema.Union([Schema.String, Schema.Literal(false)])),
  /** Music volume, 0 to 1. Default 0.35. */
  musicVolume: Schema.Finite,
  /** Fade the music in over this many ms. Default 600. */
  fadeIn: Schema.Finite,
  /** Fade the music out over the last this many ms. Default 1800. */
  fadeOut: Schema.Finite,
  /** Synthesize tactile click sound effects on mouse clicks. Default false. */
  clicks: Schema.optional(
    Schema.Union([
      Schema.Boolean,
      Schema.Struct({
        volume: Schema.optional(Schema.Finite),
        style: Schema.optional(Schema.Literals(["subtle", "crisp"])),
      }),
    ]),
  ),
  /** Synthesize tactile keystroke sound effects on key presses and typing. Default false. */
  keys: Schema.optional(
    Schema.Union([
      Schema.Boolean,
      Schema.Struct({
        volume: Schema.optional(Schema.Finite),
        style: Schema.optional(Schema.Literals(["soft", "mechanical"])),
      }),
    ]),
  ),
});
export interface AudioConfig extends Types.DeepMutable<typeof AudioConfig.Type> {}

export const CursorSizePreset = Schema.Literals(["small", "default", "large", "xl"]);
export type CursorSizePreset = typeof CursorSizePreset.Type;
export const CursorSpeedPreset = Schema.Literals(["slow", "normal", "fast"]);
export type CursorSpeedPreset = typeof CursorSpeedPreset.Type;

export const CursorConfig = Schema.Struct({
  /** Override the mouse cursor shape and animate its tilt and press. */
  variant: Schema.optional(Schema.Literals(["arrow", "pointer", "ibeam", "grab", "grabbing"])),
  /** Draw a synthetic cursor in post. Default true. */
  enabled: Schema.Boolean,
  /**
   * Cursor size. A preset (`small` 24, `default` 36, `large` 48, `xl` 64) or an explicit height in
   * output pixels at 1080p; scales with the output resolution. Default "default".
   */
  size: Schema.Union([CursorSizePreset, Schema.Finite]),
  /**
   * Cursor style. `touch` is a soft round indicator that shows only while a tap is down and fades
   * after it, as a finger would. `auto` (default) is `touch` for a take recorded with
   * `viewport.hasTouch`, and `arrow` otherwise.
   */
  style: Schema.Literals(["auto", "arrow", "dot", "touch"]),
  /** Draw an expanding ring on clicks. Default true. */
  clickRipple: Schema.Boolean,
  /** Shrink the cursor slightly while the button is held. Default true. */
  clickScale: Schema.Boolean,
  /** Cursor colour for the `dot` style / accent. */
  color: Schema.String,
});
export interface CursorConfig extends Types.DeepMutable<typeof CursorConfig.Type> {}

const SpringPreset = Schema.Literals(["snappy", "smooth", "gentle"]);
const Spring = Schema.Union([
  Schema.Boolean,
  SpringPreset,
  Schema.Struct({
    preset: Schema.optional(SpringPreset),
    stiffness: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
    damping: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
    mass: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  }),
]);

export const ZoomConfig = Schema.Struct({
  /** Use physical springs for all camera moves. A preset may be tuned per parameter. */
  spring: Schema.optional(Spring),
  /** Zoom onto clicks and typing. Set true for the defaults, or tune individual settings. Default false. */
  auto: Schema.optional(
    Schema.Union([
      Schema.Boolean,
      Schema.Struct({
        /** Desired magnification, capped by maxScale and the space the target needs. */
        scale: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1))),
        /** Seconds to hold after the last action. Defaults to autoHold in seconds (1.4). */
        dwell: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
        /** Space on each side of the focused element in CSS pixels. Default 32, less on phones. */
        padding: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
        onClicks: Schema.optional(Schema.Boolean),
        onTyping: Schema.optional(Schema.Boolean),
        /** Keep the zoom if another action follows within this many seconds of the hold. Default 0.8. */
        minGap: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
      }),
    ]),
  ),
  /** Scale used by automatic zooms. Default 1.55. */
  autoScale: Schema.Finite,
  /** How long an automatic zoom stays after the last interaction before easing out, in ms. Default 1400. */
  autoHold: Schema.Finite,
  /** How far ahead of a click the automatic zoom starts, in ms, so the camera is already in when the click lands. Default 600. */
  autoLead: Schema.Finite,
  /** Default transition duration for zoom moves, in ms. Default 700. */
  duration: Schema.Finite,
  /** Default easing for zoom moves. */
  easing: Easing,
  /** Maximum allowed scale. Default 3. */
  maxScale: Schema.Finite,
  /** Margin, as a fraction of the viewport, kept around an element when zooming onto it. Default 0.12. */
  margin: Schema.Finite,
  /** Keep the cursor in view by panning while an automatic zoom is on. Default true. A zoom from `s.zoom()` pans only with `{ follow: true }`. */
  followCursor: Schema.Boolean,
});
export interface ZoomConfig extends Types.DeepMutable<typeof ZoomConfig.Type> {}

export const MotionConfig = Schema.Struct({
  /** Cursor travel speed: a preset (`slow` 0.6, `normal` 0.9, `fast` 1.6 CSS px per ms) or a number. Default "normal". */
  cursorSpeed: Schema.Union([CursorSpeedPreset, Schema.Finite]),
  /** Minimum cursor travel duration in ms. Default 350. */
  minMoveDuration: Schema.Finite,
  /** Maximum cursor travel duration in ms. Default 1600. */
  maxMoveDuration: Schema.Finite,
  /** Cursor path easing. */
  easing: Easing,
  /** How long the mouse button is held on a click, in ms. Default 90. */
  clickHold: Schema.Finite,
  /** Default typing speed in words per minute. Default 220. */
  wpm: Schema.Finite,
  /** Random variation of per-key delay, 0 to 1. Default 0.35. */
  typingJitter: Schema.Finite,
  /** Default scroll duration in ms. Default 600. */
  scrollDuration: Schema.Finite,
});
export interface MotionConfig extends Types.DeepMutable<typeof MotionConfig.Type> {}

/**
 * How a wait appears in the finished video.
 * - `"keep"` (default): shown in full, real time. Waiting is the default so a slow step
 *   such as provisioning is visible rather than silently cut.
 * - `"trim"`: shortened to `idleTrim.keep`.
 * - a number: time-lapse, played that many times faster (`8` = 8x). 1 or less plays in real time.
 */
export const WaitEdit = Schema.Union([
  // A string is checked against the names only, so this is all a bad one is told.
  Schema.Literals(["trim", "keep"]).annotate({ expected: '"trim", "keep" or a number' }),
  Schema.Finite,
]);
export type WaitEdit = typeof WaitEdit.Type;

export const IdleTrimConfig = Schema.Struct({
  /**
   * Master switch for trimming. Waits play in real time by default; this only governs
   * waits that explicitly ask to be trimmed with `edit: "trim"`. Default true.
   */
  enabled: Schema.Boolean,
  /** Idle stretches longer than this (ms) are shortened. Default 1500. */
  threshold: Schema.Finite,
  /** What an idle stretch is shortened to, in ms. Default 600. */
  keep: Schema.Finite,
  /**
   * Never cut inside a camera animation, or speed one up in a time-lapse. A cut that overlaps
   * a zoom would otherwise jump the camera mid-move, which reads as a broken zoom. Default true.
   */
  protectCamera: Schema.Boolean,
});
export interface IdleTrimConfig extends Types.DeepMutable<typeof IdleTrimConfig.Type> {}

/**
 * How the render plays a loading indicator the take logged: a spinner, a skeleton, `aria-busy`, a
 * progress bar with no value. A viewer reads one as "the app is working" in a fraction of a second,
 * so seconds of it on screen read as the video stalling.
 */
export const LoadingConfig = Schema.Struct({
  /** How many times faster a loading span plays. 1 or less plays it in real time. Default 4. */
  speed: Schema.Finite,
  /** Spans shorter than this, in ms of the take, play in real time. Default 1000. */
  minDuration: Schema.Finite,
  /**
   * How long, in ms of the video, the pace takes to rise from real time to `speed` as the span
   * starts, and to fall back as it ends, so the change of pace never jumps. 0 jumps. Default 250.
   */
  ramp: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
});
export interface LoadingConfig extends Types.DeepMutable<typeof LoadingConfig.Type> {}

const Loading = Schema.Union([LoadingConfig, Schema.Literal(false)]);

export const ColorScheme = Schema.Literals(["light", "dark"]);

/**
 * Playwright's storage state itself, as `context.storageState()` returns it. Its cookies and
 * origins are passed to Playwright as they are, so they are not checked here.
 */
export const StorageState = Schema.Struct({
  cookies: Schema.mutable(Schema.Array(Schema.Any)),
  origins: Schema.mutable(Schema.Array(Schema.Any)),
});

export const BrowserConfig = Schema.Struct({
  /** Path to a Chromium/Chrome executable. Defaults to the Playwright-managed Chromium. */
  executablePath: Schema.optional(Schema.String),
  /** Run with a visible window (only useful on machines with a display). Default false. */
  headless: Schema.Boolean,
  /**
   * Playwright storage state (cookies, localStorage, IndexedDB): the path of a file, as
   * `screenplay login` saves it, or the state itself as an object.
   */
  storageState: Schema.optional(Schema.Union([Schema.String, StorageState])),
  /** Persistent user data directory. Enables a real profile with extensions and all storage. */
  userDataDir: Schema.optional(Schema.String),
  /** Extra Chromium args. */
  args: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  /** Locale, timezone, colour scheme passthrough. */
  locale: Schema.optional(Schema.String),
  timezoneId: Schema.optional(Schema.String),
  colorScheme: Schema.optional(ColorScheme),
  /** Default timeout for locators and navigation in ms. Default 15000. */
  timeout: Schema.Finite,
  /** Rewrite target=_blank links so navigation stays in the recorded tab. Default true. */
  sameTabLinks: Schema.Boolean,
});
export interface BrowserConfig extends Types.DeepMutable<typeof BrowserConfig.Type> {}

export const CapturePacing = Schema.Literals(["fast", "realtime"]);
export type CapturePacing = typeof CapturePacing.Type;

export const CaptureConfig = Schema.Struct({
  /** Image format for raw captured frames. jpeg is much faster at high resolutions. Default jpeg. */
  format: Schema.Literals(["jpeg", "png"]),
  /** JPEG quality 0-100. Default 92. */
  quality: Schema.Finite,
  /**
   * `screencast` takes the frames the page paints, on the wall clock. `deterministic` has
   * Chromium draw one frame for each 1/fps second of page time, and runs the page's clock only
   * between frames, so no frame is dropped; the take runs slower than real time when frames take
   * longer to draw. Deterministic needs Linux and the headless shell, and launches its own
   * browser. Default screencast.
   */
  mode: Schema.Literals(["screencast", "deterministic"]),
  /** Frames a second of page time in deterministic mode. Default 60. */
  fps: Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 120 })),
  /**
   * How recording paces synthetic steps (cursor moves, typing, pauses, pure camera/overlay events):
   * `"fast"` (default) advances a virtual timeline clock during quiet/synthetic beats so takes
   * capture 4-8x faster than real time while keeping identical 60fps pacing in post. `"realtime"`
   * sleeps in wall time for every beat (use for external live-clock/WebRTC sync).
   */
  pacing: CapturePacing,
});
export interface CaptureConfig extends Types.DeepMutable<typeof CaptureConfig.Type> {}

export const KeysConfig = Schema.Struct({
  /**
   * Which key presses get an on-screen overlay.
   * `shortcuts`: chords and special keys from press() only. `all`: also typed text, except while
   * anything is redacted.
   * `manual`: only steps that pass `showKeys: true`. `off`: never.
   */
  mode: Schema.Literals(["shortcuts", "all", "manual", "off"]),
  /** How long a shortcut stays visible after the last key, ms. Default 1200. */
  hold: Schema.Finite,
  /** Typed characters closer together than this join one pill, ms. Default 900. */
  gap: Schema.Finite,
  /** Glyph style: ⌘ ⌥ ⌃ ⇧ for mac, Ctrl/Alt/Win for windows. Default mac. */
  platform: Schema.Literals(["mac", "windows"]),
  /** Vertical placement. Default bottom. */
  position: Schema.Literals(["bottom", "top"]),
  /** Distance from the frame edge as a fraction of output height. Default 0.1. */
  offset: Schema.Finite,
  /** Font size in output px at 1080p. Default 34. */
  fontSize: Schema.Finite,
});
export interface KeysConfig extends Types.DeepMutable<typeof KeysConfig.Type> {}

export const ExploreConfig = Schema.Struct({
  /** Where `screenplay explore` writes the inventory index. Default ".screenplay/inventory.json". */
  index: Schema.String,
  /** Max elements to inventory per page. Default 250. */
  max: Schema.Finite,
  /** Scroll the page while inventorying so off-screen elements are included. Default true. */
  scroll: Schema.Boolean,
});
export interface ExploreConfig extends Types.DeepMutable<typeof ExploreConfig.Type> {}

export const DryRunConfig = Schema.Struct({
  /** Scale screenshots down by this factor for cheaper contact sheets. Default 0.5. */
  scale: Schema.Finite,
  /** Emit a single contact sheet image. Default true. */
  contactSheet: Schema.Boolean,
  /** Columns in the contact sheet. Default 3. */
  columns: Schema.Finite,
});
export interface DryRunConfig extends Types.DeepMutable<typeof DryRunConfig.Type> {}

/** A scenario's RegExp, which a config written in TypeScript may give where a name or a text goes. */
const RegExpValue = Schema.declare((u: unknown): u is RegExp => u instanceof RegExp, {
  expected: "a RegExp",
});

/**
 * Something a take hides, as a scenario config names it: a CSS selector, which covers every
 * element it matches, including ones that appear later; a `{ role, name }`; or a `{ text }`.
 */
export const RedactTarget = Schema.Union([
  Schema.String,
  Schema.Struct({
    role: Schema.String,
    name: Schema.Union([Schema.String, RegExpValue]),
    exact: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    text: Schema.Union([Schema.String, RegExpValue]),
    exact: Schema.optional(Schema.Boolean),
  }),
]);
export type RedactTarget = typeof RedactTarget.Type;

export const RedactStyle = Schema.Literals(["blur", "pixelate", "solid", "replace"]);
export type RedactStyle = typeof RedactStyle.Type;

/** A box a render hides, for a take recorded without the redaction it needed. */
export const RedactBox = Schema.Struct({
  /** The box, in viewport CSS pixels, as `screenplay frame` draws its grid. */
  box: PageBox,
  /** Seconds into the video it starts, as `screenplay frame --at` counts them. Default the start. */
  from: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Seconds into the video it ends. Default the end. */
  until: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
});
export interface RedactBox extends Types.DeepMutable<typeof RedactBox.Type> {}

export const RedactConfig = Schema.Struct({
  auto: Schema.optional(AutoPii),
  /** `blur` (default) smears what is hidden, `pixelate` turns it to blocks, `solid` paints over it. */
  style: Schema.optional(RedactStyle),
  /**
   * How strong, in page CSS pixels: the blur's radius, or the size of a block. Never less than a
   * third of the hidden box's height, so large text is hidden as well as small. Default 12.
   */
  amount: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  /** What the take hides for its whole length, as `s.redact()` would from its first step. */
  targets: Schema.optional(Schema.mutable(Schema.Array(RedactTarget))),
  /** Boxes the render hides, on any take. Saved with the look like any other; `[]` drops them. */
  boxes: Schema.optional(Schema.mutable(Schema.Array(RedactBox))),
});
export interface RedactConfig extends Types.DeepMutable<typeof RedactConfig.Type> {}

export const CalloutsConfig = Schema.Struct({
  /** `arrow` (default) points at the element from its label; `box` draws round it, the label on its edge. */
  style: CalloutStyle,
  /** The arrow's or the box's colour. Default the theme's `accent`, "#ffb020". */
  color: Schema.optional(Schema.String),
  /** The label's font size in output px at 1080p. Default 28. */
  fontSize: Schema.Finite.check(Schema.isGreaterThan(0)),
});
export interface CalloutsConfig extends Types.DeepMutable<typeof CalloutsConfig.Type> {}

const Callouts = Schema.Union([CalloutsConfig, Schema.Literal(false)]);

/** Writing direction for localized text and subtitles. */
export const TextDirection = Schema.Literals(["ltr", "rtl"]);
export type TextDirection = typeof TextDirection.Type;

/** A single overlay font file or an ordered fallback font stack. */
export const ThemeFont = Schema.Union([Schema.String, Schema.mutable(Schema.Array(Schema.String))]);
export type ThemeFont = Types.DeepMutable<typeof ThemeFont.Type>;

/**
 * One brand look for every overlay: callouts, captions, key pills, title cards and the window
 * bar's title. Each key is optional, and an overlay's own setting (`callouts.color`) wins over it.
 */
export const ThemeConfig = Schema.Struct({
  /**
   * A font file (.ttf, .otf, .woff or .woff2) or ordered fallback font stack for every overlay's
   * text. Relative paths in a scenario's config resolve from the scenario's folder, and anywhere
   * else from the folder screenplay runs in; saved absolute. Default the bundled Inter.
   */
  font: Schema.optional(ThemeFont),
  /** The callout's arrow or box. Default "#ffb020". */
  accent: Schema.optional(Schema.String),
  /** Behind a label's text: callouts, captions and key pills. Default their dark glass, about rgba(14,14,18,0.84). */
  surface: Schema.optional(Schema.String),
  /** A label's text, and a key cap's outline. Default "#ffffff". */
  text: Schema.optional(Schema.String),
  /** A label's corner radius, in output px at 1080p. Default round ends. */
  radius: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
});
export interface ThemeConfig extends Types.DeepMutable<typeof ThemeConfig.Type> {}

/** Per-locale overrides for text direction, fonts, voiceover, and subtitles. */
export const LocaleConfig = Schema.Struct({
  /** Writing direction override for this locale (auto-detected for ar/he/fa/ur/etc. when omitted). */
  dir: Schema.optional(TextDirection),
  /** Font file or ordered fallback font stack for this locale's overlays. */
  font: Schema.optional(ThemeFont),
  /** Voiceover override for this locale (e.g. a locale-appropriate macOS `say` voice or Piper model). */
  voiceover: Schema.optional(Schema.Union([Schema.Boolean, VoiceoverConfig])),
  /** Sidecar subtitle format override for this locale. */
  subtitles: Schema.optional(
    Schema.Union([SubtitleFormat, Schema.mutable(Schema.Array(SubtitleFormat))]),
  ),
});
export interface LocaleConfig extends Types.DeepMutable<typeof LocaleConfig.Type> {}

/** Translation catalog keyed by locale, then message key. */
export const I18nCatalog = Schema.Record(
  Schema.String,
  Schema.Record(Schema.String, Schema.String),
);
export type I18nCatalog = Types.DeepMutable<typeof I18nCatalog.Type>;

/** Multi-language localization settings for recording and post-capture matrix rendering. */
export const I18nConfig = Schema.Struct({
  /** Base/source locale recorded in the take (e.g. `"en"`). */
  defaultLocale: Schema.optional(Schema.String),
  /** Per-locale configuration keyed by BCP 47 locale tag (e.g. `"de"`, `"ja"`, `"ar"`). */
  locales: Schema.optional(Schema.Record(Schema.String, LocaleConfig)),
  /** Path to a JSON catalog file, or an inline `{ [locale]: { [key]: text } }` catalog object. */
  catalog: Schema.optional(Schema.Union([Schema.String, I18nCatalog])),
});
export interface I18nConfig extends Types.DeepMutable<typeof I18nConfig.Type> {}

/**
 * A moment the page's clock starts at: a date and time on the page's own clock (`browser.timezoneId`,
 * or this machine's zone), such as `"2026-03-14T09:30:00"`, or an instant with `Z` or an offset.
 */
export const ClockTime = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?)?$/, {
    expected: 'a date and time such as "2026-03-14T09:30:00"',
  }),
);

export const CleanConfig = Schema.Struct({
  seed: Schema.optional(Schema.Union([Schema.String, Schema.Finite])),
  /**
   * Hide framework dev badges and overlays (Next.js, Vite, Astro, Nuxt, Vue, Svelte, TanStack). A dev
   * error overlay is hidden too, and the take warns about it: the page behind it has an error.
   */
  devTools: Schema.Boolean,
  /** Reject or hide the consent banners of the common consent platforms, before the first frame. */
  cookieBanners: Schema.Boolean,
  /** Keep the text caret on without blinking, so frames of a focused field match from take to take. */
  caret: Schema.Boolean,
  /**
   * Start the page's clock at a fixed moment, from which it runs on as usual: `true` for
   * 2026-06-09 09:30, or a date and time. Relative dates and clocks then read the same in every take.
   */
  clock: Schema.Union([Schema.Boolean, ClockTime]),
});
export interface CleanConfig extends Types.DeepMutable<typeof CleanConfig.Type> {}

/** An app's binary: one path, or one for each OS so a scenario records on both. */
export const AppPath = Schema.Union([
  Schema.String,
  Schema.Struct({ mac: Schema.optional(Schema.String), windows: Schema.optional(Schema.String) }),
]);
export type AppPath = Types.DeepMutable<typeof AppPath.Type>;

/**
 * A desktop app to record instead of a web page: an Electron app (launched hidden with its own
 * Chromium) or a native macOS/Windows app (driven through OS accessibility and captured through
 * ScreenCaptureKit / Windows.Graphics.Capture while you keep working).
 */
export const AppConfig = Schema.Struct({
  /**
   * Which driver to use: `"auto"` (default: Electron hidden when `path` is an Electron app,
   * otherwise native), `"electron"`, or `"native"`.
   */
  driver: Schema.optional(Schema.Literals(["auto", "electron", "native"])),
  /**
   * The app: a macOS `.app` bundle or the binary inside it, or a Windows `.exe`. A string, or
   * `{ mac, windows }` so one scenario records on both. Required for Electron apps; optional for
   * native apps when `bundleId`, `name`, `exe` or `pid` is given.
   */
  path: Schema.optional(AppPath),
  /** macOS bundle identifier for a native app, such as `"com.apple.TextEdit"`. */
  bundleId: Schema.optional(Schema.String),
  /** Running app name (macOS localized name, or Windows exe name without `.exe`). String or `{ mac, windows }`. */
  name: Schema.optional(AppPath),
  /** Windows executable filename or full path for a native app, such as `"notepad.exe"`. */
  exe: Schema.optional(Schema.String),
  /** Process id of an already-running native app window. */
  pid: Schema.optional(Schema.Finite.check(Schema.isInt(), Schema.isGreaterThan(0))),
  /**
   * Passed to an Electron app after screenplay's own flags, such as a folder or a file to open.
   * `{profile}` becomes the take's profile folder, as in `--extensions-dir={profile}/extensions`.
   */
  args: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  /** Set in an Electron app's environment. */
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /**
   * A folder copied as an Electron app's starting profile for every launch, so each take starts from
   * the same state, signed in included. Default a new empty profile. The copy is deleted after the run.
   */
  profile: Schema.optional(Schema.String),
  /**
   * Which window to record when the app opens several: a part of its title (or URL for Electron).
   * Default the first non-DevTools window for Electron, or the largest open window for native apps.
   */
  window: Schema.optional(Schema.String),
  /** How long an Electron app has to open its window, in ms. Default 30000. */
  timeout: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  /**
   * Opt in to Cua Driver routes on macOS for native apps (such as menu items an app disables while
   * in the background). Off by default because Cua can activate the app or drop keystrokes.
   */
  cua: Schema.optional(Schema.Boolean),
});
export interface AppConfig extends Types.DeepMutable<typeof AppConfig.Type> {}

/** Platform for native mobile simulator/emulator recording. */
export const MobilePlatform = Schema.Literals(["ios", "android"]);
export type MobilePlatform = typeof MobilePlatform.Type;

/**
 * An iOS Simulator or Android Emulator to drive and capture via `xcrun simctl` / `idb` or `adb` /
 * `uiautomator`.
 */
export const MobileConfig = Schema.Struct({
  /** Target mobile platform: `"ios"` Simulator or `"android"` Emulator/device. */
  platform: MobilePlatform,
  /** Simulator/emulator device name (e.g. `"iPhone 16 Pro Max"` or `"Pixel_8_API_35"`). */
  device: Schema.optional(Schema.String),
  /** Explicit iOS simulator UDID or Android adb serial. */
  udid: Schema.optional(Schema.String),
  /** Path to `.app` bundle (iOS) or `.apk` (Android) to install before launching. */
  app: Schema.optional(Schema.String),
  /** iOS bundle identifier or Android package name to launch. */
  bundleId: Schema.optional(Schema.String),
  /** Override iOS status bar to clean 9:41 / 100% battery / full signal during the take. Default true. */
  cleanStatusBar: Schema.optional(Schema.Boolean),
  /** Enable Android SystemUI demo mode (09:41 / 100% battery / full wifi) during the take. Default true. */
  demoMode: Schema.optional(Schema.Boolean),
});
export interface MobileConfig extends Types.DeepMutable<typeof MobileConfig.Type> {}

export const ScenarioConfig = Schema.Struct({
  terminal: Schema.optional(TerminalConfig),
  /** Human readable name, used for the output folder. */
  name: Schema.optional(Schema.String),
  /**
   * An Electron app to record instead of a web page. No Chromium is launched, so the browser's
   * executablePath, headless, userDataDir, storageState and args do not apply; `viewport` sizes the
   * app's window.
   */
  app: Schema.optional(AppConfig),
  /**
   * A native iOS Simulator or Android Emulator to record via `xcrun simctl` / `adb`.
   */
  mobile: Schema.optional(MobileConfig),
  viewport: ViewportConfig,
  output: OutputConfig,
  frame: FrameConfig,
  cursor: CursorConfig,
  zoom: ZoomConfig,
  /** Explicit physics takes precedence over zoom.spring. */
  camera: Schema.optional(Schema.Struct({ physics: Schema.Literals(["bezier", "spring"]) })),
  motion: MotionConfig,
  idleTrim: IdleTrimConfig,
  /**
   * Play the take's loading spans faster, easing into and out of the faster pace. `false` plays
   * them in real time. A wait the scenario edits itself (`s.lapse`, `s.trim`, `s.keep`, an `edit`)
   * keeps its own edit.
   */
  loading: Loading,
  browser: BrowserConfig,
  network: Schema.optional(Network),
  capture: CaptureConfig,
  keys: KeysConfig,
  captions: CaptionsConfig,
  cards: CardsConfig,
  audio: AudioConfig,
  dryRun: DryRunConfig,
  explore: ExploreConfig,
  /** Path to the inventory index used to resolve @eNN handles. Default ".screenplay/inventory.json". */
  indexPath: Schema.optional(Schema.String),
  /**
   * The files a render writes when it is not told which: each its own preset and file. Default
   * one file, `<take>/output.<format>`.
   */
  outputs: Schema.optional(Schema.mutable(Schema.Array(OutputSpec))),
  /**
   * Changes to the take's zooms, captions, spotlights and callouts, made at render time, so one in the
   * wrong place needs no new recording. Saved with the look like any other; `[]` drops them.
   */
  edits: Schema.optional(Schema.mutable(Schema.Array(Edit))),
  /**
   * What the take hides. A list of targets: the take hides them for its whole length. An object
   * also sets the style, and boxes a render hides on any take. `false` renders without any
   * redaction, to check what it covers; that render's look is not saved.
   */
  redact: Schema.optional(
    Schema.Union([Schema.Literal(false), Schema.mutable(Schema.Array(RedactTarget)), RedactConfig]),
  ),
  /**
   * How every callout looks. `false` renders the video without any, for labels added in an editor
   * later; it is saved with the look, and a later `callouts: {…}` brings them back.
   */
  callouts: Callouts,
  /** The brand every overlay is drawn in: font, accent, label surface and text, corner radius. */
  theme: ThemeConfig,
  /** Optional brand kit name resolved from `screenplay.config.ts` or `screenplay.brand.json`. */
  brand: Schema.optional(Schema.String),
  /** Optional list of color schemes to capture for dual light/dark bundles. */
  themes: Schema.optional(Schema.mutable(Schema.Array(ColorScheme))),
  /** How a take recorded in chapters joins them. Saved with the look like any other. */
  chapters: ChaptersConfig,
  /**
   * Show the page without what a viewer should not see and what differs from take to take: dev
   * badges and overlays, cookie banners, a blinking caret, a clock that moves on. `true` turns on
   * all four; an object turns on the ones it does not set to false. Default off.
   */
  clean: Schema.optional(
    Schema.Union([Schema.Boolean, CleanConfig.mapFields(Struct.map(Schema.optional))]),
  ),
  /**
   * Speak the take's captions and `s.say()` lines, made on this machine at render time and mixed
   * under the video. `true` or an object turns it on. Nothing is sent anywhere. Default false.
   */
  voiceover: Schema.Union([Schema.Boolean, VoiceoverConfig]),
  /** Multi-language localization settings: default locale, per-locale overrides, and translation catalog. */
  i18n: Schema.optional(I18nConfig),
  /** Optional list of plugin module paths to load for presets, exporters, overlays, frames, cursors, or capture drivers. */
  plugins: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
});
export interface ScenarioConfig extends Types.DeepMutable<typeof ScenarioConfig.Type> {}

/** Deep partial helper for user-facing config. */
export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends (infer U)[]
    ? U[]
    : T[K] extends object
      ? T[K] extends Function
        ? T[K]
        : DeepPartial<T[K]>
      : T[K];
};

export type UserScenarioConfig = DeepPartial<ScenarioConfig>;

type PartialFields<F extends Schema.Struct.Fields> = {
  readonly [K in keyof F]: F[K] extends Schema.Struct<infer G>
    ? Schema.optional<Schema.Struct<PartialFields<G>>>
    : F[K] extends Schema.optionalKey<Schema.Constraint>
      ? F[K]
      : Schema.optional<F[K]>;
};

/**
 * Unions with an object member that a layer may give in part, which is merged into the one below
 * it: `{ frame: { shadow: { blur: 10 } } }` keeps the default shadow's offset and colour.
 */
const mergedUnions = new Map<Schema.Constraint, Schema.Constraint>([
  [
    FrameShadow,
    Schema.Union([ShadowConfig.mapFields(Struct.map(Schema.optional)), Schema.Literal(false)]),
  ],
  [
    Loading,
    Schema.Union([LoadingConfig.mapFields(Struct.map(Schema.optional)), Schema.Literal(false)]),
  ],
  [
    Callouts,
    Schema.Union([CalloutsConfig.mapFields(Struct.map(Schema.optional)), Schema.Literal(false)]),
  ],
]);

const isStruct = (s: Schema.Constraint): s is Schema.Struct<Schema.Struct.Fields> =>
  SchemaAST.isObjects(s.ast) && Predicate.hasProperty(s, "fields");

/**
 * Every key optional, and plain nested objects partial in turn, the way `DeepPartial` types them.
 * A union stays whole, as its type does, except the ones in `mergedUnions`. Built from the full schema so a
 * new field can never be missing here, where decoding would silently drop it.
 */
function partialStruct<F extends Schema.Struct.Fields>(
  struct: Schema.Struct<F>,
): Schema.Struct<PartialFields<F>> {
  const fields: Record<string, Schema.Constraint> = {};
  for (const [key, field] of Object.entries(struct.fields)) {
    fields[key] = SchemaAST.isOptional(field.ast)
      ? field
      : Schema.optional(
          isStruct(field) ? partialStruct(field) : (mergedUnions.get(field) ?? field),
        );
  }
  return Schema.Struct(fields) as unknown as Schema.Struct<PartialFields<F>>;
}

// Pre-release looks called their edit list "camera". Keep the migration error for those lists.
const Camera = Schema.Unknown.check(
  Schema.makeFilter((v) =>
    Array.isArray(v) ? 'is now called "edits": rename the key and keep the list as it is' : true,
  ),
).pipe(Schema.decodeTo(ScenarioConfig.fields.camera));

/** What a scenario, `--config` or a saved look may set: any part of the config. */
export const UserScenarioConfig = Schema.Struct({
  ...partialStruct(ScenarioConfig).fields,
  camera: Schema.optional(Camera),
});

const decodeUser = Schema.decodeUnknownEffect(UserScenarioConfig);

/**
 * Check config from outside the program (a `--config` flag, a file, a daemon argument) before
 * it is merged. Unknown keys are dropped. `source` names the input in the message.
 */
export const decodeUserConfig = Effect.fnUntraced(function* (
  input: unknown,
  source = "The config",
): Effect.fn.Return<UserScenarioConfig, ConfigError> {
  return yield* decodeUser(input, { errors: "all", reportInput: true }).pipe(
    Effect.mapError((e) => {
      const { text, path } = describeIssue(e.issue);
      return new ConfigError({ message: `${source} is not valid: ${text}.`, path });
    }),
  );
});

/** {@link decodeUserConfig} for code outside Effect. Throws the `ConfigError`. */
export const decodeUserConfigSync = (input: unknown, source?: string): UserScenarioConfig =>
  Effect.runSync(decodeUserConfig(input, source));
