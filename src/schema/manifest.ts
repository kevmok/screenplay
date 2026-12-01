/**
 * The recording manifest: what the runner writes next to the frames and the compositor reads.
 * People edit manifests by hand, so a render decodes one before trusting it.
 */
import { Effect, Schema, SchemaTransformation } from "effect";
import type { Types } from "effect";
import { resolveConfig } from "../config.js";
import { RenderError } from "../errors.js";
import { Easing, isEasing, ScenarioConfig, UserScenarioConfig, ViewportConfig, WaitEdit } from "./config.js";
import { describeIssue } from "./issue.js";

export const Point = Schema.Struct({ x: Schema.Number, y: Schema.Number });
export type Point = Types.DeepMutable<typeof Point.Type>;

export const Rect = Schema.Struct({ x: Schema.Number, y: Schema.Number, width: Schema.Number, height: Schema.Number });
export type Rect = Types.DeepMutable<typeof Rect.Type>;

export const CameraTarget = Schema.Struct({
  /** Centre of the camera in viewport CSS px. */
  cx: Schema.Number,
  cy: Schema.Number,
  scale: Schema.Number,
});
export interface CameraTarget extends Types.DeepMutable<typeof CameraTarget.Type> {}

const ZoomSource = Schema.Literals(["manual", "auto"]);

/**
 * A camera move's easing. Before 0.3.0 a name the list lacks was recorded as given and drawn as
 * `smooth`, so such a take still renders the way it did.
 */
const RecordedEasing = Schema.Union([Easing, Schema.String]).pipe(
  Schema.decodeTo(Easing, SchemaTransformation.transform({ decode: (e) => (isEasing(e) ? e : "smooth"), encode: (e) => e })),
);

const event = <Type extends string, Fields extends Schema.Struct.Fields>(type: Type, fields: Fields) =>
  Schema.Struct({ type: Schema.Literal(type), t: Schema.Number, ...fields });

export const RecordedEvent = Schema.Union([
  event("mouse", { x: Schema.Number, y: Schema.Number }),
  event("mousedown", { x: Schema.Number, y: Schema.Number, button: Schema.String }),
  event("mouseup", { x: Schema.Number, y: Schema.Number, button: Schema.String }),
  event("key", {
    key: Schema.String,
    x: Schema.optional(Schema.Number),
    y: Schema.optional(Schema.Number),
    source: Schema.optional(Schema.Literals(["press", "type"])),
    show: Schema.optional(Schema.Boolean),
  }),
  event("scroll", { dx: Schema.Number, dy: Schema.Number }),
  event("zoom", {
    target: CameraTarget,
    duration: Schema.Number,
    easing: RecordedEasing,
    follow: Schema.optional(Schema.Boolean),
    source: ZoomSource,
  }),
  event("zoomOut", { duration: Schema.Number, easing: RecordedEasing, source: ZoomSource }),
  event("autoZoomOff", {}),
  event("autoZoomOn", {}),
  event("idle", { end: Schema.Number, reason: Schema.String, edit: Schema.optional(WaitEdit) }),
  event("step", { name: Schema.String, detail: Schema.optional(Schema.String) }),
  event("recording", { state: Schema.Literals(["start", "pause", "resume", "stop"]) }),
  /** The page's address changed. */
  event("url", { url: Schema.String }),
  /** Dim everything but this viewport rectangle, or (rect null) stop dimming. */
  event("spotlight", { rect: Schema.NullOr(Rect) }),
  /** Show a caption, or (text null) clear it. Without a hold it stays until the next caption or its reading time passes. */
  event("caption", { text: Schema.NullOr(Schema.String), hold: Schema.optional(Schema.Number) }),
  /** Play a sound file from this moment. */
  event("sound", { file: Schema.String, volume: Schema.optional(Schema.Number) }),
])
  // Without it, an unknown type is reported with the shape of every event.
  .annotate({ expected: "an event with a known type" })
  .pipe(Schema.toTaggedUnion("type"));
export type RecordedEvent = Types.DeepMutable<typeof RecordedEvent.Type>;

export const FrameIndexEntry = Schema.Struct({
  /** Time in ms relative to recording origin. */
  t: Schema.Number,
  /** File name inside the frames directory. */
  file: Schema.String,
});
export interface FrameIndexEntry extends Types.DeepMutable<typeof FrameIndexEntry.Type> {}

/**
 * A manifest's config, filled out with today's defaults. A recording made before a config key
 * existed lacks it, and renders the way `resolveConfig` already made it render.
 */
const ManifestConfig = UserScenarioConfig.pipe(
  Schema.decodeTo(
    ScenarioConfig,
    SchemaTransformation.transform({ decode: (config) => resolveConfig(config), encode: (config) => config }),
  ),
);

export const RecordingManifest = Schema.Struct({
  version: Schema.Literal(1),
  createdAt: Schema.String,
  config: ManifestConfig,
  /** Look overrides saved by earlier renders. Every render applies them on top of `config`. */
  renderConfig: Schema.optional(UserScenarioConfig),
  /** CSS viewport size the page was rendered at. */
  viewport: ViewportConfig,
  /** Actual pixel size of the captured frames. */
  frameSize: Schema.Struct({ width: Schema.Number, height: Schema.Number }),
  frames: Schema.mutable(Schema.Array(FrameIndexEntry)),
  events: Schema.mutable(Schema.Array(RecordedEvent)),
  /** Total wall-clock duration of the capture, ms. */
  duration: Schema.Number,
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
      (e) => new RenderError({ message: `${file ?? "The recording manifest"} is not valid: ${describeIssue(e.issue).text}.` }),
    ),
  );
});

/** {@link decodeManifest} for code outside Effect. Throws the `RenderError`. */
export const decodeManifestSync = (input: unknown, file?: string): RecordingManifest => Effect.runSync(decodeManifest(input, file));
