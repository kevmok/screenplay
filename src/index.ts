import { recordScenario as recordTake } from "./runner/index.js";
import { withLiftDirectory } from "./runner/lift.js";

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
export const recordScenario: typeof recordTake = (scenario, opts) =>
  withLiftDirectory(opts.outDir, () => recordTake(scenario, opts));

export type { LiftOptions } from "./runner/lift.js";
export {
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
export type {
  SurfaceOptions,
  BrowserSurface,
  TerminalSurface,
  CodeSurface,
  NativeSurface,
} from "./director/surfaces.js";
export {
  CausalSignal,
  DirectorConfig,
  type SignalOptions,
  type Director,
} from "./director/signals.js";
export { planDirectedStage, type DirectorInput, type CausalLinkDraw } from "./director/reactive.js";
export { createStageOrchestrator } from "./stage/orchestrator.js";
export { stageLayout, stageEvaluator, type StageSize } from "./stage/layouts.js";
export {
  StageLayoutEvent,
  StagePreset,
  SurfaceTrack,
  type StageOrchestrator,
  type StageLayerRect,
  type StageClock,
  type ActorOptions,
  type LayoutOptions,
  type FocusOptions,
} from "./stage/types.js";
export { TakeManifest, StageTake, type TakeChapter, type ChapterStatus } from "./schema/take.js";
export { renderRecording, type RenderOptions } from "./director/render.js";
export { type RenderResult, type RenderedOutput } from "./compositor/render.js";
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
export { presets, presetNames, resolvePreset, type Preset } from "./presets.js";
export {
  discoverBrandConfig,
  loadBrandWorkspace,
  resolveBrandKit,
  brandKitToConfig,
  loadBrandFor,
  BRAND_CONFIG_FILES,
  type BrandKit,
  type BrandWorkspaceConfig,
  type ResolvedBrandKit,
  type ResolvedBrandTheme,
} from "./brand/brand-config.js";
export {
  importDesignTokens,
  importDesignTokensFile,
  parseDtcgTokens,
  parseCssTokens,
  parseTailwindThemeTokens,
  parseRadiusValue,
  type TokenFormat,
  type BrandLogoPair,
  type BrandThemeSlot,
  type PairedBrandThemes,
} from "./brand/tokens.js";
export {
  SAFE_ZONE_INSETS,
  REFLOW_WIDE_THRESHOLD,
  safeZoneRect,
  safeZoneCaptionOffset,
  containBrandedLayout,
  findActiveSubjectBox,
  solveReflowFrame,
  isReflowEnabled,
  clampLogoToSafeZone,
  type SafeZoneInsets,
  type SafeZoneRect,
  type ReflowFrameInput,
  type ReflowFrameSolution,
} from "./brand/reflow.js";
export {
  parseThemesFlag,
  buildSchemeVariantConfig,
  buildPrefersColorSchemeHtml,
  dualThemeVideoPath,
  writeDualThemeBundle,
  type ColorSchemeMode,
  type DualThemeBundle,
  type DualThemeBundleEntry,
  type EmbedHtmlOptions,
} from "./brand/dual-theme.js";
export {
  hasComposableCardFields,
  bestContrastInk,
  layoutComposableCard,
  drawComposableCard,
  type CardDrawPayload,
  type ComposableCardLayout,
} from "./brand/cards.js";
export {
  lintBrand,
  extractBackdropColors,
  type BrandLintSeverity,
  type BrandLintFinding,
  type BrandLintReport,
  type BrandLintInput,
} from "./brand/brand-lint.js";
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
export type { TerminalConfig } from "./surfaces/config.js";
export type {
  Terminal,
  TerminalTypeOptions,
  TerminalWaitOptions,
  CastOptions,
} from "./surfaces/terminal.js";
export type { TerminalCell, TerminalSnapshot } from "./surfaces/vt-emulator.js";
export type { CodeOptions } from "./surfaces/code-diff.js";
export { parseAsciicast, type CastEvent } from "./surfaces/asciicast.js";
export {
  t,
  setActiveLocale,
  getActiveLocale,
  withLocaleContext,
  loadCatalog,
  lookupCatalogKey,
  resolveTranslation,
  resolveLocaleText,
  resolveLocalizedTarget,
  localizeOverlayEdits,
  localizeManifest,
  localizeCards,
  findLocaleConfig,
  applyLocaleConfig,
  normalizeLocale,
  isRtlLocale,
  isCjkLocale,
  localeDirection,
  type LocaleContext,
} from "./i18n/catalog.js";
export {
  containsCjk,
  containsRtl,
  containsLtr,
  eastAsianWidth,
  displayWidth,
  estimateTextWidth,
  segmentWords,
  segmentGraphemes,
  visibleGraphemeCount,
  wrapText,
} from "./i18n/segmenter.js";
export {
  LRI,
  RLI,
  PDI,
  CJK_READING_CPS,
  DEFAULT_READING_CPS,
  localeReadingTime,
  readingCps,
  lintSubtitleCues,
  isolateBidi,
  isolateBidiLine,
  type SubtitleWarning,
  type SubtitleLintOptions,
} from "./i18n/subtitles-i18n.js";
export {
  parseLocalesFlag,
  localizedOutputFile,
  planLocaleMatrix,
  renderLocales,
  renderLocalesEffect,
  type LocaleMatrixEntry,
  type PlanLocaleMatrixOptions,
  type RenderLocalesOptions,
  type LocaleRenderResult,
  type RenderLocalesResult,
} from "./i18n/matrix.js";
export {
  defineTemplate,
  isTemplate,
  captureConfigFor,
  captureKeyForRow,
  templateConfigForRow,
  normalizeRenderSpec,
  applyTemplateRenderSpec,
  type Template,
  type TemplateDefinition,
  type TemplateCaption,
  type TemplateCallout,
  type TemplateVoiceoverLine,
  type TemplateRenderSpec,
  type TemplateRenderContext,
  type AppliedTemplateRender,
} from "./templates/define-template.js";
export {
  BATCH_CACHE_VERSION,
  BATCH_MANIFEST_FILE,
  BatchRowStatus,
  BatchCaptureGroup,
  BatchRowResult,
  BatchManifest,
  decodeBatchManifest,
  parseCsvRows,
  parseRowsText,
  parseRowsFile,
  validateTemplateRows,
  computeTakeHash,
  batchCacheKey,
  planBatch,
  renderBatch,
  renderBatchEffect,
  importTemplate,
  type PlannedBatchRow,
  type RenderBatchOptions,
} from "./templates/batch.js";
export {
  PLUGIN_API_VERSION,
  PluginCapability,
  SEMVER_PATTERN,
  Semver,
  Sha256Hex,
  PluginName,
  PluginManifest,
  OverlayRect,
  CursorHotspot,
  CursorSprite,
  CursorPackDescriptor,
  FrameChromePadding,
  FrameChromeShadow,
  FrameTopBar,
  FrameChromeDescriptor,
  canonicalJson,
  computePluginManifestIntegrity,
  computeFileIntegrity,
  validatePluginManifest,
  validateFrameChrome,
  validateCursorPack,
  validateOverlayLayer,
  rasterizeOverlayLayer,
  verifyFileIntegrity,
  type PresetPluginContribution,
  type ExporterContext,
  type ExporterResult,
  type ExporterPluginContribution,
  type RgbaBuffer,
  type OverlayLayerSpec,
  type RasterizedOverlaySprite,
  type CaptureDriverContext,
  type CaptureDriverContribution,
  type ScreenplayPlugin,
} from "./plugins/abi.js";
export {
  PluginRegistry,
  defaultPluginRegistry,
  registerPlugin,
  unregisterPlugin,
  loadPluginModule,
  listPlugins,
  type RegisteredPluginInfo,
  type LoadPluginOptions,
} from "./plugins/registry.js";
export {
  BUILTIN_PLUGIN_NAME,
  BUILTIN_PLUGIN,
  registerBuiltinPresets,
  getPresetWithPlugins,
  listPresetNamesWithPlugins,
  getPresetDescriptionsWithPlugins,
} from "./plugins/builtins.js";
export {
  promoteEditsToScenario,
  type PromoteEditsOptions,
  type PromoteEditsResult,
} from "./authoring/promote-edits.js";
export {
  startPreviewWebServer,
  type PreviewWebOptions,
  type PreviewWebHandle,
  type ExportJobState,
} from "./preview-web/server.js";
