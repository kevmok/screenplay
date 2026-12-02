/**
 * Public configuration and event types. They are derived from the schemas in `./schema/`, which
 * also check config, manifests and session files read from disk.
 */

export type {
  EasingName,
  Easing,
  ViewportConfig,
  OutputConfig,
  GifConfig,
  ByteSize,
  PresetName,
  OutputSpec,
  PageBox,
  CameraEdit,
  NamedElement,
  EditSeconds,
  MotionBlurConfig,
  WindowConfig,
  ShadowConfig,
  FrameConfig,
  CaptionsConfig,
  TitleCard,
  CardsConfig,
  AudioConfig,
  CursorSizePreset,
  CursorSpeedPreset,
  CursorConfig,
  ZoomConfig,
  MotionConfig,
  WaitEdit,
  IdleTrimConfig,
  BrowserConfig,
  CaptureConfig,
  KeysConfig,
  ExploreConfig,
  DryRunConfig,
  ScenarioConfig,
  DeepPartial,
  UserScenarioConfig,
  RedactTarget,
  RedactStyle,
  RedactBox,
  RedactConfig,
  CalloutsConfig,
} from "./schema/config.js";

export type { Point, Rect, CameraTarget, RecordedEvent, FrameIndexEntry, RecordingManifest } from "./schema/manifest.js";
