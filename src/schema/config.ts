/**
 * The scenario config as schemas. The config types in `../types.ts` are derived from these, so
 * a field added here is typed and checked in one place.
 */
import { Effect, Predicate, Schema, SchemaAST, Struct } from "effect";
import type { Types } from "effect";
import { ConfigError } from "../errors.js";
import { describeIssue } from "./issue.js";

export const EasingName = Schema.Literals(["linear", "smooth", "snappy", "spring", "easeOut", "easeIn"]);
export type EasingName = typeof EasingName.Type;
/** A named curve, or a cubic bezier's four control values. */
export const Easing = Schema.Union([EasingName, Schema.mutable(Schema.Tuple([Schema.Number, Schema.Number, Schema.Number, Schema.Number]))]);
export type Easing = Types.DeepMutable<typeof Easing.Type>;
export const isEasing = Schema.is(Easing);

export const ViewportConfig = Schema.Struct({
  /** CSS pixel width of the browser viewport. Default 1920. */
  width: Schema.Number,
  /** CSS pixel height of the browser viewport. Default 1080. */
  height: Schema.Number,
  /** Device scale factor. 2 gives a crisp "retina" capture and headroom for zoom. Default 2. */
  deviceScaleFactor: Schema.Number,
});
export interface ViewportConfig extends Types.DeepMutable<typeof ViewportConfig.Type> {}

export const MotionBlurConfig = Schema.Struct({
  /** Default true. */
  enabled: Schema.Boolean,
  /** Most sub-frames averaged per output frame. Slow moves use fewer. Default 16. */
  samples: Schema.Number,
  /** Fraction of a frame the shutter is open, 0 to 1. 0.5 is a film camera's 180 degrees. Default 0.35. */
  shutter: Schema.Number,
});
export interface MotionBlurConfig extends Types.DeepMutable<typeof MotionBlurConfig.Type> {}

export const OutputConfig = Schema.Struct({
  /** Output video width in pixels. Default 1920. */
  width: Schema.Number,
  /** Output video height in pixels. Default 1080. */
  height: Schema.Number,
  /** Output frames per second. Default 60. */
  fps: Schema.Number,
  /** Container/codec. Default mp4 (H.264). */
  format: Schema.Literals(["mp4", "webm"]),
  /** Constant rate factor for the encoder. Lower is better quality. Default 18. */
  crf: Schema.Number,
  /**
   * Encode without loss: x264 at `-qp 0`, or lossless VP9, so the video holds exactly the frames
   * the compositor drew (BT.709 4:2:0, as always). `crf` is ignored. Files are many times larger,
   * and many players, Safari and QuickTime among them, cannot open the H.264 profile this needs
   * (High 4:4:4 Predictive): it is a master for an editor, not for sharing. Default false.
   */
  lossless: Schema.Boolean,
  /** Parallel render workers. Default: CPU count minus 2, capped at 6. */
  workers: Schema.optional(Schema.Number),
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
  blur: Schema.Number,
  offsetY: Schema.Number,
  color: Schema.String,
});
export interface ShadowConfig extends Types.DeepMutable<typeof ShadowConfig.Type> {}

const FrameShadow = Schema.Union([ShadowConfig, Schema.Literal(false)]);

export const FrameConfig = Schema.Struct({
  /** Padding around the browser content, in output pixels. Default 96. */
  padding: Schema.Number,
  /** CSS color, gradient, or `{ image: "path" }`. Default a soft gradient. */
  background: Schema.Union([
    Schema.String,
    Schema.Struct({ image: Schema.String, fit: Schema.optional(Schema.Literals(["cover", "contain"])) }),
  ]),
  /** Corner radius of the browser content, in output pixels. Default 16. */
  borderRadius: Schema.Number,
  /** Drop shadow behind the content. `false` disables. */
  shadow: FrameShadow,
  /**
   * Draw the page inside a browser window with a title bar. `"macos"` or `"minimal"` for the
   * defaults, an object to tune it, `false` for the bare page. Default false.
   */
  window: Schema.Union([
    Schema.Literal(false),
    WindowStyle,
    WindowConfig.mapFields(Struct.map(Schema.optional)),
  ]),
  /**
   * `contain` (default) shows the whole page inside the padded frame. `fill` crops the page to
   * fill the output and pans to follow the cursor, or holds on a zoom's target while one is on: use
   * it for 9:16 and 1:1 cuts of a 16:9 capture.
   */
  fit: Schema.Literals(["contain", "fill"]),
});
export interface FrameConfig extends Types.DeepMutable<typeof FrameConfig.Type> {}

export const CaptionsConfig = Schema.Struct({
  /** Font size in output px at 1080p. Default 36. */
  fontSize: Schema.Number,
  /** Default bottom. */
  position: Schema.Literals(["bottom", "top"]),
  /** Distance from the frame edge as a fraction of output height. Default 0.06. */
  offset: Schema.Number,
  /** Widest a caption gets, as a fraction of output width, before it wraps. Default 0.72. */
  maxWidth: Schema.Number,
});
export interface CaptionsConfig extends Types.DeepMutable<typeof CaptionsConfig.Type> {}

export const TitleCard = Schema.Struct({
  title: Schema.String,
  subtitle: Schema.optional(Schema.String),
  /** How long the card is on screen, including its fade, ms. Default 2400. */
  duration: Schema.optional(Schema.Number),
});
export interface TitleCard extends Types.DeepMutable<typeof TitleCard.Type> {}

export const CardsConfig = Schema.Struct({
  /** A title card before the first frame, fading into the video. */
  intro: Schema.optional(Schema.Union([TitleCard, Schema.Literal(false)])),
  /** A card after the last frame, fading in over it. */
  outro: Schema.optional(Schema.Union([TitleCard, Schema.Literal(false)])),
});
export interface CardsConfig extends Types.DeepMutable<typeof CardsConfig.Type> {}

export const AudioConfig = Schema.Struct({
  /** Background music file, looped to the video's length and faded out at the end. */
  music: Schema.optional(Schema.Union([Schema.String, Schema.Literal(false)])),
  /** Music volume, 0 to 1. Default 0.35. */
  musicVolume: Schema.Number,
  /** Fade the music in over this many ms. Default 600. */
  fadeIn: Schema.Number,
  /** Fade the music out over the last this many ms. Default 1800. */
  fadeOut: Schema.Number,
});
export interface AudioConfig extends Types.DeepMutable<typeof AudioConfig.Type> {}

export const CursorSizePreset = Schema.Literals(["small", "default", "large", "xl"]);
export type CursorSizePreset = typeof CursorSizePreset.Type;
export const CursorSpeedPreset = Schema.Literals(["slow", "normal", "fast"]);
export type CursorSpeedPreset = typeof CursorSpeedPreset.Type;

export const CursorConfig = Schema.Struct({
  /** Draw a synthetic cursor in post. Default true. */
  enabled: Schema.Boolean,
  /**
   * Cursor size. A preset (`small` 24, `default` 36, `large` 48, `xl` 64) or an explicit height in
   * output pixels at 1080p; scales with the output resolution. Default "default".
   */
  size: Schema.Union([CursorSizePreset, Schema.Number]),
  /** Cursor style. */
  style: Schema.Literals(["arrow", "dot"]),
  /** Draw an expanding ring on clicks. Default true. */
  clickRipple: Schema.Boolean,
  /** Shrink the cursor slightly while the button is held. Default true. */
  clickScale: Schema.Boolean,
  /** Cursor colour for the `dot` style / accent. */
  color: Schema.String,
});
export interface CursorConfig extends Types.DeepMutable<typeof CursorConfig.Type> {}

export const ZoomConfig = Schema.Struct({
  /** Zoom automatically toward clicks and typing targets. Default true. */
  auto: Schema.Boolean,
  /** Scale used by automatic zooms. Default 1.6. */
  autoScale: Schema.Number,
  /** How long an automatic zoom stays after the last interaction before easing out, in ms. Default 1500. */
  autoHold: Schema.Number,
  /** How far ahead of a click the automatic zoom starts, in ms, so the camera is already in when the click lands. Default 600. */
  autoLead: Schema.Number,
  /** Default transition duration for zoom moves, in ms. Default 700. */
  duration: Schema.Number,
  /** Default easing for zoom moves. */
  easing: Easing,
  /** Maximum allowed scale. Default 3. */
  maxScale: Schema.Number,
  /** Margin, as a fraction of the viewport, kept around an element when zooming onto it. Default 0.12. */
  margin: Schema.Number,
  /** Keep the cursor in view by panning while an automatic zoom is on. Default true. A zoom from `s.zoom()` pans only with `{ follow: true }`. */
  followCursor: Schema.Boolean,
});
export interface ZoomConfig extends Types.DeepMutable<typeof ZoomConfig.Type> {}

export const MotionConfig = Schema.Struct({
  /** Cursor travel speed: a preset (`slow` 0.6, `normal` 0.9, `fast` 1.6 CSS px per ms) or a number. Default "normal". */
  cursorSpeed: Schema.Union([CursorSpeedPreset, Schema.Number]),
  /** Minimum cursor travel duration in ms. Default 350. */
  minMoveDuration: Schema.Number,
  /** Maximum cursor travel duration in ms. Default 1600. */
  maxMoveDuration: Schema.Number,
  /** Cursor path easing. */
  easing: Easing,
  /** How long the mouse button is held on a click, in ms. Default 90. */
  clickHold: Schema.Number,
  /** Default typing speed in words per minute. Default 220. */
  wpm: Schema.Number,
  /** Random variation of per-key delay, 0 to 1. Default 0.35. */
  typingJitter: Schema.Number,
  /** Default scroll duration in ms. Default 600. */
  scrollDuration: Schema.Number,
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
  Schema.Number,
]);
export type WaitEdit = typeof WaitEdit.Type;

export const IdleTrimConfig = Schema.Struct({
  /**
   * Master switch for trimming. Waits play in real time by default; this only governs
   * waits that explicitly ask to be trimmed with `edit: "trim"`. Default true.
   */
  enabled: Schema.Boolean,
  /** Idle stretches longer than this (ms) are shortened. Default 1500. */
  threshold: Schema.Number,
  /** What an idle stretch is shortened to, in ms. Default 600. */
  keep: Schema.Number,
  /**
   * Never cut inside a camera animation, or speed one up in a time-lapse. A cut that overlaps
   * a zoom would otherwise jump the camera mid-move, which reads as a broken zoom. Default true.
   */
  protectCamera: Schema.Boolean,
});
export interface IdleTrimConfig extends Types.DeepMutable<typeof IdleTrimConfig.Type> {}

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
  timeout: Schema.Number,
  /** Rewrite target=_blank links so navigation stays in the recorded tab. Default true. */
  sameTabLinks: Schema.Boolean,
});
export interface BrowserConfig extends Types.DeepMutable<typeof BrowserConfig.Type> {}

export const CaptureConfig = Schema.Struct({
  /** Image format for raw captured frames. jpeg is much faster at high resolutions. Default jpeg. */
  format: Schema.Literals(["jpeg", "png"]),
  /** JPEG quality 0-100. Default 92. */
  quality: Schema.Number,
});
export interface CaptureConfig extends Types.DeepMutable<typeof CaptureConfig.Type> {}

export const KeysConfig = Schema.Struct({
  /**
   * Which key presses get an on-screen overlay.
   * `shortcuts`: chords and special keys from press() only. `all`: also typed text.
   * `manual`: only steps that pass `showKeys: true`. `off`: never.
   */
  mode: Schema.Literals(["shortcuts", "all", "manual", "off"]),
  /** How long a shortcut stays visible after the last key, ms. Default 1200. */
  hold: Schema.Number,
  /** Typed characters closer together than this join one pill, ms. Default 900. */
  gap: Schema.Number,
  /** Glyph style: ⌘ ⌥ ⌃ ⇧ for mac, Ctrl/Alt/Win for windows. Default mac. */
  platform: Schema.Literals(["mac", "windows"]),
  /** Vertical placement. Default bottom. */
  position: Schema.Literals(["bottom", "top"]),
  /** Distance from the frame edge as a fraction of output height. Default 0.1. */
  offset: Schema.Number,
  /** Font size in output px at 1080p. Default 34. */
  fontSize: Schema.Number,
});
export interface KeysConfig extends Types.DeepMutable<typeof KeysConfig.Type> {}

export const ExploreConfig = Schema.Struct({
  /** Where `screenplay explore` writes the inventory index. Default ".screenplay/inventory.json". */
  index: Schema.String,
  /** Max elements to inventory per page. Default 250. */
  max: Schema.Number,
  /** Scroll the page while inventorying so off-screen elements are included. Default true. */
  scroll: Schema.Boolean,
});
export interface ExploreConfig extends Types.DeepMutable<typeof ExploreConfig.Type> {}

export const DryRunConfig = Schema.Struct({
  /** Scale screenshots down by this factor for cheaper contact sheets. Default 0.5. */
  scale: Schema.Number,
  /** Emit a single contact sheet image. Default true. */
  contactSheet: Schema.Boolean,
  /** Columns in the contact sheet. Default 3. */
  columns: Schema.Number,
});
export interface DryRunConfig extends Types.DeepMutable<typeof DryRunConfig.Type> {}

export const ScenarioConfig = Schema.Struct({
  /** Human readable name, used for the output folder. */
  name: Schema.optional(Schema.String),
  viewport: ViewportConfig,
  output: OutputConfig,
  frame: FrameConfig,
  cursor: CursorConfig,
  zoom: ZoomConfig,
  motion: MotionConfig,
  idleTrim: IdleTrimConfig,
  browser: BrowserConfig,
  capture: CaptureConfig,
  keys: KeysConfig,
  captions: CaptionsConfig,
  cards: CardsConfig,
  audio: AudioConfig,
  dryRun: DryRunConfig,
  explore: ExploreConfig,
  /** Path to the inventory index used to resolve @eNN handles. Default ".screenplay/inventory.json". */
  indexPath: Schema.optional(Schema.String),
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
  [FrameShadow, Schema.Union([ShadowConfig.mapFields(Struct.map(Schema.optional)), Schema.Literal(false)])],
]);

const isStruct = (s: Schema.Constraint): s is Schema.Struct<Schema.Struct.Fields> =>
  SchemaAST.isObjects(s.ast) && Predicate.hasProperty(s, "fields");

/**
 * Every key optional, and plain nested objects partial in turn, the way `DeepPartial` types them.
 * A union stays whole, as its type does, except the ones in `mergedUnions`. Built from the full schema so a
 * new field can never be missing here, where decoding would silently drop it.
 */
function partialStruct<F extends Schema.Struct.Fields>(struct: Schema.Struct<F>): Schema.Struct<PartialFields<F>> {
  const fields: Record<string, Schema.Constraint> = {};
  for (const [key, field] of Object.entries(struct.fields)) {
    fields[key] = SchemaAST.isOptional(field.ast) ? field : Schema.optional(isStruct(field) ? partialStruct(field) : (mergedUnions.get(field) ?? field));
  }
  return Schema.Struct(fields) as unknown as Schema.Struct<PartialFields<F>>;
}

/** What a scenario, `--config` or a saved look may set: any part of the config. */
export const UserScenarioConfig = partialStruct(ScenarioConfig);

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
