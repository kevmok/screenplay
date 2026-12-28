/**
 * The recording manifest: what the runner writes next to the frames and the compositor reads.
 * People edit manifests by hand, so a render decodes one before trusting it.
 */
import { Effect, Schema, SchemaTransformation } from "effect";
import type { Types } from "effect";
import { resolveConfig } from "../config.js";
import { RenderError } from "../errors.js";
import {
  CalloutSide,
  CalloutStyle,
  Easing,
  isEasing,
  LiftSettings,
  PageBox,
  RedactStyle,
  ScenarioConfig,
  UserScenarioConfig,
  ViewportConfig,
  WaitEdit,
} from "./config.js";
import { describeIssue } from "./issue.js";

export const Point = Schema.Struct({ x: Schema.Finite, y: Schema.Finite });
export type Point = Types.DeepMutable<typeof Point.Type>;

/** One active finger contact point in a multi-touch gesture event. */
export const TouchContact = Schema.Struct({
  /** Stable contact identifier within a gesture sequence. */
  id: Schema.Finite,
  x: Schema.Finite,
  y: Schema.Finite,
  /** Contact radius in viewport CSS px, when known. */
  radius: Schema.optional(Schema.Finite),
  /** Normalized pressure / force in 0..1, when known. */
  force: Schema.optional(Schema.Finite),
});
export type TouchContact = Types.DeepMutable<typeof TouchContact.Type>;

export const Rect = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite,
  height: Schema.Finite,
});
export type Rect = Types.DeepMutable<typeof Rect.Type>;

export const CameraTarget = Schema.Struct({
  /** Centre of the camera in viewport CSS px. */
  cx: Schema.Finite,
  cy: Schema.Finite,
  scale: Schema.Finite,
});
export interface CameraTarget extends Types.DeepMutable<typeof CameraTarget.Type> {}

const ZoomSource = Schema.Literals(["manual", "auto"]);

/**
 * A camera move's easing. Before 0.3.0 a name the list lacks was recorded as given and drawn as
 * `smooth`, so such a take still renders the way it did.
 */
const RecordedEasing = Schema.Union([Easing, Schema.String]).pipe(
  Schema.decodeTo(
    Easing,
    SchemaTransformation.transform({
      decode: (e) => (isEasing(e) ? e : "smooth"),
      encode: (e) => e,
    }),
  ),
);

/** One item of a native menu, as an Electron app built it. Hidden items are left out. */
export interface MenuItemInfo {
  label: string;
  type: "normal" | "separator" | "checkbox" | "radio" | "submenu";
  enabled: boolean;
  checked?: boolean;
  /** As the app wrote it, such as `CmdOrCtrl+Shift+P`. */
  accelerator?: string;
  submenu?: MenuItemInfo[];
}
export const MenuItemInfo: Schema.Codec<MenuItemInfo> = Schema.Struct({
  label: Schema.String,
  type: Schema.Literals(["normal", "separator", "checkbox", "radio", "submenu"]),
  enabled: Schema.Boolean,
  checked: Schema.optional(Schema.Boolean),
  accelerator: Schema.optional(Schema.String),
  submenu: Schema.optional(Schema.mutable(Schema.Array(Schema.suspend(() => MenuItemInfo)))),
});

const event = <Type extends string, Fields extends Schema.Struct.Fields>(
  type: Type,
  fields: Fields,
) => Schema.Struct({ type: Schema.Literal(type), t: Schema.Finite, ...fields });

export const RecordedEvent = Schema.Union([
  event("mouse", { x: Schema.Finite, y: Schema.Finite }),
  event("mousedown", { x: Schema.Finite, y: Schema.Finite, button: Schema.String }),
  event("mouseup", { x: Schema.Finite, y: Schema.Finite, button: Schema.String }),
  /** Multi-touch contact points for tap, long-press, swipe, fling, pinch, and rotate gestures. */
  event("touch", {
    phase: Schema.Literals(["start", "move", "end", "cancel"]),
    points: Schema.mutable(Schema.Array(TouchContact)),
  }),
  event("key", {
    key: Schema.String,
    x: Schema.optional(Schema.Finite),
    y: Schema.optional(Schema.Finite),
    source: Schema.optional(Schema.Literals(["press", "type"])),
    show: Schema.optional(Schema.Boolean),
  }),
  event("scroll", { dx: Schema.Finite, dy: Schema.Finite }),
  event("zoom", {
    target: CameraTarget,
    duration: Schema.Finite,
    easing: RecordedEasing,
    follow: Schema.optional(Schema.Boolean),
    source: ZoomSource,
  }),
  event("zoomOut", { duration: Schema.Finite, easing: RecordedEasing, source: ZoomSource }),
  event("autoZoomOff", {}),
  event("autoZoomOn", {}),
  event("idle", { end: Schema.Finite, reason: Schema.String, edit: Schema.optional(WaitEdit) }),
  /**
   * A loading indicator was on screen from `t` to `end`, as the page saw it frame by frame. `what`
   * is the first one found: `.spinner`, `role=progressbar`, `aria-busy`, `<progress>`.
   */
  event("loading", { end: Schema.Finite, what: Schema.String }),
  event("step", { name: Schema.String, detail: Schema.optional(Schema.String) }),
  event("recording", { state: Schema.Literals(["start", "pause", "resume", "stop"]) }),
  /** The page's address changed. */
  event("privacy", {
    id: Schema.String,
    count: Schema.Finite,
    replaced: Schema.optional(Schema.Boolean),
  }),
  event("url", { url: Schema.String }),
  /** Dim everything but this viewport rectangle, or (rect null) stop dimming. */
  event("spotlight", { rect: Schema.NullOr(Rect) }),
  event("lift", {
    id: Schema.String,
    file: Schema.String.check(Schema.isPattern(/^layers\/lift-\d+\.png$/)),
    /** Masked PNG for recorders whose take directory is assigned after capture. */
    png: Schema.optional(Schema.String),
    rect: PageBox,
    radius: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    ...LiftSettings.fields,
  }),
  event("unlift", {}),
  /** Show a caption, or (text null) clear it. Without a hold it stays until the next caption or its reading time passes. */
  event("caption", { text: Schema.NullOr(Schema.String), hold: Schema.optional(Schema.Finite) }),
  /** A line for the voiceover to speak from this moment, with no caption on screen. Silent unless the look turns `voiceover` on. */
  event("say", { text: Schema.String }),
  /** Play a sound file from this moment. */
  event("sound", { file: Schema.String, volume: Schema.optional(Schema.Finite) }),
  /**
   * Hide the elements of `target` from here on, wherever the `track` events with this id say they
   * are. The style and amount override the look's for this one.
   */
  event("redact", {
    id: Schema.String,
    target: Schema.String,
    style: Schema.optional(RedactStyle),
    amount: Schema.optional(Schema.Finite),
  }),
  /** Stop hiding what the redaction with this id hid. */
  event("unredact", { id: Schema.String }),
  /** Point at `target` with a label from here on, wherever the `track` events with this id say it is. */
  event("callout", {
    id: Schema.String,
    target: Schema.String,
    text: Schema.String,
    style: Schema.optional(CalloutStyle),
    side: Schema.optional(CalloutSide),
  }),
  /** Take the callout with this id away. */
  event("calloutOff", { id: Schema.String }),
  /**
   * Where the elements of a redaction or callout are from here on, in viewport CSS px, as the page
   * measured them on the frame drawn at `t`. Empty: none of them is on screen.
   */
  event("track", { id: Schema.String, rects: Schema.mutable(Schema.Array(Rect)) }),
  /**
   * An Electron app opened a native context menu at `x`, `y` (viewport CSS px). It is never on
   * screen, so the compositor draws it from here until its pick or close.
   */
  event("menuOpen", {
    id: Schema.Finite,
    /** Already drawn in captured frames; do not draw it again in the compositor. */
    renderer: Schema.optional(Schema.Boolean),
    x: Schema.Finite,
    y: Schema.Finite,
    items: Schema.mutable(Schema.Array(MenuItemInfo)),
  }),
  /**
   * An item was picked, by its labels from the top of the menu. With an `id`, from that context
   * menu, which closes; without, from the app's menu bar.
   */
  event("menuPick", {
    id: Schema.optional(Schema.Finite),
    labels: Schema.mutable(Schema.Array(Schema.String)),
  }),
  /** The context menu with this id closed without a pick. */
  event("menuClose", { id: Schema.Finite }),
])
  // Without it, an unknown type is reported with the shape of every event.
  .annotate({ expected: "an event with a known type" })
  .pipe(Schema.toTaggedUnion("type"));
export type RecordedEvent = Types.DeepMutable<typeof RecordedEvent.Type>;

export const FrameIndexEntry = Schema.Struct({
  /** Time in ms relative to recording origin. */
  t: Schema.Finite,
  /** File name inside the frames directory. */
  file: Schema.String,
});
export interface FrameIndexEntry extends Types.DeepMutable<typeof FrameIndexEntry.Type> {}

/**
 * A manifest's config, filled out with today's defaults. A recording made before a config key
 * existed lacks it, and renders the way `resolveConfig` already made it render.
 */
export const ManifestConfig = UserScenarioConfig.pipe(
  Schema.decodeTo(
    ScenarioConfig,
    SchemaTransformation.transform({
      decode: (config) => resolveConfig(config),
      encode: (config) => config,
    }),
  ),
);

export const RecordingManifest = Schema.Struct({
  version: Schema.Literal(1),
  createdAt: Schema.String,
  config: ManifestConfig,
  rawFramesRedacted: Schema.optional(Schema.Boolean),
  /** Look overrides saved by earlier renders. Every render applies them on top of `config`. */
  renderConfig: Schema.optional(UserScenarioConfig),
  /** CSS viewport size the page was rendered at. */
  viewport: ViewportConfig,
  /** Actual pixel size of the captured frames. */
  frameSize: Schema.Struct({ width: Schema.Finite, height: Schema.Finite }),
  frames: Schema.mutable(Schema.Array(FrameIndexEntry)),
  events: Schema.mutable(Schema.Array(RecordedEvent)),
  /** Total wall-clock duration of the capture, ms. */
  duration: Schema.Finite,
});
export interface RecordingManifest extends Types.DeepMutable<typeof RecordingManifest.Type> {}

const decode = Schema.decodeUnknownEffect(RecordingManifest);

/**
 * Check a parsed manifest.json before rendering it. `file` names it in the message. Unknown keys
 * are dropped; the config comes back filled out with defaults.
 */
export const decodeManifest = Effect.fnUntraced(function* (
  input: unknown,
  file?: string,
): Effect.fn.Return<RecordingManifest, RenderError> {
  return yield* decode(input, { errors: "all", reportInput: true }).pipe(
    Effect.mapError(
      (e) =>
        new RenderError({
          message: `${file ?? "The recording manifest"} is not valid: ${describeIssue(e.issue).text}.`,
        }),
    ),
  );
});

/** {@link decodeManifest} for code outside Effect. Throws the `RenderError`. */
export const decodeManifestSync = (input: unknown, file?: string): RecordingManifest =>
  Effect.runSync(decodeManifest(input, file));
