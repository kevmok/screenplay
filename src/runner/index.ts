import { mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { errors as playwrightErrors, type BrowserContext, type Page } from "playwright";
import { Cause, Clock, Effect, Exit, Fiber, Scope } from "effect";
import type {
  FrameIndexEntry,
  RecordedEvent,
  RecordingManifest,
  ScenarioConfig,
  UserScenarioConfig,
} from "../types.js";
import { makeSessionStage } from "../stage/actors.js";
import { auditRecording } from "../privacy/audit.js";
import { networkFixture } from "../privacy/har.js";
import { autoConfig } from "../privacy/auto-pii.js";
import { resolveConfig, withLogoFrom, withThemeFontFrom } from "../config.js";
import { acquireBrowser, acquireSessionTab, tryBrowser, type OpenBrowser } from "../browser.js";
import type { ElectronApp } from "../electron/launch.js";
import type { NativeAppHandle } from "../native/driver.js";
import type { MobileDriverHandle } from "../mobile/driver.js";
import {
  currentSession,
  isSessionAlive,
  sessionMismatch,
  type SessionInfo,
} from "./session-store.js";
import {
  DETERMINISTIC_ARGS,
  beginFrameTab,
  deterministic,
  deterministicUnsupported,
  screencast,
  sessionScreencast,
  type TakeCapture,
} from "./capture.js";
import { applyClean, cleanPlan } from "./clean.js";
import {
  canRestoreCheckpoint,
  checkpointCacheDir,
  findCheckpoint,
  hashPrefixSteps,
  hashStorageState,
  loadPrefixSnapshot,
  matchesFromStep,
  readCheckpointStore,
  readCheckpointStorageState,
  sanitizeCheckpointKey,
  savePrefixSnapshot,
  stitchCaptureState,
  writeCheckpointEntry,
  type CheckpointEntry,
  type PrefixSnapshotData,
} from "../authoring/checkpoints.js";
import { Session, type CheckpointOptions, type SessionHooks } from "./session.js";
import { layoutWriter, leavesPageAsItWas } from "./layout-writer.js";
import { loadingNow, watchLoading, type LoadingLog } from "./loading.js";
import { LAYOUT_FILE } from "../layout-log.js";
import type { Scenario } from "../scenario.js";
import { contactSheet as drawContactSheet } from "../contact-sheet.js";
import {
  buildTimeline,
  cameraBusyWindows,
  planCamera,
  planLoading,
  readingTime,
  recordingSegments,
  sourceToOut,
} from "../compositor/plan.js";
import {
  ChapterRecorder,
  clearChapters,
  type ChapterSelection,
  type ChapterReview,
  type RecordTab,
  type Rerecord,
  type SavedTake,
} from "./chapters.js";
import {
  BrowserError,
  CaptureError,
  ConfigError,
  RenderError,
  SessionError,
  StepError,
  messageOf,
} from "../errors.js";
import {
  LastWords,
  PlaywrightSignals,
  StoppedBy,
  leaveLastWord,
  secondSignal,
  signalExitCode,
  type LastWord,
} from "../signals.js";

export interface RecordOptions {
  /** Report a completed step without its potentially sensitive arguments. */
  onStep?: (name: string) => void;
  /** Directory to write frames and manifest into. */
  outDir: string;
  /** Config overrides applied on top of the scenario config. */
  config?: UserScenarioConfig;
  log?: (msg: string) => void;
  /**
   * Record in a new tab of the running `screenplay session` browser, when there is one that
   * matches the scenario's browser settings: the same login and warm cache the rehearsal had,
   * and no browser to start. Default true; false always launches a fresh browser.
   */
  session?: boolean;
  /**
   * In a scenario with chapters, record only these into the take in `outDir` and keep the rest.
   * Without it, every chapter is recorded into a new take.
   */
  chapters?: ChapterSelection;
  /** The scenario's file, kept in a chaptered take for the command that re-records a chapter. */
  scenarioFile?: string;
  /** The command that records chapters again, for a failed or stopped take's message. Default the CLI's. */
  rerecord?: Rerecord;
  /**
   * Resume recording from a saved checkpoint name or 1-based step index. Restores a matching
   * prefix checkpoint from `<take>/.capture-cache/` when URL/storageState/prefix match, or
   * fast-replays the prefix off-camera without pacing sleeps before recording the suffix.
   */
  fromStep?: string | number;
  /** Optional directory holding `.capture-cache/` to read checkpoints from. Defaults to `outDir`. */
  checkpointCacheDir?: string;
  /**
   * With an `app` in the config: called with the app's process id as it starts, to watch it from
   * outside, as screenplay's own tests do to check none of its windows ever reaches the screen.
   */
  onAppSpawn?: (pid: number) => void;
}

/**
 * A browser to run in, with the tab to use, and the session it belongs to when it is a session
 * tab. With an `app`, either an Electron app's own Chromium window, or a native desktop app window
 * driven through `screenplay-native`.
 */
type Target =
  | (OpenBrowser & {
      page: Page;
      session?: SessionInfo;
      app?: ElectronApp;
      native?: undefined;
      mobile?: undefined;
    })
  | {
      page: null;
      session?: undefined;
      app?: undefined;
      native: NativeAppHandle;
      mobile?: undefined;
    }
  | {
      page: null;
      session?: undefined;
      app?: undefined;
      native?: undefined;
      mobile: MobileDriverHandle;
    };

const firstPage = (context: BrowserContext) => {
  const pages = context.pages();
  return pages[0] ? Effect.succeed(pages[0]) : tryBrowser(() => context.newPage());
};

/**
 * Where the run happens: an app's own window (Electron hidden or native helper) when the config
 * names an app, else a tab of the live session when it fits, a fresh browser otherwise.
 */
const openTarget = Effect.fnUntraced(function* (
  config: ScenarioConfig,
  viewport: ScenarioConfig["viewport"],
  useSession: boolean | undefined,
  capture: boolean,
  log: (s: string) => void,
  onAppSpawn?: (pid: number) => void,
): Effect.fn.Return<Target, BrowserError | ConfigError, Scope.Scope> {
  if (config.mobile) {
    const { openMobileDevice } = yield* Effect.promise(() => import("../mobile/driver.js"));
    const mobile = yield* openMobileDevice(config.mobile, { log });
    return { page: null, mobile };
  }
  if (config.app) {
    const { isNativeAppConfig, openNativeApp } = yield* Effect.promise(
      () => import("../native/driver.js"),
    );
    if (isNativeAppConfig(config.app)) {
      const native = yield* openNativeApp(config.app, log);
      return { page: null, native };
    }
    // No session tab: a take launches its own copy of the app, with its own profile, so it starts
    // from the same state every time.
    const { acquireApp } = yield* Effect.promise(() => import("../electron/launch.js"));
    return yield* acquireApp(config, viewport, log, {
      prepare: (context) => applyClean(context, config),
      onSpawn: onAppSpawn,
    });
  }
  const fixtures = config.network && config.network.mode !== "passthrough";
  if (useSession !== false && !fixtures) {
    const info = yield* currentSession();
    if (info && (yield* isSessionAlive(info))) {
      const why = yield* Effect.try({
        try: () =>
          sessionMismatch(info, config.browser, capture ? viewport.deviceScaleFactor : undefined),
        catch: (cause) =>
          cause instanceof BrowserError
            ? cause
            : new BrowserError({ message: messageOf(cause), cause }),
      });
      if (!why) {
        log(
          `Using a new tab of the session browser (${viewport.width}x${viewport.height} @${viewport.deviceScaleFactor}x). --no-session launches a fresh one.`,
        );
        const tab = yield* acquireSessionTab(info.cdpUrl, config.browser, viewport);
        // On the tab: the session's context is the daemon's, and its page has the session's own.
        yield* applyClean(tab.page, config);
        return { ...tab, session: info };
      }
      log(`Not using the session browser: ${why}. Launching a fresh one.`);
    }
  }
  log(`Launching Chromium (${viewport.width}x${viewport.height} @${viewport.deviceScaleFactor}x)`);
  const open = yield* acquireBrowser(config.browser, viewport, log, fixtures);
  yield* applyClean(open.context, config);
  return { ...open, page: open.page ?? (yield* firstPage(open.context)) };
});

/**
 * A browser of the take's own for deterministic capture, with a tab Chromium draws only when
 * asked. A session tab can't be switched to that: begin-frame control is set as Chromium starts
 * and as a tab is made.
 */
const deterministicTarget = Effect.fnUntraced(function* (
  config: ScenarioConfig,
  log: (s: string) => void,
): Effect.fn.Return<Target, BrowserError | ConfigError | CaptureError, Scope.Scope> {
  const unsupported = deterministicUnsupported(config.browser);
  if (unsupported) return yield* new CaptureError({ message: unsupported });
  const { viewport } = config;
  log(
    `Launching Chromium for deterministic capture (${viewport.width}x${viewport.height} @${viewport.deviceScaleFactor}x, ${config.capture.fps} frames a second of page time). A session's tabs can't be drawn frame by frame, so the session browser is not used.`,
  );
  const open = yield* acquireBrowser(
    { ...config.browser, args: [...(config.browser.args ?? []), ...DETERMINISTIC_ARGS] },
    viewport,
    log,
    !!config.network && config.network.mode !== "passthrough",
  );
  // `clean` without its clock: the capture runs the page's clock itself, from the moment `clean`
  // starts it at, and Playwright's clock would fake the same things a second time.
  yield* applyClean(
    open.context,
    config.clean
      ? { ...config, clean: { ...(config.clean === true ? {} : config.clean), clock: false } }
      : config,
  );
  return { ...open, page: yield* beginFrameTab(open.context) };
});

/** The scenario's own code. What it throws fails the run as a `StepError`, with the original as its cause. */
const runScenarioCode = (run: () => Promise<unknown>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      cause instanceof StepError
        ? cause
        : new StepError({ step: "scenario", message: messageOf(cause), cause }),
  });

export interface RecordResult {
  outDir: string;
  manifestPath: string;
  manifest: RecordingManifest;
  /** Steps that ran but probably did not do what was meant: a zoom that could not fit, typing into nothing. */
  warnings: string[];
  /** One labelled frame per step of the take. */
  stepSheet?: string;
  /**
   * A take recorded in chapters: each chapter this run recorded, with its own sheet and warnings.
   * `manifestPath` is then the take's take.json, and `manifest` the first chapter's.
   */
  chapters?: RecordedChapter[];
}

/** A chapter a run recorded, as `record` reports it. */
export interface RecordedChapter {
  chapter: number;
  name: string;
  dir: string;
  frames: number;
  stepSheet?: string;
  /** Each starts with the chapter it is about. */
  warnings: string[];
}

export type RecordError =
  | BrowserError
  | ConfigError
  | CaptureError
  | SessionError
  | StepError
  | RenderError;

/** A take while it runs and once its scope has closed. */
interface Take extends ChapterReview {
  stage: Effect.Success<ReturnType<typeof makeSessionStage>>;
  session: Session;
  /** Every loading indicator the page showed, as spans, for the render to speed up. */
  loading: LoadingLog;
  /** Why the scenario failed. The take is still saved. */
  failure?: StepError;
  /**
   * When recording stopped: the take's length and its events then. The scenario's code runs on
   * after an interrupt, until its tab closes, and the capture may take a moment more to stop.
   */
  ended?: { duration: number; events: RecordedEvent[] };
  saved?: {
    manifest?: RecordingManifest;
    manifestPath: string;
    kept: number;
    chapters?: SavedTake;
  };
  /** The scenario's chapters, when it has some. */
  chapters: ChapterRecorder;
  /** Why the capture could not be stopped or saved. */
  lost?: Cause.Cause<CaptureError | SessionError | BrowserError>;
  /** What the capture said about itself once it stopped, such as frames it lost. */
  captureNotes?: string[];
  /** Cached prefix snapshot stitched before the suffix when `--from-step` matched a checkpoint. */
  prefix?: PrefixSnapshotData | null;
  /** Directory holding the cached prefix frames for `prefix`. */
  prefixCacheDir?: string;
  /** Capture clock timestamp where suffix recording resumed after a cached prefix. */
  prefixCutAt?: number;
}

type TakeStep = ChapterReview["steps"][number];

/**
 * What the viewer saw: the steps and page problems inside the recording, and the warnings about
 * them. It can only be told once the take is over. Until it calls startRecording(), a scenario may
 * be in its setup, or may never call it and so record the whole run.
 */
function onCamera(
  take: Pick<Take, "steps" | "loadingAtStart" | "pageProblems">,
  { events, duration }: Pick<RecordingManifest, "events" | "duration">,
  config: ScenarioConfig,
) {
  // Infinity: a recording still running when the take ended runs to its end.
  const segments = recordingSegments(events, Infinity);
  const shown = (t: number) => segments.some(([a, b]) => t >= a && t <= b);
  const steps = take.steps.filter((st) => shown(st.t));
  // The spans the render speeds up with this config. The check after a step and the page's own
  // watch see the same indicator a frame or two apart.
  const sped = planLoading({ events, duration }, config).spans;
  const loading = (when: string, t: number, busy: string) => {
    const span = sped.find((s) => s.t <= t + 250 && s.end >= t);
    if (!span)
      return `${when}: a loading indicator (${busy}) was on screen. If the video should not show it, wait-for what appears after it.`;
    return `${when}: a loading indicator (${busy}) was on screen for ${(span.shown / 1000).toFixed(1)}s. The video plays it ${span.speed}x faster; \`loading: false\` in the config plays it in real time.`;
  };
  const loadingNotes = [
    ...take.loadingAtStart
      .filter((l) => shown(l.t))
      .map((l) => loading("the first frame", l.t, l.busy)),
    // Numbered as the step sheet numbers them.
    ...steps.flatMap((st, i) =>
      st.loading
        ? [
            loading(
              `step ${i + 1} (${st.name}${st.detail ? ` ${st.detail.slice(0, 40)}` : ""})`,
              st.t,
              st.loading,
            ),
          ]
        : [],
    ),
  ].slice(0, 3);
  // Times in the video, which starts as recording first starts.
  const start = segments[0]?.[0] ?? 0;
  const stamp = (t: number) =>
    `${Math.floor((t - start) / 60000)}:${String(Math.floor(((t - start) / 1000) % 60)).padStart(2, "0")}`;
  const problems = [
    ...new Set(
      take.pageProblems.filter((p) => shown(p.t)).map((p) => `${stamp(p.t)} ${p.problem}`),
    ),
  ].slice(0, 6);
  return { steps, warnings: [...loadingNotes, ...problems] };
}

const keptNote = (kept: number, outDir: string, when: string) =>
  kept
    ? ` The ${kept} frames captured ${when} were kept. \`screenplay render ${outDir}\` renders them as a partial video.`
    : "";

/** What went wrong, as the sentence its error says. */
const reason = (cause: Cause.Cause<unknown>) => messageOf(Cause.squash(cause));

/**
 * Drive a scenario in a real browser and capture raw frames plus the event log.
 * Nothing here depends on the agent's speed: the scenario's own pacing is the clock.
 *
 * However the take ends, finished, failed or interrupted, its scope keeps what was captured:
 * a finalizer stops the capture and writes the manifest before the tab or browser closes.
 */
export const record = Effect.fn("Runner.record")(function* (
  scenario: Scenario,
  opts: RecordOptions,
): Effect.fn.Return<RecordResult, RecordError> {
  const log = opts.log ?? (() => {});
  // Saved absolute in the manifest, so a later render finds a theme's font from anywhere.
  const config = withLogoFrom(withThemeFontFrom(resolveConfig(scenario.config, opts.config)));
  const outDir = resolve(opts.outDir);
  const framesDir = join(outDir, "frames");
  const cacheSourceDir = resolve(opts.checkpointCacheDir ?? outDir);
  let pendingPrefix: { entry: CheckpointEntry; snapshot: PrefixSnapshotData } | null = null;
  if (opts.fromStep !== undefined) {
    const store = readCheckpointStore(cacheSourceDir);
    const entry = findCheckpoint(store, opts.fromStep);
    if (entry) {
      const check = canRestoreCheckpoint(entry, {
        storeDir: checkpointCacheDir(cacheSourceDir),
      });
      if (check.ok) {
        const snapshot = loadPrefixSnapshot(cacheSourceDir, entry);
        if (snapshot) pendingPrefix = { entry, snapshot };
      } else {
        log(`Checkpoint "${opts.fromStep}" skipped: ${check.reason}. Fast-replaying prefix.`);
      }
    }
  }
  if (existsSync(framesDir)) rmSync(framesDir, { recursive: true, force: true });
  mkdirSync(framesDir, { recursive: true });

  const chapters = yield* ChapterRecorder.plan(
    opts.outDir,
    opts.chapters,
    config.name,
    opts.scenarioFile,
    opts.rerecord,
  );
  const take = yield* Effect.scoped(
    shootTake(scenario, config, opts, outDir, framesDir, chapters, log, pendingPrefix),
  );
  // A failed run keeps what it captured: minutes of footage should never vanish with the error.
  const kept = take.saved?.kept ?? 0;
  if (take.failure) {
    const { step, message, cause } = take.failure;
    const failed = new StepError({
      step,
      cause,
      message:
        message +
        (kept ? `\n\n${keptNote(kept, opts.outDir, "before the failure").trimStart()}` : ""),
    });
    // The scenario's failure comes first; a capture that also failed to stop is kept beside it.
    return yield* Effect.failCause(
      take.lost ? Cause.combine(Cause.fail(failed), take.lost) : Cause.fail(failed),
    );
  }
  if (take.lost) return yield* Effect.failCause(take.lost);
  if (take.chapters.active) return yield* recordedChapters(take, config, opts, log);
  const { manifest, manifestPath } = take.saved! as {
    manifest: RecordingManifest;
    manifestPath: string;
  };

  yield* auditRecording(outDir, manifest, config, log);
  const shown = onCamera(take, manifest, config);
  const warnings = [
    ...take.session.drainNotes(),
    ...(take.captureNotes ?? []),
    ...shown.warnings,
    ...stillStretches(manifest),
  ];
  for (const w of warnings) log(`! ${w}`);
  const stepSheet = yield* takeSheet(manifest, shown.steps, outDir, config).pipe(
    // The sheet is a review aid. The take is saved, and should not fail for want of one.
    Effect.catchTag("RenderError", (e) =>
      Effect.sync(() => void log(`Step sheet failed: ${e.message}`)),
    ),
  );
  if (stepSheet) log(`Step sheet -> ${stepSheet}`);
  return { outDir, manifestPath, manifest, warnings, stepSheet };
});

/**
 * Review each chapter the run recorded as a take of its own, its warnings and sheet labelled with
 * the chapter, then fail if a chapter it was to record was not: the others are kept.
 */
const recordedChapters = Effect.fnUntraced(function* (
  take: Take,
  config: ScenarioConfig,
  opts: RecordOptions,
  log: (s: string) => void,
): Effect.fn.Return<RecordResult, RecordError> {
  const saved = take.saved?.chapters;
  const reviewed: RecordedChapter[] = [];
  // A redaction box's times count from the chapter's start without cards, as `screenplay frame
  // --chapter` and the render count them.
  const { chapterConfig } = yield* Effect.promise(() => import("../compositor/chapters.js"));
  const chapterLook = chapterConfig(config, []);
  for (const ch of saved?.chapters.filter((c) => c.status === "recorded") ?? []) {
    // The chapter's steps and page problems, on its own clock.
    const within = <T extends { t: number }>(list: T[]) =>
      list
        .filter((x) => x.t >= ch.start && x.t <= ch.end)
        .map((x) => ({ ...x, t: x.t - ch.start }));
    yield* auditRecording(ch.dir, ch.manifest, chapterLook, log);
    const review = ch.review ?? take;
    const shown = onCamera(
      {
        steps: within(review.steps),
        loadingAtStart: within(review.loadingAtStart),
        pageProblems: within(review.pageProblems),
      },
      ch.manifest,
      config,
    );
    const about = `chapter ${ch.index} ${JSON.stringify(ch.name)}`;
    const warnings = [...ch.notes, ...shown.warnings, ...stillStretches(ch.manifest)].map(
      (w) => `${about}: ${w}`,
    );
    for (const w of warnings) log(`! ${w}`);
    const stepSheet = yield* takeSheet(
      ch.manifest,
      shown.steps,
      ch.dir,
      chapterLook,
      `${ch.index}.`,
    ).pipe(
      Effect.catchTag("RenderError", (e) =>
        Effect.sync(() => void log(`Step sheet for ${about} failed: ${e.message}`)),
      ),
    );
    if (stepSheet) log(`Step sheet for ${about} -> ${stepSheet}`);
    reviewed.push({
      chapter: ch.index,
      name: ch.name,
      dir: ch.dir,
      frames: ch.manifest.frames.length,
      stepSheet,
      warnings,
    });
  }
  const failed = take.chapters.failure(saved);
  if (failed) return yield* failed;
  const first = saved?.chapters[0];
  return {
    outDir: resolve(opts.outDir),
    manifestPath: saved?.takePath ?? join(resolve(opts.outDir), "take.json"),
    manifest: first?.manifest ?? emptyManifest(config),
    warnings: reviewed.flatMap((c) => c.warnings),
    stepSheet: reviewed[0]?.stepSheet,
    chapters: reviewed,
  };
});

/** A manifest with nothing in it, for a run that recorded no chapter and has no other to report. */
const emptyManifest = (config: ScenarioConfig): RecordingManifest => ({
  version: 1,
  createdAt: new Date().toISOString(),
  config: storedConfig(config),
  viewport: config.viewport,
  frameSize: {
    width: config.viewport.width * config.viewport.deviceScaleFactor,
    height: config.viewport.height * config.viewport.deviceScaleFactor,
  },
  frames: [],
  events: [],
  duration: 0,
});

/** One page, its capture, and every observer on that capture's clock. */
const startTake = Effect.fnUntraced(function* (
  target: Target,
  takeConfig: ScenarioConfig,
  scenario: Scenario,
  outDir: string,
  framesDir: string,
  chapters: ChapterRecorder,
  log: (s: string) => void,
  recordTab?: RecordTab | "isolated",
  onStep?: RecordOptions["onStep"],
  fromStep?: string | number,
  pendingPrefix?: { entry: CheckpointEntry; snapshot: PrefixSnapshotData } | null,
  prefixCacheDir?: string,
) {
  const capture: TakeCapture = target.mobile
    ? yield* Effect.promise(() => import("../mobile/driver.js")).pipe(
        Effect.flatMap(({ mobileCapture }) =>
          mobileCapture(target.mobile, framesDir, takeConfig.capture),
        ),
      )
    : target.native
      ? yield* Effect.promise(() => import("../native/driver.js")).pipe(
          Effect.flatMap(({ nativeCapture }) =>
            nativeCapture(target.native, framesDir, takeConfig.capture),
          ),
        )
      : target.session
        ? yield* sessionScreencast(target.session, target.page, framesDir, takeConfig.capture)
        : takeConfig.capture.mode === "deterministic"
          ? yield* deterministic(
              target.page,
              framesDir,
              takeConfig.capture,
              log,
              cleanPlan(takeConfig)?.clock,
            )
          : yield* screencast(target.page, framesDir, takeConfig.capture, {
              writing: recordTab !== "isolated",
            });
  // Isolated tabs install their inherited redactions before setup and startRecording.
  if (recordTab === "isolated" && target.session) capture.setWriting(false);

  // Everything is noted with its moment. Whether the viewer saw it is told once the take is over.
  const steps: TakeStep[] = [];
  const loadingAtStart: Take["loadingAtStart"] = [];
  const pageProblems: Take["pageProblems"] = [];
  const loading: LoadingLog =
    target.native || target.mobile
      ? { spans: () => [], active: () => false }
      : yield* (() => {
          const watching = watchLoading(
            target.page,
            (wall) => capture.timeline?.toTake(wall) ?? wall - capture.origin,
          );
          return (
            capture.clock ? Effect.provideService(watching, Clock.Clock, capture.clock) : watching
          ).pipe(
            // The spans are an edit the render makes. A take without them renders every spinner in real time.
            Effect.catchTag("BrowserError", (e) =>
              Effect.sync((): LoadingLog => {
                log(`Not watching for loading indicators: ${e.message}`);
                return { spans: () => [], active: () => false };
              }),
            ),
          );
        })();
  if (target.page) {
    target.page.on(
      "pageerror",
      (e) =>
        void pageProblems.push({
          t: capture.now(),
          problem: `page error: ${e.message.split("\n")[0].slice(0, 160)}`,
        }),
    );
    target.page.on("response", (r) => {
      const type = r.request().resourceType();
      if (r.status() >= 400 && /^(document|xhr|fetch)$/.test(type))
        pageProblems.push({
          t: capture.now(),
          problem: `HTTP ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`,
        });
    });
  }
  // The scenario, a timer and a second signal call back from outside Effect; what they run, runs with the take's services.
  const services = yield* Effect.context();
  // Where each named element was after each step, so a render can zoom onto one by name.
  const layout = target.mobile
    ? { snapshot: () => {}, finish: Effect.void }
    : target.native
      ? yield* Effect.promise(() => import("../native/session-ops.js")).pipe(
          Effect.flatMap(({ nativeLayoutWriter }) =>
            nativeLayoutWriter(
              target.native,
              join(outDir, LAYOUT_FILE),
              () => capture.now(),
              takeConfig.viewport,
            ),
          ),
        )
      : yield* layoutWriter(
          target.page,
          join(outDir, LAYOUT_FILE),
          () => capture.now(),
          takeConfig.viewport,
        );
  let waitingForStep = fromStep !== undefined;

  const beginRecordingAtStep = (reason: string, prefix?: PrefixSnapshotData | null) => {
    if (!waitingForStep) return;
    waitingForStep = false;
    session.setReplay(false);
    capture.setWriting(true);
    if (prefix) {
      take.prefix = prefix;
      take.prefixCacheDir = prefixCacheDir;
      take.prefixCutAt = capture.now();
    }
    log(reason);
  };

  const hooks: SessionHooks = {
    onStep: (name, detail) =>
      Effect.runPromiseWith(services)(
        Effect.gen(function* () {
          if (!leavesPageAsItWas(name)) layout.snapshot(name);
          if (name === "mark" || name === "checkpoint") return;
          const t = capture.now();
          // A camera move or an overlay leaves the page as it was.
          const busy =
            !target.page ||
            /^(zoom|zoomOut|caption|say|sound|spotlight|spotlightOff|move)$/.test(name)
              ? null
              : yield* loadingNow(target.page);
          steps.push({ t, name, detail, loading: busy ?? undefined });
          if (waitingForStep && fromStep !== undefined) {
            if (matchesFromStep(fromStep, session.currentStepIndex)) {
              beginRecordingAtStep(
                `Reached step ${session.currentStepIndex}; starting live capture.`,
              );
            }
          }
          onStep?.(name);
        }),
      ),
    onWaited: () => layout.snapshot("wait"),
    checkpoint: (name: string, stepIndex: number, cpOpts?: CheckpointOptions) =>
      Effect.runPromiseWith(services)(
        Effect.gen(function* () {
          if (
            waitingForStep &&
            fromStep !== undefined &&
            matchesFromStep(fromStep, stepIndex, name)
          ) {
            let canUseCached = false;
            if (pendingPrefix && pendingPrefix.entry.name === name && target.page) {
              const prefixHash = hashPrefixSteps(
                steps.map((s) => ({ name: s.name, detail: s.detail })),
              );
              const url = target.page.url();
              const liveState = yield* Effect.tryPromise({
                try: () => target.page.context().storageState(),
                catch: () => new BrowserError({ message: "Could not read storageState." }),
              }).pipe(Effect.option);
              const stateHash =
                liveState._tag === "Some" ? hashStorageState(liveState.value) : undefined;
              const check = canRestoreCheckpoint(pendingPrefix.entry, {
                storeDir: checkpointCacheDir(prefixCacheDir ?? outDir),
                expectedPrefixHash: prefixHash,
                expectedUrl: url,
                ...(stateHash ? { expectedStorageStateHash: stateHash } : {}),
              });
              if (check.ok) {
                let hookOk = true;
                if (cpOpts?.restore) {
                  const res = yield* Effect.tryPromise({
                    try: () => cpOpts.restore!(),
                    catch: () =>
                      new StepError({ step: `checkpoint ${name}`, message: "restore hook failed" }),
                  }).pipe(Effect.option);
                  hookOk = res._tag === "Some" && res.value !== false;
                }
                if (hookOk) {
                  const savedState = readCheckpointStorageState(
                    prefixCacheDir ?? outDir,
                    pendingPrefix.entry,
                  );
                  if (savedState && typeof savedState === "object") {
                    const st = savedState as {
                      cookies?: Parameters<BrowserContext["addCookies"]>[0];
                    };
                    if (Array.isArray(st.cookies) && st.cookies.length) {
                      yield* tryBrowser(() => target.page.context().addCookies(st.cookies!)).pipe(
                        Effect.ignore,
                      );
                    }
                  }
                  session.restoreOverlayState(pendingPrefix.entry.overlay);
                  canUseCached = true;
                }
              } else {
                log(
                  `Checkpoint "${name}" invalidated (${check.reason}); continuing from replayed state.`,
                );
              }
            } else if (cpOpts?.restore) {
              yield* Effect.tryPromise({
                try: () => cpOpts.restore!(),
                catch: () =>
                  new StepError({ step: `checkpoint ${name}`, message: "restore hook failed" }),
              }).pipe(Effect.ignore);
            }
            beginRecordingAtStep(
              canUseCached
                ? `Restored checkpoint "${name}" (step ${stepIndex}); recording suffix.`
                : `Reached checkpoint "${name}" (step ${stepIndex}) via fast replay; recording suffix.`,
              canUseCached ? pendingPrefix?.snapshot : null,
            );
            return;
          }
          // Save checkpoint metadata opportunistically for future `--from-step` runs.
          if (!target.page || waitingForStep) return;
          const t = capture.now();
          const state = yield* Effect.tryPromise({
            try: () => target.page.context().storageState(),
            catch: () =>
              new BrowserError({ message: "Could not read storageState for checkpoint." }),
          }).pipe(Effect.option);
          const frames = yield* capture.written.pipe(Effect.option);
          const frameList = frames._tag === "Some" ? frames.value : [];
          const key = sanitizeCheckpointKey(name);
          const entry: CheckpointEntry = {
            name,
            stepIndex,
            prefixHash: hashPrefixSteps(steps.map((s) => ({ name: s.name, detail: s.detail }))),
            url: target.page.url(),
            storageStateFile: `state-${key}.json`,
            storageStateHash: state._tag === "Some" ? hashStorageState(state.value) : "",
            timeMs: t,
            frameIndex: frameList.length,
            eventIndex: session.events.length,
            overlay: session.snapshotOverlayState(),
            createdAt: new Date().toISOString(),
            ...(cpOpts?.note ? { note: cpOpts.note } : {}),
          };
          yield* Effect.try({
            try: () => {
              writeCheckpointEntry(outDir, entry, state._tag === "Some" ? state.value : undefined);
              savePrefixSnapshot(outDir, framesDir, entry, frameList, session.events);
            },
            catch: () =>
              new CaptureError({ message: `Could not persist checkpoint "${name}" to cache.` }),
          }).pipe(Effect.ignore);
          log(`Saved checkpoint "${name}" (step ${stepIndex})`);
        }),
      ),
  };
  const stage = yield* makeSessionStage({
    page: target.page,
    config: takeConfig,
    capture,
    outDir,
    log,
    storedConfig,
    baseDir: scenario.file && dirname(scenario.file),
    chaptered: () => chapters.active,
  });
  const session: Session = new Session(
    target.page,
    takeConfig,
    () => capture.now(),
    {
      dry: false,
      stage: stage.controller,
      replay: waitingForStep,
      timeline: capture.timeline,
      probeLastFrame: stage.probeLastFrame,
      isLoading: () => loading.active(),
      baseDir: scenario.file && dirname(scenario.file),
      app: target.app,
      native: target.native,
      mobile: target.mobile,
    },
    hooks,
    async (state) => {
      if (state === "start" || state === "resume") layout.snapshot(state);
      if (state === "start" && target.page) {
        const page = target.page;
        const t = capture.now();
        setTimeout(
          () =>
            void Effect.runPromiseWith(services)(
              Effect.map(
                loadingNow(page),
                (busy) => void (busy && loadingAtStart.push({ t, busy })),
              ),
            ),
          0,
        );
      }
      if (waitingForStep) {
        capture.setWriting(false);
        return;
      }
      stage.setWriting(state === "start" || state === "resume");
      capture.setWriting(state === "start" || state === "resume");
      log(`Recording ${state}`);
    },
    capture.clock,
  );
  yield* Effect.acquireRelease(Effect.succeed(session), (s) => s.closeSurfaces);
  if (session.privacy) yield* tryBrowser(() => session.privacy!.start());
  if (waitingForStep) capture.setWriting(false);
  hooks.chapter = chapters.hook(session, () => capture.now(), log);
  if (typeof recordTab === "function")
    hooks.chapters = chapters.batchHook(session, () => capture.now(), log, recordTab);

  const take: Take = { session, stage, steps, loadingAtStart, loading, pageProblems, chapters };
  return { take, capture };
});

const shootTake = Effect.fnUntraced(function* (
  scenario: Scenario,
  config: ScenarioConfig,
  opts: RecordOptions,
  outDir: string,
  framesDir: string,
  chapters: ChapterRecorder,
  log: (s: string) => void,
  pendingPrefix?: { entry: CheckpointEntry; snapshot: PrefixSnapshotData } | null,
): Effect.fn.Return<Take, BrowserError | ConfigError | CaptureError | SessionError, Scope.Scope> {
  // Left first, so a second signal finds it until the browser has closed.
  let lastWord: LastWord = () => "Nothing had been captured yet.";
  yield* leaveLastWord(() => lastWord());
  // Added before the layout log, so it runs once the log's last reads are written.
  yield* Effect.addFinalizer(() => chapters.splitLayout(outDir, log));
  if (config.app && config.capture.mode === "deterministic")
    return yield* new CaptureError({
      message:
        'capture.mode "deterministic" needs a headless Chromium screenplay launches itself, and an app runs its own. Record the app with the default capture.mode "screencast".',
    });
  const target =
    config.capture.mode === "deterministic"
      ? yield* deterministicTarget(config, log)
      : yield* openTarget(config, config.viewport, opts.session, true, log, opts.onAppSpawn);

  const finishNetwork =
    target.page && config.network && config.network.mode !== "passthrough"
      ? yield* tryBrowser(() => networkFixture(target.context, config.network!))
      : undefined;

  // For native apps, stage dimensions come from the real window, and the default look keeps the
  // native title bar without drawing a browser bar over it.
  const takeConfig: ScenarioConfig = target.native
    ? {
        ...config,
        viewport: {
          ...config.viewport,
          width: Math.round(target.native.window.bounds.width),
          height: Math.round(target.native.window.bounds.height),
          deviceScaleFactor: target.native.window.scale,
        },
        frame: {
          ...config.frame,
          window: config.frame.window === false ? "native" : config.frame.window,
        },
      }
    : config;

  const services = yield* Effect.context();
  const scope = yield* Effect.scope;
  const recordTab: RecordTab | undefined =
    takeConfig.chapters.parallel &&
    !target.native &&
    !target.mobile &&
    !target.app &&
    takeConfig.capture.mode !== "deterministic"
      ? (index, run) =>
          Effect.runPromiseWith(services)(
            Effect.scoped(
              Effect.gen(function* () {
                // A daemon tab needs the same per-page metrics and init scripts as the original.
                const tab = target.session
                  ? yield* acquireSessionTab(
                      target.session.cdpUrl,
                      takeConfig.browser,
                      takeConfig.viewport,
                    )
                  : {
                      ...target,
                      page: yield* Effect.acquireRelease(
                        tryBrowser(() => target.context.newPage()),
                        (page) =>
                          tryBrowser(() => page.close()).pipe(
                            Effect.timeoutOption(2000),
                            Effect.ignore,
                          ),
                      ),
                    };
                if (target.session) yield* applyClean(tab.page, takeConfig);
                const dir = join(framesDir, "chapter-" + index);
                const { capture, take } = yield* startTake(
                  { ...tab, session: target.session },
                  takeConfig,
                  scenario,
                  dir,
                  dir,
                  chapters,
                  log,
                  "isolated",
                  opts.onStep,
                );
                yield* runScenarioCode(() => run(take.session, () => capture.now()));
                const { events } = ending(take, capture.now());
                const frames = yield* capture.stop;
                const { steps, loadingAtStart, pageProblems } = take;
                return {
                  dir,
                  events,
                  frames,
                  frameSize: capture.frameSize,
                  review: { steps, loadingAtStart, pageProblems },
                };
              }),
            ).pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join)),
          )
      : undefined;
  const { capture, take } = yield* startTake(
    target,
    takeConfig,
    scenario,
    outDir,
    framesDir,
    chapters,
    log,
    recordTab,
    opts.onStep,
    opts.fromStep,
    pendingPrefix,
    resolve(opts.checkpointCacheDir ?? outDir),
  );
  const { session } = take;
  // A second signal does not wait for the capture to stop: what is on disk is saved as it is.
  lastWord = () => {
    if (take.saved) return "The take had been saved.";
    take.ended ??= ending(take, capture.now());
    const frames = Effect.runSyncWith(services)(Effect.exit(capture.written));
    if (Exit.isFailure(frames)) return `The take was not saved: ${reason(frames.cause)}`;
    take.saved = save(
      take,
      take.ended,
      capture,
      takeConfig,
      outDir,
      framesDir,
      frames.value,
      () => {},
    );
    const kept = take.saved.kept;
    return `The take was saved from the ${kept} frames already on disk; any still being written were left out.${kept ? ` \`screenplay render ${opts.outDir}\` renders them as a partial video.` : ""}`;
  };
  // Added after the capture and the tab, so it runs before either is closed.
  yield* Effect.addFinalizer((exit) =>
    Effect.gen(function* () {
      session.stopNativePolling();
      yield* finishTake(take, capture, takeConfig, outDir, framesDir, exit, opts.outDir, log);
    }),
  );

  log("Running scenario");
  const running = runScenarioCode(async () => {
    await scenario.run(recordTab ? chapters.scenarioSession(session) : session);
    chapters.finished = true;
    if (session.isRecording) await session.stopRecording();
  }).pipe(
    // Not the end of the take: its finalizer still saves what was captured, and `record` fails with this after.
    Effect.catchTag("StepError", (e) => Effect.sync(() => void (take.failure = e))),
  );
  if (autoConfig(config)?.mode === "fail" && session.privacy) {
    yield* Effect.raceFirst(
      running,
      Effect.promise(() => session.privacy!.failure).pipe(
        Effect.flatMap((id) =>
          Effect.fail(new CaptureError({ message: "Privacy rule matched: " + id })),
        ),
      ),
    );
  } else yield* running;
  if (finishNetwork) yield* tryBrowser(finishNetwork);
  // Each step checked the app stayed hidden/pinned; this covers the time after the last one.
  if (target.native && !take.failure) {
    const pinned = yield* target.native.assertPinned.pipe(
      Effect.mapError(
        (e) => new StepError({ step: "the end of the take", message: e.message, cause: e }),
      ),
      Effect.result,
    );
    if (pinned._tag === "Failure") take.failure = pinned.failure;
  }
  const { app } = target;
  if (app && !take.failure) {
    const report = yield* app.report.pipe(
      Effect.mapError(
        (e) => new StepError({ step: "the end of the take", message: e.message, cause: e }),
      ),
      Effect.result,
    );
    const shown = report._tag === "Success" ? report.success.violations : [];
    if (report._tag === "Failure") take.failure = report.failure;
    else if (shown.length)
      take.failure = new StepError({
        step: "the end of the take",
        message: `${app.binary.name} ${shown.map((v) => `window ${v.window} was ${v.what}`).join("; ")} after the last step. screenplay hid it again within 50 ms and failed the take.`,
      });
  }
  return take;
});

/** The take as recording stops: its length, and its events, with a loading span still on screen ending there. */
const ending = (take: Take, duration: number): NonNullable<Take["ended"]> => ({
  duration,
  events: [...take.session.events, ...take.loading.spans(duration)],
});

/**
 * Stop the capture, trim the frames to the recording segments and write the manifest. Runs as the
 * take's finalizer, so a failure or an interruption saves the take as a finished one does.
 */
const finishTake = (
  take: Take,
  capture: TakeCapture,
  config: ScenarioConfig,
  outDir: string,
  framesDir: string,
  exit: Exit.Exit<unknown, unknown>,
  shownOutDir: string,
  log: (s: string) => void,
) =>
  Effect.gen(function* () {
    // The take ends when recording stops, not once the capture has: a browser slow to stop would
    // otherwise add its wait to the video, as a frozen last frame. It ends on the capture's clock,
    // which its events are on too: page time, in a deterministic take.
    const ended = (take.ended ??= ending(take, capture.now()));
    const stopped = yield* Effect.exit(capture.stop);
    take.captureNotes = capture.notes?.();
    // A capture that will not stop still has the frames it wrote on disk.
    const frames = Exit.isSuccess(stopped) ? stopped : yield* Effect.exit(capture.written);
    if (Exit.isFailure(stopped)) take.lost = stopped.cause;
    if (Exit.isSuccess(frames))
      take.saved = save(take, ended, capture, config, outDir, framesDir, frames.value, log);
    if (take.saved?.manifest && !take.chapters.active) {
      const stage = yield* Effect.exit(take.stage.save(take.saved.manifest));
      if (Exit.isFailure(stage))
        take.lost = take.lost ? Cause.combine(take.lost, stage.cause) : stage.cause;
      else if (stage.value) take.saved.manifestPath = stage.value;
    }
    if (Exit.hasInterrupts(exit)) {
      const by = (yield* StoppedBy)();
      const stoppedBy = `Stopped${by ? ` by ${by}` : ""}.`;
      if (!take.saved)
        log(
          `${stoppedBy} The take could not be saved: ${reason(take.lost!)}${Exit.isFailure(frames) ? ` ${reason(frames.cause)}` : ""}`,
        );
      else if (Exit.isFailure(stopped))
        log(
          `${stoppedBy} ${reason(stopped.cause)} The take was saved from the frames already on disk.${keptNote(take.saved.kept, shownOutDir, "so far")}`,
        );
      else if (take.saved.chapters)
        log(`${stoppedBy} ${take.chapters.stoppedNote(take.saved.chapters)}`);
      else log(`${stoppedBy}${keptNote(take.saved.kept, shownOutDir, "so far")}`);
    }
  });

/** Trim the frames to the recording segments and write the manifest. Synchronous, so a second signal can call it. */
function save(
  take: Take,
  ended: NonNullable<Take["ended"]>,
  capture: TakeCapture,
  config: ScenarioConfig,
  outDir: string,
  framesDir: string,
  frames: FrameIndexEntry[],
  log: (s: string) => void,
): NonNullable<Take["saved"]> {
  if (take.chapters.active) {
    const chapters = take.chapters.save(
      ended,
      frames,
      capture.frameSize,
      storedConfig(config),
      framesDir,
      log,
    );
    return {
      manifest: chapters.chapters[0]?.manifest,
      manifestPath: chapters.takePath,
      kept: chapters.kept,
      chapters,
    };
  }
  let duration = ended.duration;
  let events = ended.events;
  // A single take recorded into a folder that held a take in chapters replaces it.
  clearChapters(outDir);
  // Trim frames that fall outside recording segments (pre-roll setup), but keep the frame on
  // screen as each segment starts: a page that is not repainting sends no new one.
  const segments = recordingSegments(events, duration);
  const opening = segments.map(([a]) => frames.filter((f) => f.t <= a).pop());
  let kept = frames.filter(
    (f) => opening.includes(f) || segments.some(([a, b]) => f.t >= a - 100 && f.t <= b + 100),
  );
  for (const f of frames) if (!kept.includes(f)) rmSync(join(framesDir, f.file), { force: true });

  if (
    take.prefix &&
    loadPrefixSnapshot(
      take.prefixCacheDir ?? outDir,
      {
        name: take.prefix.checkpointName,
        stepIndex: take.prefix.stepIndex,
        prefixHash: "",
        url: "",
        storageStateFile: "",
        storageStateHash: "",
        timeMs: take.prefix.timeMs,
        frameIndex: take.prefix.frames.length,
        eventIndex: take.prefix.events.length,
        overlay: {
          cursor: { x: 0, y: 0 },
          manualZoomActive: false,
          recordingState: "recording",
          lastUrl: "",
          stepIndex: take.prefix.stepIndex,
        },
        createdAt: "",
      },
      framesDir,
    )
  ) {
    const cut = take.prefixCutAt ?? 0;
    const suffixFrames = kept
      .filter((f) => f.t >= cut)
      .map((f) => ({ ...f, t: Math.max(0, f.t - cut) }));
    const suffixEvents = events
      .filter((e) => e.t >= cut)
      .map((e) => ({ ...e, t: Math.max(0, e.t - cut) }));
    const stitched = stitchCaptureState(
      { frames: take.prefix.frames, events: take.prefix.events, timeMs: take.prefix.timeMs },
      { frames: suffixFrames, events: suffixEvents, duration: Math.max(0, duration - cut) },
    );
    kept = stitched.frames;
    events = stitched.events;
    duration = stitched.duration;
  }

  const manifest: RecordingManifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    config: storedConfig(config),
    viewport: config.viewport,
    frameSize: capture.frameSize ?? {
      width: config.viewport.width * config.viewport.deviceScaleFactor,
      height: config.viewport.height * config.viewport.deviceScaleFactor,
    },
    frames: kept,
    events,
    duration,
  };
  const manifestPath = join(outDir, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  log(`Captured ${kept.length} frames over ${(duration / 1000).toFixed(1)}s -> ${manifestPath}`);
  const redactions = events.filter((e) => e.type === "redact").length;
  if (redactions)
    log(
      `Redacted ${redactions} target${redactions > 1 ? "s" : ""} in every video, GIF and sheet made from this take; its raw frames and layout log in ${outDir} are not, so share what you render, never the take folder`,
    );
  return { manifest, manifestPath, kept: kept.length };
}

/**
 * The config as the manifest keeps it. A storage state given as an object holds the login's
 * cookies, and a take folder gets shared. The redaction targets are in the events, as what each
 * one hid; a RegExp among them would not survive JSON.
 */
function storedConfig(config: ScenarioConfig): ScenarioConfig {
  // The PTY environment and masking rules can themselves contain credentials.
  if (config.terminal) config = { ...config, terminal: undefined };
  const out =
    typeof config.browser.storageState === "object"
      ? { ...config, browser: { ...config.browser, storageState: undefined } }
      : config;
  const r = out.redact;
  if (!r || (!Array.isArray(r) && !r.targets)) return out;
  const { targets: _targets, ...look } = Array.isArray(r) ? { targets: r } : r;
  if (look.style === "replace" && _targets?.length) look.auto ??= false;
  return { ...out, redact: Object.keys(look).length ? look : undefined };
}

/**
 * {@link record} for code outside Effect.
 *
 * Ctrl-C or a kill mid-take keeps what was captured, the way a failed run does, as it does under
 * the CLI. A library call has no `runMain` to turn the signal into interruption, so this does it
 * for the length of the take: the signal interrupts the take, whose finalizer saves the manifest
 * and closes the tab or browser, and the process then exits with the signal's code. Playwright's
 * own Ctrl-C handling is off for the take's browser, since it would close the browser under that
 * finalizer and exit first. A second signal exits at once, as the CLI does.
 */
export function recordScenario(scenario: Scenario, opts: RecordOptions): Promise<RecordResult> {
  let stoppedBy: NodeJS.Signals | undefined;
  const lastWords = new Set<LastWord>();
  const fiber = Effect.runFork(
    record(scenario, opts).pipe(
      Effect.provideService(StoppedBy, () => stoppedBy),
      Effect.provideService(PlaywrightSignals, false),
      Effect.provideService(LastWords, lastWords),
    ),
  );
  const interrupt = (signal: NodeJS.Signals) => {
    if (stoppedBy) {
      // The first is still stopping the take, and a browser or session that stopped answering
      // would hold it for seconds. The take keeps what it can without waiting, and the browser
      // goes with the process. The process is ending, so the line is printed even without a log.
      (opts.log ?? console.error)(secondSignal(signal, lastWords));
      process.exit(signalExitCode(signal));
    }
    stoppedBy = signal;
    fiber.addObserver(() => process.exit(signalExitCode(signal)));
    fiber.interruptUnsafe();
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  return new Promise((done, fail) => {
    fiber.addObserver((exit) => {
      // Interrupted by a signal, the process exits once the take is saved.
      if (stoppedBy) return;
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
      if (Exit.isSuccess(exit)) done(exit.value);
      else fail(Cause.squash(exit.cause));
    });
  });
}

/**
 * Stretches of the finished video where nothing moves: no repaint, cursor, camera or overlay
 * change. A long one reads as the video having frozen.
 */
export function stillStretches(manifest: RecordingManifest): string[] {
  if (!manifest.frames.length || manifest.duration < 4000) return [];
  // Compare changes on the edited timeline so a paused or trimmed wait never raises a warning.
  const camera = planCamera(manifest, manifest.config);
  const { ranges, outDuration } = buildTimeline(
    manifest,
    manifest.config,
    cameraBusyWindows(camera),
  );
  if (outDuration < 4000) return [];
  const changes: [number, number][] = [];
  const change = (t: number, duration = 0) => {
    const start = sourceToOut(ranges, t);
    if (start !== null)
      changes.push([start, duration ? (sourceToOut(ranges, t + duration) ?? outDuration) : start]);
  };
  for (const f of manifest.frames) change(f.t);
  for (const k of camera) change(k.t, k.duration);
  for (const e of manifest.events) {
    switch (e.type) {
      case "mouse":
      case "mousedown":
      case "mouseup":
      case "key":
      case "scroll":
      case "spotlight":
      case "callout":
      case "calloutOff":
      case "menuOpen":
      case "menuClose":
        change(e.t);
        break;
      case "caption":
        change(e.t);
        if (e.text) change(e.t + (e.hold ?? readingTime(e.text)));
        break;
    }
  }
  changes.push([outDuration, outDuration]);
  const out: string[] = [];
  let last = 0;
  for (const [start, end] of changes.sort((a, b) => a[0] - b[0])) {
    const secs = (start - last) / 1000;
    if (secs >= 4) {
      const at = last / 1000;
      out.push(
        `${Math.floor(at / 60)}:${String(Math.floor(at % 60)).padStart(2, "0")}: ${secs.toFixed(1)}s with nothing moving. Shorten the wait, wrap it in s.trim(), or give the viewer something to look at (a zoom, a caption).`,
      );
      if (out.length === 4) break;
    }
    last = Math.max(last, end);
  }
  return out;
}

/**
 * One labelled frame per step, from the take itself: what a dry run's contact sheet shows, at no
 * extra cost. Each tile is the frame on screen a moment after its step, once the page repainted.
 */
const takeSheet = Effect.fnUntraced(function* (
  manifest: RecordingManifest,
  steps: { t: number; name: string; detail?: string }[],
  outDir: string,
  config: ScenarioConfig,
  /** Before each tile's number: a chapter's sheet numbers its steps `2.1`, `2.2`. */
  prefix = "",
): Effect.fn.Return<string | undefined, RenderError> {
  if (!steps.length || !config.dryRun.contactSheet || !manifest.frames.length) return undefined;
  const { stepTile } = yield* Effect.promise(() => import("../compositor/plan.js"));
  const { planRedactions } = yield* Effect.promise(() => import("../compositor/redact.js"));
  // The sheet shows the page as the video does, with what the take redacted hidden.
  const hidden = planRedactions(manifest, config);
  const items = steps.map((st, i) => {
    const { frame, rects } = stepTile(manifest, hidden, st.t);
    return {
      file: join(outDir, "frames", frame.file),
      label: `${prefix}${i + 1}${prefix ? "" : "."} ${st.name}${st.detail ? " · " + st.detail : ""}`,
      ...(rects.length ? { redact: { rects, cssWidth: manifest.viewport.width } } : {}),
    };
  });
  const sheet = join(outDir, "steps.jpg");
  yield* contactSheet(
    items,
    sheet,
    {
      columns: config.dryRun.columns,
      cellWidth: Math.round(config.viewport.width * config.dryRun.scale),
      aspect: config.viewport.width / config.viewport.height,
    },
    outDir,
  );
  return sheet;
});

/** A contact sheet for the run in `outDir`. Failing to draw one fails as a `RenderError` about that run. */
const contactSheet = (
  items: Parameters<typeof drawContactSheet>[0],
  file: string,
  opts: Parameters<typeof drawContactSheet>[2],
  outDir: string,
) =>
  drawContactSheet(items, file, opts).pipe(
    Effect.mapError(
      (cause) => new RenderError({ message: cause.message, recording: outDir, cause }),
    ),
  );

// ---------------------------------------------------------------------------
// Dry run
// ---------------------------------------------------------------------------

export interface DryRunOptions {
  outDir: string;
  /** Skip pacing (instant typing, no waits). Quicker, but no longer the same run the recording will be. */
  fast?: boolean;
  config?: UserScenarioConfig;
  log?: (msg: string) => void;
  /** Run in a tab of the live session's browser when it fits. See RecordOptions.session. */
  session?: boolean;
}

export interface DryRunResult {
  outDir: string;
  steps: { index: number; name: string; detail?: string; file: string }[];
  contactSheet?: string;
  error?: string;
  warnings: string[];
}

/** A screenshot of the page as it is now. */
const screenshot = (page: Page) => tryBrowser(() => page.screenshot({ type: "jpeg", quality: 80 }));

/** A screenshot taken after a step that may have started a navigation, retried until the page holds still. */
const stepShot = (page: Page, attempt = 0): Effect.Effect<Buffer, BrowserError> =>
  screenshot(page).pipe(
    Effect.catchTag("BrowserError", (e) =>
      attempt >= 5
        ? Effect.fail(e)
        : tryBrowser(() => page.waitForLoadState("load", { timeout: 3000 })).pipe(
            // A page still loading after 3s gets its screenshot tried again all the same.
            Effect.catchIf(
              (w) => w.cause instanceof playwrightErrors.TimeoutError,
              () => Effect.void,
            ),
            Effect.andThen(Effect.sleep(300)),
            Effect.andThen(stepShot(page, attempt + 1)),
          ),
    ),
  );

/**
 * Write a screenshot the session took, with what it redacts hidden. It is redacted before it is
 * written, so a screenshot that cannot be redacted fails without ever reaching the disk.
 */
const keepShot = Effect.fnUntraced(function* (
  session: Session,
  jpeg: Buffer,
  file: string,
  config: ScenarioConfig,
) {
  const rects = session.redacting ? yield* session.redactedRectsEffect() : [];
  if (!rects.length) return writeFileSync(file, jpeg);
  const { nativeCanvas } = yield* Effect.promise(() => import("../compositor/canvas.js"));
  const { stillRects } = yield* Effect.promise(() => import("../compositor/redact.js"));
  const { redactJpeg } = yield* Effect.promise(() => import("../compositor/redact-pixels.js"));
  const native = yield* nativeCanvas;
  writeFileSync(file, redactJpeg(native, jpeg, stillRects(rects, config), config.viewport.width));
});

/**
 * Execute the scenario exactly as a recording would (same typing cadence, waits, cursor
 * travel and click holds) but without capturing or rendering, taking a screenshot after
 * every action. Because the page sees the same input at the same pace, a dry run that
 * passes is a recording that will pass. `fast` trades that guarantee for speed.
 */
export const dryRun = Effect.fn("Runner.dryRun")(function* (
  scenario: Scenario,
  opts: DryRunOptions,
): Effect.fn.Return<DryRunResult, BrowserError | ConfigError | RenderError> {
  const log = opts.log ?? (() => {});
  // Saved absolute in the manifest, so a later render finds a theme's font from anywhere.
  const config = withLogoFrom(withThemeFontFrom(resolveConfig(scenario.config, opts.config)));
  const outDir = resolve(opts.outDir);
  const shotsDir = join(outDir, "dry-run");
  if (existsSync(shotsDir)) rmSync(shotsDir, { recursive: true, force: true });
  mkdirSync(shotsDir, { recursive: true });

  const scale = config.dryRun.scale;
  // Render at a lower device scale factor so screenshots are cheap.
  const viewport = {
    ...config.viewport,
    deviceScaleFactor: Math.max(0.25, config.viewport.deviceScaleFactor * scale),
  };
  // Kept outside the run's scope, so an interrupted run still writes the steps that ran.
  const steps: DryRunResult["steps"] = [];
  let error: string | undefined;
  const stepsFile = join(shotsDir, "steps.json");
  let stepsWritten = false;
  const writeSteps = (ran: DryRunResult["steps"], warnings: string[]) => {
    writeFileSync(
      stepsFile,
      JSON.stringify({ steps: ran, error, warnings, config: storedConfig(config) }, null, 2),
    );
    stepsWritten = true;
  };
  const drawSheet = Effect.fnUntraced(function* (ran: DryRunResult["steps"]) {
    if (!config.dryRun.contactSheet || !ran.length) return undefined;
    const sheetPath = join(shotsDir, "contact-sheet.jpg");
    yield* contactSheet(
      ran.map((s) => ({
        file: join(shotsDir, s.file),
        label: `${s.index}. ${s.name}${s.detail ? " · " + s.detail : ""}`,
      })),
      sheetPath,
      {
        columns: config.dryRun.columns,
        cellWidth: Math.round(config.viewport.width * scale),
        aspect: config.viewport.width / config.viewport.height,
      },
      outDir,
    );
    log(`Contact sheet -> ${sheetPath}`);
    return sheetPath;
  });
  const stoppedAfter = (by: string | undefined, ran: DryRunResult["steps"]) =>
    `Stopped${by ? ` by ${by}` : ""} ${ran.length ? `after step ${ran.length}` : "before the first step"}; the steps after it did not run.`;

  const warnings = yield* Effect.scoped(
    Effect.gen(function* () {
      // Left first, so a second signal finds it until the browser has closed.
      yield* leaveLastWord(() => {
        if (!stepsWritten) {
          const ran = steps.slice();
          error ??= stoppedAfter(undefined, ran);
          writeSteps(ran, []);
        }
        return `The steps that ran are listed in ${stepsFile}.`;
      });
      const target = yield* openTarget(config, viewport, opts.session, false, log);
      const dryViewport = target.native
        ? {
            ...viewport,
            width: Math.round(target.native.window.bounds.width),
            height: Math.round(target.native.window.bounds.height),
            deviceScaleFactor: target.native.window.scale,
          }
        : viewport;
      const dryConfig: ScenarioConfig = { ...config, viewport: dryViewport };
      const takeShot = (): Effect.Effect<Buffer, BrowserError> =>
        target.mobile
          ? Effect.gen(function* () {
              const tmp = join(shotsDir, ".mobile-shot.png");
              yield* target.mobile.captureFrame(tmp, "png");
              const { readFileSync } = yield* Effect.promise(() => import("node:fs"));
              return readFileSync(tmp);
            })
          : target.native
            ? Effect.promise(() => import("../native/session-ops.js")).pipe(
                Effect.flatMap(({ captureNativeStill }) => captureNativeStill(target.native)),
                Effect.filterOrFail(
                  (buf): buf is Buffer => buf !== null,
                  () =>
                    new BrowserError({ message: "Native window produced no frame for dry-run." }),
                ),
              )
            : stepShot(target.page);
      let index = 0;
      const start = Date.now();
      // The scenario calls back from outside Effect; the step's screenshot runs with the dry run's services.
      const services = yield* Effect.context();

      const stage = yield* makeSessionStage({
        page: target.page,
        config: dryConfig,
        outDir,
        log,
        storedConfig,
        fast: opts.fast,
        baseDir: scenario.file && dirname(scenario.file),
      });
      const session = new Session(
        target.page,
        dryConfig,
        () => Date.now() - start,
        {
          dry: true,
          stage: stage.controller,
          fast: opts.fast,
          baseDir: scenario.file && dirname(scenario.file),
          app: target.app,
          native: target.native,
          mobile: target.mobile,
        },
        {
          onStep: (name, detail) =>
            Effect.runPromiseWith(services)(
              Effect.gen(function* () {
                index++;
                const file = `step-${String(index).padStart(3, "0")}.jpg`;
                yield* keepShot(session, yield* takeShot(), join(shotsDir, file), dryConfig);
                steps.push({ index, name, detail, file });
                log(`  ${index}. ${name}${detail ? ` ${detail}` : ""}`);
              }),
            ),
        },
      );

      yield* Effect.acquireRelease(Effect.succeed(session), (s) => s.closeSurfaces);
      if (session.privacy) yield* tryBrowser(() => session.privacy!.start());
      const finishNetwork =
        target.page && config.network && config.network.mode !== "passthrough"
          ? yield* tryBrowser(() => networkFixture(target.context, config.network!))
          : undefined;
      // An interrupted dry run is a result too: an agent that cancels one reads steps.json next.
      // The scenario's code runs on until its tab closes, so the steps are the ones done by now.
      yield* Effect.addFinalizer((exit) =>
        Effect.gen(function* () {
          session.stopNativePolling();
          if (Exit.hasInterrupts(exit)) {
            const ran = steps.slice();
            error ??= stoppedAfter((yield* StoppedBy)(), ran);
            writeSteps(ran, session.drainNotes());
            log(`${error} Steps -> ${stepsFile}`);
            // Drawn from small screenshots already on disk, in well under a second.
            yield* drawSheet(ran).pipe(
              // The steps are written; a sheet that cannot be drawn only costs the overview.
              Effect.catchTag("RenderError", (e) =>
                Effect.sync(() => void log(`Contact sheet failed: ${e.message}`)),
              ),
            );
          }
        }),
      );

      yield* runScenarioCode(() => scenario.run(session)).pipe(
        // A failed dry run is a result: its steps up to the failure, and a screenshot of it.
        Effect.catchTag("StepError", (e) =>
          Effect.gen(function* () {
            error = e.message;
            index++;
            const file = `step-${String(index).padStart(3, "0")}-error.jpg`;
            // Hidden as every other screenshot is. One that cannot be is not kept: it would show what the scenario hid.
            const shot = yield* Effect.exit(
              (target.native || target.mobile ? takeShot() : screenshot(target.page)).pipe(
                Effect.flatMap((jpeg) => keepShot(session, jpeg, join(shotsDir, file), dryConfig)),
              ),
            );
            if (Exit.isSuccess(shot)) steps.push({ index, name: "error", detail: error, file });
            else
              log(`  (no screenshot of the failure: ${Cause.pretty(shot.cause).split("\n")[0]})`);
            log(`  ! ${error}`);
          }),
        ),
      );
      if (finishNetwork) yield* tryBrowser(finishNetwork);
      return session.drainNotes();
    }),
  );
  for (const w of warnings) log(`  ! ${w}`);

  writeSteps(steps, warnings);
  const contactSheetPath = yield* drawSheet(steps);
  return { outDir, steps, contactSheet: contactSheetPath, error, warnings };
});

/** Where a run of `scenarioFile` goes when no folder is given: `recordings/<name>-<time>`. */
export function defaultOutDir(scenarioFile: string, name?: string) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return join("recordings", `${name ?? basename(scenarioFile).replace(/\.[^.]+$/, "")}-${stamp}`);
}

/** {@link dryRun} for code outside Effect. */
export const dryRunScenario = (scenario: Scenario, opts: DryRunOptions): Promise<DryRunResult> =>
  Effect.runPromise(dryRun(scenario, opts));

export { Session } from "./session.js";
export type { ScenarioConfig };
