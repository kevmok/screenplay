export {
  defineScenario,
  withExplore,
  type Scenario,
  type ExplorePlan,
  type ExplorePage,
} from "./scenario.js";
export {
  exploreScenario,
  type ExploreOptions,
  type ExploreResult,
  type ExplorePageSpec,
} from "./runner/explore.js";
export {
  collectInventory,
  type InventoryElement,
  type InventoryPage,
  type InventoryBundle,
} from "./inventory.js";
export {
  indexFromPages,
  findEntry,
  pagesWithHandle,
  samePage,
  resolveRoleTarget,
  findAllRoleTargets,
  addressOf,
  targetOf,
  suggestedTarget,
  normalizeIndex,
  type AvrIndex,
  type RoleTarget,
  type IndexEntry,
  type Match,
  DEFAULT_INDEX_PATH,
} from "./resolver.js";
export {
  recordScenario,
  dryRunScenario,
  type RecordOptions,
  type RecordResult,
  type RecordedChapter,
  type DryRunOptions,
  type DryRunResult,
} from "./runner/index.js";
export {
  Session,
  type Target,
  type IdTarget,
  type ClickOptions,
  type MoveOptions,
  type TypeOptions,
  type ScrollOptions,
  type ZoomOptions,
  type RedactOptions,
  type CalloutOptions,
  type TapOptions,
  type LongPressOptions,
  type SwipeOptions,
  type FlingDirection,
  type FlingOptions,
  type PinchOptions,
  type RotateOptions,
  type ShakeOptions,
  type ChapterOptions,
  type CheckpointOptions,
} from "./runner/session.js";
export type { ChapterSelection } from "./runner/chapters.js";
export type {
  ChapterStart,
  ChapterZoom,
  ChapterStep,
  YoutubeChapters,
} from "./compositor/chapters.js";
export type { TakeManifest, TakeChapter, ChapterStatus } from "./schema/take.js";
export {
  renderRecording,
  type RenderOptions,
  type RenderResult,
  type RenderedOutput,
} from "./compositor/render.js";
export {
  compareRecordings,
  type CompareOptions,
  type CompareResult,
} from "./compositor/compare.js";
export {
  compileSteps,
  toTourDocument,
  renderStepImage,
  synthesizeAltText,
  TourChapter,
  TourStepTarget,
  TourStepHotspot,
  TourStepVoiceover,
  TourStep,
  TourDocument,
  type CompileStepsOptions,
  type CompiledStep,
  type CompiledTour,
  type ImageEncoding,
} from "./exporters/steps-ir.js";
export {
  exportTour,
  buildTourHtml,
  type TourExportOptions,
  type TourExportResult,
} from "./exporters/tour.js";
export {
  exportGuide,
  exportMarkdown,
  exportMdx,
  type GuideFormat,
  type MdxExportOptions,
  type MdxExportResult,
} from "./exporters/mdx.js";
export {
  exportPlayer,
  buildPlayerTimeline,
  buildPlayerHtml,
  PlayerCue,
  PlayerCallout,
  PlayerTimeline,
  SCREENPLAY_PLAYER_JS,
  type PlayerExportOptions,
  type PlayerExportResult,
} from "./exporters/player.js";
export { presets, presetNames, type Preset } from "./presets.js";
export { defaultConfig, resolveConfig, viewports } from "./config.js";
export {
  withScreenplay,
  isScreenplayRecordEnabled,
  demo,
  isDemoActive,
  compileTraceToScenario,
  importTraceFile,
  ScreenplayReporter,
  createScreenplayReporter,
  type WithScreenplayOptions,
  type ScreenplayHandle,
  type ScreenplayStopResult,
  type DemoController,
  type DemoHelper,
  type TraceImportOptions,
  type TraceImportResult,
  type ScreenplayReporterOptions,
  type ScreenplaySummaryReport,
} from "./playwright/index.js";
export * from "./types.js";
export {
  describeMobileTools,
  openMobileDevice,
  mobileCapture,
  type MobileDriverHandle,
  type MobileDoctorReport,
  type CommandRunner,
  type CommandOutput,
  type MobileAccessibilityNode,
  type MobileInventory,
} from "./mobile/driver.js";
export {
  parseMaestroYaml,
  compileMaestroToScenario,
  importMaestroFile,
  type MaestroFlow,
  type MaestroStep,
  type MaestroCompileOptions,
  type MaestroImportResult,
} from "./mobile/maestro.js";
export {
  STORE_SPECS,
  APP_STORE_MIN_MS,
  APP_STORE_MAX_MS,
  APP_STORE_MAX_FPS,
  APP_STORE_MAX_BYTES,
  APP_STORE_MAX_AUDIO_KBPS,
  isStorePreset,
  playFeatureSafeZone,
  storePlanFromConfig,
  validateStoreDeliverable,
  type StorePresetName,
  type StoreSpec,
  type StoreDeliverablePlan,
  type StoreAudioMetadata,
  type StoreCheckResult,
  type StoreValidationResult,
} from "./mobile/store-validator.js";
export { sanitizeTake } from "./privacy/audit.js";
export type { SubstituteRule, SyntheticKind } from "./privacy/synthetic.js";
export type { AutoPii, Network } from "./privacy/config.js";
