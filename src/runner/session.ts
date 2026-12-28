import { existsSync } from "node:fs";
import { basename, resolve as resolvePath } from "node:path";
import {
  errors as playwrightErrors,
  type CDPSession,
  type ElementHandle,
  type Locator,
  type Page,
} from "playwright";
import { Clock, Effect, Layer, ManagedRuntime, Predicate, Schedule } from "effect";
import type {
  CameraTarget,
  Easing,
  MenuItemInfo,
  Point,
  Rect,
  RecordedEvent,
  RedactStyle,
  ScenarioConfig,
  TouchContact,
  WaitEdit,
} from "../types.js";
import { Terminal, type SurfaceHost } from "../surfaces/terminal.js";
import { showCode, type CodeOptions } from "../surfaces/code-diff.js";
import { PagePrivacy } from "../privacy/page.js";
import type { SubstituteRule } from "../privacy/synthetic.js";
import {
  messageOf,
  BrowserError,
  ConfigError,
  CaptureError,
  StepError,
  TargetNotFound,
  type TargetAmbiguous,
} from "../errors.js";
import { clamp, curvedPath, fitScale, mulberry32, resolveEasing } from "../motion.js";
import { typesCharacter } from "../keys.js";

import {
  cssProblem,
  dropRule,
  giveElements,
  measure,
  measureNow,
  pageSelector,
  trackRules,
  type PageRule,
  type Tracked,
} from "./track.js";
import type { SignalOptions } from "../director/signals.js";
import type { NativeSurface, SurfaceOptions } from "../director/surfaces.js";
import type { SessionStage } from "../stage/actors.js";
import type { ActorOptions, FocusOptions, LayoutOptions, StagePreset } from "../stage/types.js";
import type { TimelineClock, WaitQuietOptions } from "./clock.js";
import {
  capturePlate,
  liftOptions,
  LIFT_IN,
  LIFT_OUT,
  type LiftOptions,
  type LiftRole,
} from "./lift.js";
import { clockSkew } from "./loading.js";

export { fitScale };
import { resolveCursorSpeed } from "../config.js";
import { isEasing } from "../schema/config.js";
import { labelBoxOffset, type InventoryPage } from "../inventory.js";
import {
  DEFAULT_INDEX_PATH,
  targetOf,
  targetMiss,
  candidateLocators,
  findEntry,
  pagesWithHandle,
  isHandle,
  isRoleTarget,
  isTextTarget,
  readIndex,
  resolveTextTargetEffect,
  samePage,
  resolveRoleTargetEffect,
  findAllRoleTargetsEffect,
  tryPage,
  type AvrIndex,
  type Match,
  type TextTarget,
  type RoleTarget,
} from "../resolver.js";
import { devErrorNote } from "./clean.js";
import {
  displayLabel,
  menuLabelKey,
  parseMenuLabels,
  pickRoute,
  rendererMenuName,
  resolveMenuPath,
} from "../menu-layout.js";
import { UNSAFE_ROLES, type ElectronApp, type NativeMenuItem } from "../electron/launch.js";
import type { NativeAppHandle } from "../native/driver.js";
import type { MobileDriverHandle } from "../mobile/driver.js";
import type { NativeTarget } from "../native/client.js";
import {
  durableNativeSelector,
  findNativeRoleTargets,
  isIdTarget,
  mapNativeError,
  matchNativeNodes,
  measureNativeTargets,
  nativeInventoryPage,
  resolveNativeElement,
  runNativeVerb,
  type IdTarget,
  type NativeResolvableTarget,
} from "../native/session-ops.js";
import {
  describeOption,
  fileInputOf,
  listboxOptionIndex,
  nativeOptionIndex,
  openedListbox,
  selectKind,
  uploadControl,
  type SelectOption,
} from "./forms.js";

export type { SelectOption, IdTarget };

/**
 * Anything that can be pointed at, in order of how durable the address is:
 * a `@eNN` handle from `screenplay explore`, a native developer id `{ id }`, a `{ role, name }`
 * pair, a Playwright locator, a CSS selector, a point, or a rectangle.
 */
export type Target =
  | string
  | Locator
  | Point
  | Rect
  | { x: number | string; y: number | string }
  | IdTarget
  | RoleTarget
  | TextTarget;

export interface MoveOptions {
  /** Send each point to the page, including intermediate hover states. */
  live?: boolean;
  /** Travel duration in ms. Derived from distance when omitted. */
  duration?: number;
  easing?: Easing;
  /** Offset from the element centre, in CSS px or fractions (-0.5..0.5) of the element size. */
  offset?: Point;
}

export interface ClickOptions extends MoveOptions {
  button?: "left" | "right" | "middle";
  /** How long the button stays down, in ms. */
  hold?: number;
  clickCount?: number;
  /** Pause after the click, ms. Default 150. */
  settle?: number;
}

export interface TypeOptions {
  /** Send keys at the full human cadence even in fast capture. */
  live?: boolean;
  /** Words per minute. */
  wpm?: number;
  /** 0..1 jitter of the per-key delay. */
  jitter?: number;
  /** Probability 0..1 of a typo that is immediately corrected. Default 0. */
  mistakes?: number;
  /** Type instantly with no animation. */
  instant?: boolean;
  /** Click the target before typing. Default true when a target is given. */
  click?: boolean;
  /** Pause after typing, ms. Default 200. */
  settle?: number;
  /** Force the typed text on or off in the on-screen key overlay, overriding keys.mode. */
  showKeys?: boolean;
}

export interface ScrollOptions {
  dx?: number;
  dy?: number;
  duration?: number;
  easing?: Easing;
  /** Where to place the element when scrolling to a target. Default "center". */
  block?: "start" | "center" | "end";
  /** Margin from the block edge, CSS px. Default 40. */
  margin?: number;
}

export interface ZoomOptions {
  /** Absolute camera scale. When omitted and the target is an element or rect, the scale is computed to fit. */
  scale?: number;
  duration?: number;
  easing?: Easing;
  /** Margin fraction around the fitted target. */
  margin?: number;
  /** Pan after the cursor while zoomed, as far as keeps the target in frame. Default false. */
  follow?: boolean;
  /** Wait for the zoom animation to complete before continuing. Default true. */
  wait?: boolean;
}

export interface RedactOptions {
  /** Overrides the look's `redact.style` for this one. */
  style?: RedactStyle;
  /** Overrides the look's `redact.amount` for this one, in page CSS px. */
  amount?: number;
}

export interface CalloutOptions {
  /** `arrow` points at the element from its label; `box` draws round it. Default the look's `callouts.style`. */
  style?: "arrow" | "box";
  /** The side of the element the label goes on, when it fits there. Default the side with room. */
  side?: "top" | "bottom" | "left" | "right";
  /** Pause after it appears, ms. Default 300. */
  wait?: number;
}

export interface CheckpointOptions {
  /** Optional hook to verify or restore app state before resuming from this checkpoint. Return false to fall back to replay. */
  restore?: () => Promise<boolean | void>;
  /** Optional human-readable note saved alongside the checkpoint metadata. */
  note?: string;
}

export interface TapOptions {
  /** Press duration in ms. Default 80. */
  duration?: number;
  /** Pause after the tap, ms. Default 150. */
  settle?: number;
  /** Offset from element centre, in CSS px or fractions (-0.5..0.5). */
  offset?: Point;
  /** Number of consecutive taps (e.g. 2 for double-tap). Default 1. */
  count?: number;
}

export interface LongPressOptions {
  /** Hold duration in ms. Default 600. */
  duration?: number;
  /** Pause after release, ms. Default 150. */
  settle?: number;
  /** Offset from element centre, in CSS px or fractions (-0.5..0.5). */
  offset?: Point;
}

export interface SwipeOptions {
  /** Swipe travel duration in ms. Default 350. */
  duration?: number;
  /** Number of interpolated touchMove steps. Default 12. */
  steps?: number;
  /** Path easing curve. Default "easeOut". */
  easing?: Easing;
  /** Pause after lift, ms. Default 180. */
  settle?: number;
  /** Offset applied to element targets, in CSS px or fractions. */
  offset?: Point;
}

export type FlingDirection = "up" | "down" | "left" | "right";

export interface FlingOptions {
  /** Fling travel distance in viewport CSS px. Default 60% of the relevant viewport side. */
  distance?: number;
  /** Fling duration in ms. Default 180. */
  duration?: number;
  /** Starting target for the fling. Default viewport centre. */
  from?: Target;
  /** Pause after lift, ms. Default 220. */
  settle?: number;
}

export interface PinchOptions {
  /** Zoom factor: > 1 spreads fingers apart (zoom in), < 1 pinches together (zoom out). */
  scale: number;
  /** Gesture duration in ms. Default 450. */
  duration?: number;
  /** Initial half-distance between the two fingers in CSS px. Default 70. */
  spread?: number;
  /** Number of interpolated touchMove steps. Default 16. */
  steps?: number;
  /** Pause after lift, ms. Default 200. */
  settle?: number;
  /** Offset from element centre, in CSS px or fractions. */
  offset?: Point;
}

export interface RotateOptions {
  /** Rotation angle in degrees (positive = clockwise). */
  degrees: number;
  /** Gesture duration in ms. Default 450. */
  duration?: number;
  /** Finger orbit radius around target centre in CSS px. Default 80. */
  radius?: number;
  /** Number of interpolated touchMove steps. Default 16. */
  steps?: number;
  /** Pause after lift, ms. Default 200. */
  settle?: number;
  /** Offset from element centre, in CSS px or fractions. */
  offset?: Point;
}

export interface ShakeOptions {
  /** Peak acceleration magnitude (m/s^2) for synthetic web `devicemotion` events. Default 18. */
  intensity?: number;
  /** Duration of the shake beat in ms. Default 350. */
  duration?: number;
  /** Pause after the shake, ms. Default 200. */
  settle?: number;
}

export interface SessionHooks {
  /** Called after each user-visible action. Used by dry runs to capture screenshots. */
  onStep?: (name: string, detail?: string) => Promise<void>;
  /** Called as a wait ends, when the page may have changed with no step to show it. Must not block. */
  onWaited?: () => void;
  /** Called when a scenario reaches `s.checkpoint(name, opts)`. */
  checkpoint?: (name: string, stepIndex: number, opts?: CheckpointOptions) => Promise<void>;
  /**
   * Runs a chapter: a recording makes it a take of its own (runner/chapters.ts). Without it, as in
   * a dry run, the chapter's setup and body run in line.
   */
  chapter?: (chapter: ChapterSpec) => Promise<void>;
  chapters?: (chapters: readonly ChapterSpec[]) => Promise<void>;
}

export interface ChapterOptions {
  /**
   * Brings the app to where the chapter starts, off camera. It runs before every take of the
   * chapter, alone or in a full run, so the two are the same take. Without one, the chapter
   * starts where the chapter before it ended.
   */
  setup?: () => Promise<void>;
}

/** A chapter as `s.chapter()` was given it. */
export interface ChapterSpec {
  name: string;
  setup?: (session: Session) => Promise<void>;
  body: (session: Session) => Promise<void>;
}

export interface SessionMode {
  stage?: SessionStage;
  surfaceId?: string;
  match?: RegExp;
  mask?: (text: string) => string;
  timeline?: TimelineClock;
  probeLastFrame?: () => Promise<number>;
  /** True while a watched loading indicator is currently visible on the page. */
  isLoading?: () => boolean;
  /** A dry run does not capture frames. Its pacing is the same as a recording unless `fast` is set. */
  dry: boolean;
  /**
   * Skip all pacing: no waits, no cursor travel, text inserted in one go. The page then sees
   * something a recording never does, so a fast run can pass where the recording fails (or
   * the reverse). Used by the live session, where an agent is waiting on each step.
   */
  fast?: boolean;
  /** Run off camera without pacing, preserving keyboard events and other page input. */
  replay?: boolean;
  /**
   * An agent is rehearsing live: a step that would only warn in a recording (typing into
   * something that is not a text field) fails, so it never reaches the exported scenario.
   */
  rehearsal?: boolean;
  /** The folder a relative upload path is read from: the scenario file's. The working directory when unset. */
  baseDir?: string;
  /**
   * The Electron app the page is a window of: its native menus, and the check after every step
   * that the app stayed off screen.
   */
  app?: ElectronApp;
  /**
   * The native desktop app window driven through `screenplay-native` (macOS AX / Windows UIA).
   */
  native?: NativeAppHandle;
  /**
   * The iOS Simulator or Android Emulator driven through `xcrun simctl`/`idb` or `adb`/`uiautomator`.
   */
  mobile?: MobileDriverHandle;
}

type GotoOptions = {
  waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit";
  edit?: WaitEdit;
};
type WaitForOptions = {
  state?: "visible" | "attached" | "hidden" | "detached";
  timeout?: number;
  edit?: WaitEdit;
};
type ReadyOptions = { timeout?: number; settle?: number; edit?: WaitEdit };

/** A native context menu the app opened, as the take logged it, until it is picked from or closed. */
interface OpenMenu {
  id: number;
  x: number;
  y: number;
  items: MenuItemInfo[];
  native: ReadonlyArray<NativeMenuItem>;
}

/** A native menu item as the event log keeps it: its label as it reads, without its role. */
const eventItem = (item: NativeMenuItem): MenuItemInfo => ({
  label: displayLabel(item.label),
  type: item.type,
  enabled: item.enabled,
  ...(item.checked !== undefined ? { checked: item.checked } : {}),
  ...(item.accelerator ? { accelerator: item.accelerator } : {}),
  ...(item.submenu ? { submenu: item.submenu.map(eventItem) } : {}),
});

/** Why the item at `path` must not be clicked in a hidden take, or undefined. */
const unsafeRole = (items: ReadonlyArray<NativeMenuItem>, path: ReadonlyArray<number>) => {
  let level: ReadonlyArray<NativeMenuItem> | undefined = items;
  let item: NativeMenuItem | undefined;
  for (const i of path) {
    item = level?.[i];
    level = item?.submenu;
  }
  const role = item?.role?.toLowerCase();
  return role && Object.hasOwn(UNSAFE_ROLES, role)
    ? `${JSON.stringify(displayLabel(item!.label))} ${UNSAFE_ROLES[role]}, so screenplay won't pick it in a hidden take.`
    : undefined;
};

/** What a step's helpers fail with. A step turns the target errors into its StepError. */
type Failure = StepError | BrowserError | TargetNotFound | TargetAmbiguous;

/** A target that did not resolve fails the step that used it, under the step's name and with the same message. */
const asStep = <A, R>(
  effect: Effect.Effect<A, Failure, R>,
  step: string,
): Effect.Effect<A, StepError | BrowserError, R> =>
  Effect.catchTag(effect, ["TargetNotFound", "TargetAmbiguous"], (e) =>
    Effect.fail(new StepError({ step, message: e.message, cause: e })),
  );

/**
 * A wait on the target's own element. Running out of time means the element never showed up,
 * which is a target that was not found; any other failure is the browser's.
 */
const waitOnTarget = (
  wait: () => Promise<void>,
): Effect.Effect<void, TargetNotFound | BrowserError> =>
  tryPage(wait).pipe(
    Effect.catchTag("BrowserError", (e): Effect.Effect<never, TargetNotFound | BrowserError> =>
      e.cause instanceof playwrightErrors.TimeoutError
        ? Effect.fail(new TargetNotFound({ message: e.message, cause: e.cause }))
        : Effect.fail(e),
    ),
  );

/** Every pause a step takes. These are the video's pacing, so they run on the Clock. */
const pause = (ms: number): Effect.Effect<void> => Effect.sleep(Math.max(0, ms));

/** Steps that only add to what is drawn over the video, so a spotlight need not be re-measured after them. */
const OVERLAY_STEPS = new Set([
  "spotlight",
  "spotlightOff",
  "lift",
  "unlift",
  "caption",
  "say",
  "sound",
  "mark",
  "redact",
  "unredact",
  "callout",
  "calloutOff",
]);

/**
 * A redaction or callout the session follows. Page rules are matched by the page itself; a
 * locator's elements are handed to the page after each step and page load, since a re-render or
 * a navigation replaces them.
 */
interface Followed {
  id: string;
  /** What the event log and `unredact(target)` call it. */
  label: string;
  kind: "redact" | "callout";
  rule?: PageRule;
  locator?: Locator;
  /** A callout points at what of its element is drawn: this part of the element's box. */
  inset?: { dx: number; dy: number; width: number; height: number } | null;
  /** A rect redaction: hidden where it is on screen, since there is no element to follow. */
  rect?: Rect;
  /** A redaction from the config, which lasts the whole take. */
  fromConfig?: boolean;
  /** Native app target tracked via `screenplay-native` `rects` polling. */
  nativeTarget?: NativeTarget;
  /** Most recent resolved rects for fail-closed native redaction. */
  lastRects?: Rect[];
}

interface RedactionSnapshot {
  configArmed: boolean;
  sequence: number;
  rules: Array<
    {
      event: Extract<RecordedEvent, { type: "redact" }>;
      label: string;
      fromConfig?: boolean;
    } & ({ rule: PageRule } | { rect: Rect })
  >;
}

/**
 * The scripting surface handed to scenarios. Every method both drives the real browser
 * and appends to the event log that the compositor later uses for cursor and camera.
 *
 * Each async method runs an Effect program, also public as the method's name plus `Effect`
 * (`click` runs `clickEffect`), on one runtime per session. The two share the session's state,
 * so code that runs Effect itself can mix them.
 */
export class Session {
  readonly events: RecordedEvent[] = [];
  private cursor: Point;
  private pressed = false;
  private recordingState: "idle" | "recording" | "paused" | "stopped" = "idle";
  private rng: () => number;
  private manualZoomActive = false;
  private index: AvrIndex | null = null;
  private indexLoaded = false;
  private waitEditStack: WaitEdit[][] = [];
  /** Things a step did that the author should know about but that did not fail it. */
  private notes: string[] = [];
  /** Where the scenario is among its chapters. Only a chapter records, once a scenario has one. */
  private chapterState: "none" | "inside" | "between" = "none";
  private chaptersBegun = 0;
  /** Implicit 1-based index of the last step executed on this session. */
  private stepCount = 0;
  /** The dev error overlays already warned about, so each is said once. */
  private devErrorsSeen = new Set<string>();
  /** Runs every step's program. One per session rather than one per call, so what the steps share is provided in one place. */
  private readonly runtime: ManagedRuntime.ManagedRuntime<never, never>;
  /** The time the page's clock is read against: the wall clock, or a deterministic take's page time. */
  private readonly wallNow: () => number;
  private readonly timeline?: TimelineClock;
  private navigationAt = 0;
  private lastActionMutated = false;
  /** The app's context menu that is open now, as the viewer sees it drawn. */
  private openMenu: OpenMenu | null = null;
  private rendererMenu: { id: number; signature: string; items: MenuItemInfo[] } | null = null;
  private nextRendererMenu = -1;
  /**
   * The last change to the app's context menus that the take has looked at (each popup's open
   * and close is one), the last popup it saw open, and the last stopped call of the app's.
   */
  private popupsSeen = 0;
  private lastPopup = 0;
  private guardedSeen = 0;
  /** The last text field typed into in native mode, so `s.press("Meta+a")` can delegate to `selectAll`. */
  private lastNativeTextTarget: NativeResolvableTarget | null = null;
  /** Periodic poller for native redactions and callouts while recording. */
  private nativePoll: NodeJS.Timeout | null = null;
  private nativePollBusy = false;
  /** Lazily opened CDP session used for multi-touch `Input.dispatchTouchEvent` calls. */
  private touchCdp: CDPSession | null = null;
  private nextTouchId = 1;

  /**
   * `pace` is the clock the steps' pauses and waits run on, when it is not the wall clock: a
   * deterministic take's page time, so a pause lasts as long in the video however slowly the
   * frames are drawn. `clock` should read the same time.
   */
  constructor(
    page: Page | null,
    readonly config: ScenarioConfig,
    private clock: () => number,
    private mode: SessionMode = { dry: false },
    private hooks: SessionHooks = {},
    private onRecordingChange: (
      state: "start" | "pause" | "resume" | "stop",
    ) => Promise<void> = async () => {},
    pace?: Clock.Clock,
  ) {
    this.page = page as Page;
    this.privacy = page
      ? new PagePrivacy(
          page,
          config,
          () => this.now(),
          (e) => this.log(e),
          (m) => this.note(m),
        )
      : undefined;
    this.timeline = pace ? undefined : mode.timeline;
    this.runtime = ManagedRuntime.make(pace ? Layer.succeed(Clock.Clock)(pace) : Layer.empty);
    this.wallNow = pace ? () => pace.currentTimeMillisUnsafe() : Date.now;
    this.cursor = { x: config.viewport.width / 2, y: config.viewport.height / 2 };
    this.rng = mulberry32(1337);
    // The address the title bar shows. History API navigations count: they fire framenavigated too.
    page?.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) {
        this.shell?.hide();
        this.navigationAt = this.wallNow();
        this.noteUrl(frame.url());
      }
    });
  }

  /** The take's shared clock and surface registry, also available on actor handles. */
  get stage() {
    if (!this.mode.stage)
      throw new StepError({ step: "stage", message: "Use a stage during recording or a dry run." });
    return this.mode.stage.stage;
  }

  readonly actorEffect = Effect.fn("Session.actor")(
    { self: this },
    function* (id: string, opts?: ActorOptions): Effect.fn.Return<Session, StepError> {
      if (!this.mode.stage)
        return yield* new StepError({
          step: "actor",
          message: "Open actors during recording or a dry run.",
        });
      return yield* this.mode.stage.surface(id, { ...opts, kind: "browser" });
    },
  );

  /** Open an isolated browser on the master recording clock. */
  actor(id: string, opts?: ActorOptions): Promise<Session> {
    return this.runtime.runPromise(this.actorEffect(id, opts));
  }

  get director() {
    return this.stage.director;
  }

  /** Record a cue on the master clock. An actor defaults to its own surface. */
  emit(name: string, options: SignalOptions = {}) {
    this.stage.emit(name, { ...options, from: options.from ?? this.mode.surfaceId });
  }

  readonly surfaceEffect = Effect.fn("Session.surface")(
    { self: this },
    function* (
      id: string,
      options: SurfaceOptions,
    ): Effect.fn.Return<Session | undefined, StepError> {
      const controller = this.mode.stage;
      if (!controller)
        return yield* new StepError({
          step: "surface",
          message: "Open surfaces during recording or a dry run.",
        });
      const open = controller.surface(id, options);
      if (options.kind !== "native" || options.required) return yield* open;
      // An optional native helper can be missing or lack permission on this machine.
      return yield* open.pipe(
        Effect.catchTag("StepError", (e) =>
          e.cause instanceof BrowserError ||
          e.cause instanceof ConfigError ||
          e.cause instanceof CaptureError
            ? Effect.sync(() => {
                controller.log(`Skipping native surface "${id}": ${e.message}`);
                return undefined;
              })
            : Effect.fail(e),
        ),
      );
    },
  );

  /** Each producer owns a Session. Drive it via .terminal, .code(), or the normal page verbs. */
  surface(
    id: string,
    options: Exclude<SurfaceOptions, NativeSurface> | (NativeSurface & { required: true }),
  ): Promise<Session>;
  surface(id: string, options: SurfaceOptions): Promise<Session | undefined>;
  surface(id: string, options: SurfaceOptions) {
    return this.runtime.runPromise(this.surfaceEffect(id, options));
  }

  readonly layoutEffect = (
    preset: StagePreset,
    surfaces?: readonly string[],
    opts?: LayoutOptions,
  ) =>
    Effect.try({
      try: () => this.stage.layout(preset, surfaces, opts),
      catch: (cause) => new StepError({ step: "layout", message: messageOf(cause), cause }),
    });

  /** Cue a layout transition. The scenario can keep interacting while it plays. */
  layout(preset: StagePreset, surfaces?: readonly string[], opts?: LayoutOptions) {
    return this.runtime.runPromise(this.layoutEffect(preset, surfaces, opts));
  }

  readonly focusEffect = (id: string, opts?: FocusOptions) =>
    Effect.try({
      try: () => this.stage.focus(id, opts),
      catch: (cause) => new StepError({ step: "focus", message: messageOf(cause), cause }),
    });

  focus(id: string, opts?: FocusOptions) {
    return this.runtime.runPromise(this.focusEffect(id, opts));
  }

  private get surfaceHost(): SurfaceHost {
    return {
      page: this.page,
      baseDir: this.mode.baseDir,
      emit: this.mode.surfaceId ? (name, options) => this.emit(name, options) : undefined,
      match: this.mode.match,
      mask: this.mode.mask,
      wait: (ms) => this.runtime.runPromise(this.waitVideo(ms, { minRealMs: 20, maxRealMs: 25 })),
      step: (name) => this.runtime.runPromise(this.step(name)),
    };
  }

  private shell?: Terminal;
  get terminal() {
    return (this.shell ??= new Terminal(
      this.surfaceHost,
      this.config.terminal ?? {},
      this.viewport,
    ));
  }
  readonly closeSurfaces = Effect.suspend(() => this.shell?.close ?? Effect.void);

  readonly codeEffect = Effect.fn("Session.code")({ self: this }, function* (options: CodeOptions) {
    this.shell?.hide();
    yield* Effect.tryPromise({
      try: () => showCode(this.surfaceHost, options),
      catch: (cause) =>
        cause instanceof StepError
          ? cause
          : new StepError({ step: "code", message: messageOf(cause), cause }),
    });
  });
  code(options: CodeOptions) {
    return this.runtime.runPromise(this.codeEffect(options));
  }

  readonly page: Page;
  readonly privacy?: PagePrivacy;

  /** Replace fields before paint, including on subsequent navigations. Call before goto. */
  async substitute(rules: readonly SubstituteRule[]) {
    if (!this.privacy)
      throw new StepError({ step: "substitute", message: "Substitution requires a web page." });
    await this.privacy.add(rules);
  }

  private lastUrl = "";

  private noteUrl(url: string) {
    if (!url || url === this.lastUrl || url === "about:blank") return;
    this.lastUrl = url;
    this.log({ type: "url", t: this.now(), url });
  }

  get viewport() {
    return this.config.viewport;
  }

  /** Current cursor position in CSS px. */
  get cursorPosition(): Point {
    return { ...this.cursor };
  }

  /** Current 1-based step index executed so far. */
  get currentStepIndex(): number {
    return this.stepCount;
  }

  /** Snapshot cursor and overlay-relevant session state for step checkpoints. */
  snapshotOverlayState() {
    return {
      cursor: { ...this.cursor },
      manualZoomActive: this.manualZoomActive,
      recordingState: this.recordingState,
      lastUrl: this.lastUrl,
      stepIndex: this.stepCount,
    };
  }

  /** Restore cursor and overlay state saved by a prior checkpoint. */
  restoreOverlayState(snap: {
    cursor: Point;
    manualZoomActive: boolean;
    recordingState: "idle" | "recording" | "paused" | "stopped";
    lastUrl: string;
    stepIndex: number;
  }) {
    this.cursor = { ...snap.cursor };
    this.manualZoomActive = snap.manualZoomActive;
    this.recordingState = snap.recordingState;
    this.lastUrl = snap.lastUrl;
    this.stepCount = snap.stepIndex;
  }

  /** Warnings collected since the last call: a zoom that could not fit, typing that may have gone nowhere. */
  drainNotes(): string[] {
    const out = this.notes;
    this.notes = [];
    return out;
  }

  /** An easing the list lacks is drawn as `smooth`, as it always was; the note says so. */
  private easingOf(given: Easing | undefined, fallback: Easing): Easing {
    if (given === undefined || isEasing(given)) return given ?? fallback;
    this.note(
      `easing ${JSON.stringify(given)} is not linear, smooth, snappy, spring, easeOut, easeIn or four bezier numbers; used smooth.`,
    );
    return "smooth";
  }

  private note(msg: string) {
    this.notes.push(msg);
  }

  private log(ev: RecordedEvent) {
    const mask = this.mode.mask;
    if (mask) {
      if (ev.type === "step" && ev.detail) ev.detail = mask(ev.detail);
      if (ev.type === "url") ev.url = mask(ev.url);
      if (ev.type === "idle") ev.reason = mask(ev.reason);
    }
    this.events.push(ev);
    if (ev.type === "mousedown" && this.mode.surfaceId)
      this.emit(this.mode.native ? "native.click" : "browser.click", {
        rect: { x: ev.x, y: ev.y, width: 0, height: 0 },
      });
  }

  private now() {
    return this.timeline?.now() ?? this.clock();
  }

  setFast(fast: boolean) {
    const previous = !!this.mode.fast;
    this.mode = { ...this.mode, fast };
    return previous;
  }

  setReplay(replay: boolean) {
    const previous = !!this.mode.replay;
    this.mode = { ...this.mode, replay };
    return previous;
  }

  private get skipsPacing() {
    return this.mode.fast || this.mode.replay;
  }

  private get fastTimeline() {
    return !this.skipsPacing && this.timeline?.pacing === "fast" ? this.timeline : undefined;
  }

  private waitVideo(ms: number, opts: WaitQuietOptions = {}) {
    if (this.skipsPacing) return Effect.void;
    const timeline = this.fastTimeline;
    if (!timeline) return pause(ms);
    // A freshly navigated document may still be awaiting its first screencast frame.
    const pending =
      this.navigationAt > timeline.lastFrameWallMs() ? this.navigationAt + 120 - this.wallNow() : 0;
    return timeline.waitQuiet(ms, {
      ...opts,
      minRealMs: Math.max(pending, opts.minRealMs ?? 0),
      probeLastFrame: this.mode.probeLastFrame,
      beforeAdvance: this.followed.size ? this.flushTracked(timeline) : undefined,
      keepRealWhile:
        opts.keepRealWhile ?? (() => !!(this.mode.isLoading?.() || this.mode.stage?.isLoading())),
    });
  }

  private clickHold(hold?: number) {
    return hold === undefined
      ? this.waitVideo(this.config.motion.clickHold, { quietMs: 0, maxRealMs: 0 })
      : pause(hold);
  }

  private readonly stretch = Effect.fnUntraced(
    { self: this },
    function* (timeline: TimelineClock, start: number, duration: number) {
      if (this.now() - start >= duration) return;
      if (this.followed.size) yield* this.flushTracked(timeline);
      timeline.stretch(this.now() - start, duration);
    },
  );

  private fromWall(wall: number) {
    return this.timeline?.toTake(wall) ?? wall - (this.wallNow() - this.now());
  }

  /** The hook a dry run or a recording takes its screenshots and checks in. What it throws fails the step as is. */
  private readonly step = Effect.fnUntraced(
    { self: this },
    function* (name: string, detail?: string) {
      this.lastActionMutated =
        !OVERLAY_STEPS.has(name) &&
        name !== "zoom" &&
        name !== "zoomOut" &&
        name !== "ready" &&
        name !== "chapter";
      if (!OVERLAY_STEPS.has(name)) {
        yield* this.followSpotlight();
        yield* this.handFollowed();
      }
      if (name !== "mark" && name !== "checkpoint") this.stepCount++;
      this.log({ type: "step", t: this.now(), name, detail });
      const onStep = this.hooks.onStep;
      if (onStep) yield* Effect.promise(() => onStep(name, detail));
      // An overlay step leaves the page as it was.
      if (OVERLAY_STEPS.has(name)) return;
      if (this.mode.native) {
        yield* this.mode.native.assertPinned.pipe(
          Effect.mapError(
            (e) =>
              new StepError({
                step: `${name}${detail ? ` ${detail.slice(0, 40)}` : ""}`,
                message: e.message,
                cause: e,
              }),
          ),
        );
        return;
      }
      const devError = yield* devErrorNote(
        this.page,
        this.config,
        this.devErrorsSeen,
        `${name}${detail ? ` ${detail.slice(0, 40)}` : ""}`,
      );
      if (devError) this.note(devError);
      yield* this.checkApp(`${name}${detail ? ` ${detail.slice(0, 40)}` : ""}`);
    },
  );

  // ----------------------------------------------------------------------
  // An Electron app's window: its native menus, and its staying hidden
  // ----------------------------------------------------------------------

  /**
   * After a step: no window of the app showed or took focus, which fails the take, and what the
   * app tried that the hook stopped, which the take is told about.
   */
  private readonly checkApp = Effect.fnUntraced(
    { self: this },
    function* (after: string) {
      const app = this.mode.app;
      if (!app) return;
      yield* this.notePopups();
      const report = yield* app.report;
      if (report.violations.length)
        return yield* new StepError({
          step: after,
          message: `${app.binary.name} ${report.violations
            .slice(0, 3)
            .map((v) => `window ${v.window} was ${v.what}`)
            .join(
              "; ",
            )} after ${after}. screenplay hid it again within 50 ms and stopped the take. The app shows windows a way the hook does not catch; report it with the app and its Electron version (${app.binary.electron ?? "unknown"}).`,
        });
      const fresh = report.guarded.filter((g) => g.t > this.guardedSeen);
      if (fresh.length) {
        this.guardedSeen = Math.max(...fresh.map((g) => g.t));
        // What would have reached the person at the computer. Every app shows and focuses its
        // windows and keeps a recent-documents list, which says nothing about this take.
        const shown = fresh.filter((g) =>
          /^(shell|dialog|Notification|globalShortcut|autoUpdater|systemPreferences|webContents|page)\.|^app\.(relaunch|showAboutPanel|setLoginItemSettings|setAsDefaultProtocolClient|moveToApplicationsFolder)$/.test(
            g.what,
          ),
        );
        const counted = new Map<string, number>();
        for (const g of shown) {
          const call = `${g.what}${g.detail ? ` (${g.detail})` : ""}`;
          counted.set(call, (counted.get(call) ?? 0) + 1);
        }
        const calls = [...counted]
          .slice(0, 8)
          .map(([call, n]) => (n > 1 ? `${call} ${n} times` : call));
        if (counted.size > 8) calls.push(`${counted.size - 8} more`);
        if (calls.length)
          this.note(
            `${app.binary.name} called ${calls.join(", ")} after ${after}; screenplay stopped ${shown.length > 1 ? "them" : "it"}, so nothing reached the screen.`,
          );
      }
    },
    // An app that stops answering its main process fails the step it stopped answering in.
    (effect, after) =>
      Effect.catchTag(effect, "BrowserError", (e) =>
        Effect.fail(new StepError({ step: after, message: e.message, cause: e })),
      ),
  );

  /**
   * The take's time for a moment the app's main process noted on the wall clock: what happened
   * between two looks is logged when it happened, not when the take looked.
   */
  private atAppTime(wall: number | null) {
    const now = this.now();
    return wall === null ? now : Math.min(now, this.fromWall(wall));
  }

  /**
   * The context menus the app opened or closed since the last look, logged as the viewer sees
   * them: one the app closes itself (`Menu.closePopup`) closes then, in the video too.
   */
  private readonly notePopups = Effect.fnUntraced({ self: this }, function* () {
    const app = this.mode.app;
    if (!app) return;
    const changes = yield* app.popupsAfter(this.popupsSeen);
    for (const p of changes) {
      this.popupsSeen = Math.max(this.popupsSeen, p.seq);
      if (p.id > this.lastPopup) {
        this.lastPopup = p.id;
        const opened = this.atAppTime(p.openedAt);
        // A new menu replaces the one on screen, as it does for a person.
        if (this.openMenu) this.log({ type: "menuClose", t: opened, id: this.openMenu.id });
        const items = p.items.map(eventItem);
        const at = { x: p.x ?? this.cursor.x, y: p.y ?? this.cursor.y };
        this.openMenu = { id: p.id, ...at, items, native: p.items };
        this.log({ type: "menuOpen", t: opened, id: p.id, ...at, items });
      }
      // Closed by the app, perhaps between two looks. One screenplay closed is no longer open here.
      if (!p.open && this.openMenu?.id === p.id) {
        this.openMenu = null;
        this.log({ type: "menuClose", t: this.atAppTime(p.closedAt), id: p.id });
      }
    }
    const rendered = this.page.getByRole("menu").filter({ visible: true }).first();
    const snapshot = yield* tryPage(async () =>
      (await rendered.count())
        ? rendered.evaluate((element) => {
            const rect = element.getBoundingClientRect();
            const items = [...element.querySelectorAll('[role^="menuitem"]')].map((item) => {
              const clone = item.cloneNode(true) as Element;
              clone.querySelectorAll('.keybinding, [role="menu"]').forEach((e) => e.remove());
              return {
                label: item.getAttribute("aria-label") || clone.textContent?.trim() || "",
                type:
                  item.getAttribute("aria-haspopup") === "true"
                    ? ("submenu" as const)
                    : ("normal" as const),
                enabled:
                  item.getAttribute("aria-disabled") !== "true" &&
                  !item.classList.contains("disabled"),
              };
            });
            return { x: rect.x, y: rect.y, items };
          })
        : null,
    );
    const signature = snapshot ? JSON.stringify(snapshot.items) : "";
    if (this.rendererMenu && this.rendererMenu.signature !== signature) {
      this.log({ type: "menuClose", t: this.now(), id: this.rendererMenu.id });
      this.rendererMenu = null;
    }
    if (snapshot && !this.rendererMenu) {
      const id = this.nextRendererMenu--;
      this.rendererMenu = { id, signature, items: snapshot.items };
      this.log({ type: "menuOpen", t: this.now(), id, renderer: true, ...snapshot });
    }
  });

  /** A right-click's menu, once the app has opened it: it asks the main process after the page. */
  private readonly awaitPopup = Effect.fnUntraced({ self: this }, function* () {
    if (!this.mode.app) return;
    const deadline = Date.now() + 600;
    const seen = this.lastPopup;
    while (Date.now() < deadline) {
      yield* this.notePopups();
      if (this.lastPopup > seen || this.rendererMenu) return;
      yield* Effect.sleep(25);
    }
  });

  /** The app's context menu open now, as the take drew it. A rehearsal lists it, since nothing shows on screen. */
  get openContextMenu(): { items: MenuItemInfo[] } | null {
    return this.openMenu ?? this.rendererMenu;
  }

  /** Close the open context menu as a click elsewhere would. Every input step but a move does. */
  private readonly closeMenu = Effect.fnUntraced({ self: this }, function* () {
    const menu = this.openMenu;
    const app = this.mode.app;
    if (!menu || !app) return;
    this.openMenu = null;
    yield* app.closePopup(menu.id);
    this.log({ type: "menuClose", t: this.now(), id: menu.id });
  });

  readonly menuEffect = Effect.fn("Session.menu")(
    { self: this },
    function* (
      labels: string | ReadonlyArray<string>,
      opts: MoveOptions = {},
    ): Effect.fn.Return<void, StepError | BrowserError> {
      const want = parseMenuLabels(labels);
      const step = `menu ${want.join(" > ")}`;
      const native = this.mode.native;
      if (native) {
        if (want.length < 2) {
          return yield* new StepError({
            step,
            message:
              'Native app menu commands need a menu and item path, such as s.menu(["File", "Save"]) or s.menu("File > Save"). Context menus require isolated mode.',
          });
        }
        yield* asStep(runNativeVerb(native, "menu", step, undefined, { path: want }), step);
        const picked = want.map(displayLabel);
        this.log({ type: "menuPick", t: this.now(), labels: picked });
        if (!this.skipsPacing) yield* pause(200);
        yield* this.step("menu", picked.join(" › "));
        return;
      }
      const app = this.mode.app;
      if (!app)
        return yield* new StepError({
          step,
          message:
            "s.menu() picks from an app's native menus, and this take records a web page. Click the page's own menu instead.",
        });
      const fail = (message: string) => new StepError({ step, message });
      yield* this.notePopups();
      if (
        this.rendererMenu &&
        want.length > 1 &&
        !this.rendererMenu.items.some((item) => menuLabelKey(item.label) === menuLabelKey(want[0]))
      ) {
        // A fully qualified app command can follow a right-click in a rehearsal. Close the
        // renderer context menu before opening a top-level menubar item of that name.
        const top = this.page
          .getByRole("menubar")
          .getByRole("menuitem", { name: displayLabel(want[0]), exact: true });
        if (yield* tryPage(() => top.count())) {
          yield* tryPage(() => this.page.keyboard.press("Escape"));
          yield* this.notePopups();
        }
      }
      const menu = this.openMenu;
      let picked: string[];
      if (menu) {
        const found = resolveMenuPath(menu.items, want, "The context menu");
        if ("error" in found) return yield* fail(found.error);
        const unsafe = unsafeRole(menu.native, found.path);
        if (unsafe) return yield* fail(unsafe);
        // The cursor goes to the item in the menu as it is drawn, opening each submenu on the way:
        // across into a submenu at the height of the row that opened it, then to the row.
        const { panels, points } = pickRoute(menu.items, menu, found.path, this.viewport);
        for (const [i, point] of points.entries()) {
          if (i > 0) yield* this.moveToPoint({ x: panels[i].x + 14, y: this.cursor.y }, opts);
          yield* this.moveToPoint(point, opts);
          if (i < points.length - 1 && !this.skipsPacing) yield* pause(250);
        }
        yield* this.shownClick();
        const clicked = yield* app.click({ popup: menu.id, path: found.path });
        if ("error" in clicked)
          return yield* fail(
            clicked.error === "closed"
              ? "The context menu closed before the pick: the app closed it."
              : `The pick did not go through: ${clicked.error}.`,
          );
        this.openMenu = null;
        picked = found.labels;
        this.log({ type: "menuPick", t: this.now(), id: menu.id, labels: picked });
      } else {
        const bar = yield* app.appMenu;
        const renderedContext = this.rendererMenu;
        if (bar && !renderedContext) {
          const found = resolveMenuPath(bar.map(eventItem), want, "The app's menu");
          if ("error" in found) return yield* fail(found.error);
          const unsafe = unsafeRole(bar, found.path);
          if (unsafe) return yield* fail(unsafe);
          const clicked = yield* app.click({ popup: null, path: found.path });
          if ("error" in clicked)
            return yield* fail(`The pick did not go through: ${clicked.error}.`);
          picked = found.labels;
        } else {
          // Apps such as VS Code draw their menus in the renderer. Drive their ARIA menus over
          // CDP inside the hidden window; their pixels are already present in the screencast.
          const menubar = this.page.getByRole("menubar").filter({ visible: true });
          if (!want.length || (!renderedContext && !(yield* tryPage(() => menubar.count()))))
            return yield* fail(
              `No context menu is open, and ${app.binary.name} has no app menu or renderer menu bar. Right-click first: s.click(target, { button: "right" }).`,
            );
          for (const [i, label] of want.entries()) {
            const scope =
              i === 0 && !renderedContext
                ? menubar
                : this.page.getByRole("menu").filter({ visible: true });
            const item = scope
              .getByRole("menuitem", { name: rendererMenuName(label) })
              .filter({ visible: true });
            yield* tryPage(() => item.waitFor({ state: "visible" }));
            if (!(yield* tryPage(() => item.isEnabled())))
              return yield* fail(`"${label}" is disabled.`);
            yield* asStep(this.moveToPointFor(item, opts), step);
            yield* this.pressHere();
            yield* this.notePopups();
          }
          picked = want.map(displayLabel);
        }
        this.log({
          type: "menuPick",
          t: this.now(),
          ...(renderedContext ? { id: renderedContext.id } : {}),
          labels: picked,
        });
      }
      if (!this.skipsPacing) yield* pause(200);
      yield* this.step("menu", picked.join(" › "));
    },
  );

  /**
   * Pick an item of an Electron app's native menu by its labels, `["File", "Save"]` or
   * `"File > Save"`. With a context menu open (after `s.click(target, { button: "right" })`), from
   * that menu, the cursor moving to the item as it is drawn. Otherwise from the app's menu bar,
   * which the video shows as a label, or the renderer's ARIA menu bar when there is no native
   * app menu. A label ignores case, `&` and a trailing `…`.
   */
  async menu(labels: string | ReadonlyArray<string>, opts: MoveOptions = {}) {
    return this.runtime.runPromise(this.menuEffect(labels, opts));
  }

  // ----------------------------------------------------------------------
  // Recording control
  // ----------------------------------------------------------------------

  /** The runner's own callback. What it throws fails the call as is. */
  private recordingChange(state: "start" | "pause" | "resume" | "stop"): Effect.Effect<void> {
    return Effect.promise(() => this.onRecordingChange(state));
  }

  readonly startRecordingEffect = Effect.fn("Session.startRecording")({ self: this }, function* () {
    if (this.recordingState === "recording") return;
    if (this.chapterState === "between") {
      return yield* new StepError({
        step: "startRecording",
        message:
          "s.startRecording() outside a chapter: in a scenario with chapters, only a chapter's body is recorded. Move the steps into an s.chapter().",
      });
    }
    yield* this.armConfigRedactions();
    if (this.followed.size && this.fastTimeline) yield* this.flushTracked(this.fastTimeline);
    this.lastActionMutated = false;
    this.recordingState = "recording";
    yield* this.recordingChange("start");
    this.log({ type: "recording", t: this.now(), state: "start" });
    this.log({ type: "mouse", t: this.now(), x: this.cursor.x, y: this.cursor.y });
    this.lastUrl = "";
    if (!this.mode.native) this.noteUrl(this.page.url());
  });

  /** Begin the recorded portion. Everything before this is setup and not included in the video. */
  async startRecording() {
    return this.runtime.runPromise(this.startRecordingEffect());
  }

  readonly pauseRecordingEffect = Effect.fn("Session.pauseRecording")({ self: this }, function* () {
    if (this.recordingState !== "recording") return;
    this.recordingState = "paused";
    this.log({ type: "recording", t: this.now(), state: "pause" });
    yield* this.recordingChange("pause");
  });

  async pauseRecording() {
    return this.runtime.runPromise(this.pauseRecordingEffect());
  }

  readonly resumeRecordingEffect = Effect.fn("Session.resumeRecording")(
    { self: this },
    function* () {
      if (this.recordingState !== "paused") return;
      this.recordingState = "recording";
      yield* this.recordingChange("resume");
      this.log({ type: "recording", t: this.now(), state: "resume" });
      this.log({ type: "mouse", t: this.now(), x: this.cursor.x, y: this.cursor.y });
    },
  );

  async resumeRecording() {
    return this.runtime.runPromise(this.resumeRecordingEffect());
  }

  readonly stopRecordingEffect = Effect.fn("Session.stopRecording")({ self: this }, function* () {
    this.stopNativePolling();
    if (this.recordingState === "stopped" || this.recordingState === "idle") return;
    this.lowerPlate();
    this.recordingState = "stopped";
    this.log({ type: "recording", t: this.now(), state: "stop" });
    yield* this.recordingChange("stop");
  });

  /** Stop any background native tracking timers (called on take teardown). */
  stopNativePolling() {
    if (this.nativePoll) {
      clearInterval(this.nativePoll);
      this.nativePoll = null;
    }
  }

  async stopRecording() {
    return this.runtime.runPromise(this.stopRecordingEffect());
  }

  get isRecording() {
    return this.recordingState === "recording";
  }

  // ----------------------------------------------------------------------
  // Chapters
  // ----------------------------------------------------------------------

  /**
   * A chapter of the video, recorded as a take of its own: a failure re-records only it, and one
   * render stitches the chapters. Its body is on camera from its first line. `setup` runs off
   * camera before it, every time it is recorded; without one, it starts where the chapter before
   * it ended. Names are unique, because a chapter is re-recorded by its name.
   */
  async chapter(name: string, body: () => Promise<void>): Promise<void>;
  async chapter(name: string, opts: ChapterOptions, body: () => Promise<void>): Promise<void>;
  async chapter(
    name: string,
    a: ChapterOptions | (() => Promise<void>),
    b?: () => Promise<void>,
  ): Promise<void> {
    const opts = typeof a === "function" ? {} : (a ?? {});
    const body = typeof a === "function" ? a : b;
    return this.runChapter(this.chapterSpec(name, opts.setup, body));
  }

  /**
   * Record a batch in declaration order. Adjacent chapters with setup can run in separate
   * tabs of the same browser context. Use the session passed to setup and body for that tab.
   * A chapter without setup continues on the tab of the preceding chapter.
   */
  async chapters(specs: readonly ChapterSpec[]) {
    const batch = specs.map(({ name, setup, body }) => this.chapterSpec(name, setup, body));
    if (batch.length) this.checkChapter(batch[0].name);
    if (this.hooks.chapters) return this.hooks.chapters(batch);
    for (const spec of batch) await this.runChapter(spec);
  }

  private chapterSpec(
    name: string,
    setup: ChapterSpec["setup"],
    body?: ChapterSpec["body"],
  ): ChapterSpec {
    if (typeof name !== "string" || !name.trim()) {
      throw new StepError({
        step: "chapter",
        message:
          "s.chapter() needs a name as its first argument: a chapter is re-recorded by it, and its title card shows it.",
      });
    }
    if (typeof body !== "function") {
      throw new StepError({
        step: `chapter ${name}`,
        message: `s.chapter(${JSON.stringify(name)}) needs its steps as a function: s.chapter(${JSON.stringify(name)}, async () => { … }).`,
      });
    }
    if (setup !== undefined && typeof setup !== "function") {
      throw new StepError({
        step: `chapter ${name}`,
        message: `s.chapter(${JSON.stringify(name)}, { setup }) takes setup as a function: { setup: async () => { … } }.`,
      });
    }
    return { name: name.trim(), setup, body };
  }

  private async runChapter(spec: ChapterSpec) {
    this.checkChapter(spec.name);
    if (this.hooks.chapter) return this.hooks.chapter(spec);
    // Not recording, as in a dry run: the chapter in line, marked on the contact sheet.
    this.beginChapter(spec.name);
    try {
      await this.runtime.runPromise(this.step("chapter", spec.name));
      await spec.setup?.(this);
      await this.startRecording();
      await spec.body(this);
    } finally {
      await this.endChapter();
    }
  }

  /**
   * Start a chapter. It is a take of its own, so nothing a step left on, a zoom or a spotlight,
   * carries into it, and its typing jitter is seeded by its place in the scenario, so it types
   * the same recorded alone as in a full run.
   */
  private checkChapter(name: string) {
    const stage = this.mode.stage?.stage;
    if (stage && (stage.surfaces.length > 1 || stage.stageEvents.length))
      throw new StepError({
        step: "chapter",
        message: "Record a multi-surface stage as one continuous take.",
      });
    if (this.chapterState === "inside")
      throw new StepError({
        step: `chapter ${name}`,
        message: `s.chapter(${JSON.stringify(name)}) is inside another chapter. Chapters follow one another; they don't nest.`,
      });
    if (this.recordingState === "recording" || this.recordingState === "paused") {
      throw new StepError({
        step: `chapter ${name}`,
        message: `s.chapter(${JSON.stringify(name)}) began while recording. In a scenario with chapters only a chapter's body is recorded: remove the s.startRecording() before it.`,
      });
    }
  }

  beginChapter(name: string, index = this.chaptersBegun + 1) {
    this.checkChapter(name);
    this.chapterState = "inside";
    this.recordingState = "idle";
    this.manualZoomActive = false;
    this.spotRect = null;
    this.spotTarget = null;
    this.chaptersBegun = index;
    this.rng = mulberry32(1337 + index);
  }

  /** End the chapter, and its recording if it is still on. */
  async endChapter() {
    if (this.recordingState === "recording" || this.recordingState === "paused")
      await this.stopRecording();
    this.chapterState = "between";
  }

  /** Put the cursor at a point at once, off camera: where the chapter before this one left it. */
  async placeCursor(p: Point) {
    if (!this.mode.native) {
      await this.runtime.runPromise(tryPage(() => this.page.mouse.move(p.x, p.y)));
    }
    this.cursor = { x: p.x, y: p.y };
  }

  // ----------------------------------------------------------------------
  // Navigation and waiting
  // ----------------------------------------------------------------------

  /** Log a wait as idle time, whether it passed, failed or was interrupted. */
  private idle<A, E, R>(
    t: number,
    reason: () => string,
    edit: WaitEdit | undefined,
    wait: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> {
    return Effect.ensuring(
      wait,
      Effect.sync(() => {
        this.lastActionMutated = false;
        this.log({ type: "idle", t, end: this.now(), reason: reason(), edit });
        this.hooks.onWaited?.();
      }),
    );
  }

  readonly gotoEffect = Effect.fn("Session.goto")(
    { self: this },
    function* (
      url: string,
      opts: GotoOptions = {},
    ): Effect.fn.Return<void, StepError | BrowserError> {
      if (this.mode.native) {
        return yield* new StepError({
          step: `goto ${url}`,
          message: "s.goto() navigates a web page and does not apply to a native desktop app.",
        });
      }
      yield* this.closeMenu();
      // Before the page loads, so the config's redactions cover its first frame.
      yield* this.armConfigRedactions();
      const t = this.now();
      yield* this.idle(
        t,
        () => `goto ${url}`,
        opts.edit,
        tryPage(() => this.page.goto(url, { waitUntil: opts.waitUntil ?? "load" })).pipe(
          Effect.mapError(
            (e) => new StepError({ step: `goto ${url}`, message: e.message, cause: e }),
          ),
        ),
      );
      yield* this.step("goto", url);
    },
  );

  async goto(url: string, opts: GotoOptions = {}) {
    return this.runtime.runPromise(this.gotoEffect(url, opts));
  }

  readonly waitForEffect = Effect.fn("Session.waitFor")(
    { self: this },
    function* (target: Target, opts: WaitForOptions = {}): Effect.fn.Return<void, StepError> {
      const t = this.now();
      const state = opts.state ?? "visible";
      const timeout = opts.timeout ?? this.config.browser.timeout;
      const native = this.mode.native;
      if (native) {
        if (
          typeof target !== "string" &&
          !isIdTarget(target) &&
          !isRoleTarget(target) &&
          !isTextTarget(target)
        ) {
          return yield* new StepError({
            step: `waitFor ${describe(target)}`,
            message: `waitFor needs an element selector ({ id }, { role, name }, { text } or string), not ${describe(target)}.`,
          });
        }
        const wantGone = state === "hidden" || state === "detached";
        const deadline = (yield* Clock.currentTimeMillis) + timeout;
        const poll: Effect.Effect<void, StepError> = Effect.gen(function* () {
          for (;;) {
            const inv = yield* native.client.inventory(native.window.windowId, 2000).pipe(
              Effect.mapError(
                (e) =>
                  new StepError({
                    step: `waitFor ${describe(target)}`,
                    message: e.message,
                    cause: e,
                  }),
              ),
            );
            const matches = matchNativeNodes(inv.nodes, target);
            const visible = matches.filter((n) => n.rect && n.rect.width > 0 && n.rect.height > 0);
            const present =
              state === "attached" || state === "detached"
                ? matches.length > 0
                : visible.length > 0;
            if (wantGone ? !present : present) return;
            if ((yield* Clock.currentTimeMillis) >= deadline) {
              return yield* new StepError({
                step: `waitFor ${describe(target)}`,
                message: `waitFor ${describe(target)} (${state}) timed out after ${timeout}ms in ${native.label}.`,
              });
            }
            yield* pause(200);
          }
        });
        yield* this.idle(t, () => `waitFor ${describe(target)}`, opts.edit, poll);
        return;
      }
      const wait: Effect.Effect<void, Failure> =
        isRoleTarget(target) || isTextTarget(target)
          ? // A role+name or text target can appear, change name, or disappear, so poll for it
            // rather than resolving once and waiting on a locator that may not exist yet.
            this.pollTarget(target, state, timeout)
          : Effect.flatMap(this.toLocator(target), (loc) =>
              tryPage(() => loc.waitFor({ state, timeout })),
            );
      yield* this.idle(
        t,
        () => `waitFor ${describe(target)}`,
        opts.edit,
        Effect.mapError(
          wait,
          (e) =>
            new StepError({
              step: `waitFor ${describe(target)}`,
              message: `waitFor ${describe(target)} failed: ${e.message}`,
              cause: e,
            }),
        ),
      );
    },
  );

  /** Wait for an element to reach a state. Time spent here is trimmed in post when idleTrim is on. */
  async waitFor(target: Target, opts: WaitForOptions = {}) {
    return this.runtime.runPromise(this.waitForEffect(target, opts));
  }

  /** Poll a role+name or text target until it reaches the state, reporting what is on the page on timeout. */
  private readonly pollTarget = Effect.fnUntraced(
    { self: this },
    function* (
      target: RoleTarget | TextTarget,
      state: string,
      timeout: number,
    ): Effect.fn.Return<void, Failure> {
      const wantGone = state === "hidden" || state === "detached";
      // For "visible" and "hidden" only visible elements count, so a hidden match neither
      // satisfies a visible wait nor holds up a hidden one.
      const visible = state === "visible" || state === "hidden";
      const deadline = (yield* Clock.currentTimeMillis) + timeout;
      const page = this.page;
      const find = isTextTarget(target)
        ? resolveTextTargetEffect(page, target, { visible, diagnose: false })
        : resolveRoleTargetEffect(page, target, { visible, diagnose: false });
      let last: Failure | undefined;
      // One look at the page: whether the wait is over, and why it is not.
      const look = Effect.gen(function* () {
        if ((yield* Clock.currentTimeMillis) >= deadline) return "expired" as const;
        const seen = yield* Effect.result(
          Effect.flatMap(find, ({ locator }) =>
            tryPage(() =>
              locator.waitFor({ state: visible ? "visible" : "attached", timeout: 500 }),
            ),
          ),
        );
        if (seen._tag === "Success") return wantGone ? ("pending" as const) : ("done" as const);
        const e = seen.failure;
        // A closed or crashed page never changes again, so fail now rather than at the timeout.
        const gone = page.isClosed()
          ? "was closed"
          : /^[\w.]+: (Target|Page) crashed/.test(e.message)
            ? "crashed"
            : null;
        if (gone)
          return yield* new BrowserError({
            message: `the page ${gone} during the wait (${e.message.split("\n")[0].trim()})`,
            cause: e,
          });
        // Several matches still means it is on the page, which is all a wait asks.
        if (e._tag === "TargetAmbiguous")
          return wantGone ? ("pending" as const) : ("done" as const);
        last = e;
        return wantGone ? ("done" as const) : ("pending" as const);
      });
      const outcome = yield* Effect.repeat(look, {
        schedule: Schedule.spaced(200),
        until: (o) => o !== "pending",
      });
      if (outcome === "done") return;
      if (last?._tag === "TargetNotFound") return yield* targetMiss(page, target, last.message);
      if (last) return yield* last;
      return yield* new StepError({
        step: `waitFor ${describe(target)}`,
        message: `${describe(target)} did not ${wantGone ? "disappear" : "appear"} within ${timeout}ms.`,
      });
    },
  );

  readonly waitForURLEffect = Effect.fn("Session.waitForURL")(
    { self: this },
    function* (
      url: string | RegExp,
      opts: { timeout?: number; edit?: WaitEdit } = {},
    ): Effect.fn.Return<void, StepError> {
      if (this.mode.native) {
        return yield* new StepError({
          step: `waitForURL ${url}`,
          message: "s.waitForURL() applies to web pages, not native desktop apps.",
        });
      }
      const t = this.now();
      yield* this.idle(
        t,
        () => `waitForURL ${url}`,
        opts.edit,
        tryPage(() => this.page.waitForURL(url, { timeout: opts.timeout })).pipe(
          Effect.mapError(
            (e) => new StepError({ step: `waitForURL ${url}`, message: e.message, cause: e }),
          ),
        ),
      );
    },
  );

  /** Wait for a URL (string, glob or regex). */
  async waitForURL(url: string | RegExp, opts: { timeout?: number; edit?: WaitEdit } = {}) {
    return this.runtime.runPromise(this.waitForURLEffect(url, opts));
  }

  readonly waitForNetworkIdleEffect = Effect.fn("Session.waitForNetworkIdle")(
    { self: this },
    function* (
      opts: { timeout?: number; edit?: WaitEdit } = {},
    ): Effect.fn.Return<void, StepError> {
      if (this.mode.native) {
        return yield* new StepError({
          step: "networkidle",
          message: "s.waitForNetworkIdle() applies to web pages, not native desktop apps.",
        });
      }
      const t = this.now();
      yield* this.idle(
        t,
        () => "networkidle",
        opts.edit,
        tryPage(() => this.page.waitForLoadState("networkidle", { timeout: opts.timeout })).pipe(
          Effect.mapError(
            (e) => new StepError({ step: "networkidle", message: e.message, cause: e }),
          ),
        ),
      );
    },
  );

  /** Wait for the network to go quiet. */
  async waitForNetworkIdle(opts: { timeout?: number; edit?: WaitEdit } = {}) {
    return this.runtime.runPromise(this.waitForNetworkIdleEffect(opts));
  }

  readonly readyForInteractionEffect = Effect.fn("Session.readyForInteraction")(
    { self: this },
    function* (opts: ReadyOptions = {}): Effect.fn.Return<void, StepError> {
      const t = this.now();
      const timeout = opts.timeout ?? this.config.browser.timeout;
      const native = this.mode.native;
      if (native) {
        const inv = yield* native.client
          .inventory(native.window.windowId, 500)
          .pipe(
            Effect.mapError((e) => new StepError({ step: "ready", message: e.message, cause: e })),
          );
        if (opts.settle) yield* this.waitVideo(opts.settle, { quietMs: 0 });
        yield* this.step("ready", `${inv.nodes.length}`);
        return;
      }
      const deadline = (yield* Clock.currentTimeMillis) + timeout;
      const page = this.page;
      let prev = -1;
      const settle = Effect.gen({ self: this }, function* () {
        yield* tryPage(() =>
          page.waitForLoadState("domcontentloaded", { timeout: Math.max(1, timeout) }),
        ).pipe(Effect.catchTag("BrowserError", () => Effect.void));

        let stable = 0;
        let lastError: BrowserError | undefined;
        while (stable < 2) {
          const remaining = deadline - (yield* Clock.currentTimeMillis);
          if (remaining <= 0) {
            const why =
              prev < 0
                ? `the page could not be inspected${lastError ? `: ${lastError.message}` : ""}`
                : prev === 0
                  ? "no interactive element became visible"
                  : `the interactive element count never settled (last count ${prev})`;
            return yield* new StepError({
              step: "ready",
              message: `Page not ready after ${timeout}ms: ${why}`,
            });
          }
          yield* pause(Math.min(100, remaining));
          const counted = yield* Effect.result(tryPage(() => page.evaluate(countInteractive)));
          if (counted._tag === "Failure") {
            // A navigation mid-check destroys the execution context. Start counting again.
            lastError = counted.failure;
            stable = 0;
            continue;
          }
          const count = counted.success;
          if (count === prev && count > 0) stable++;
          else {
            stable = count > 0 ? 1 : 0;
            prev = count;
          }
        }
        if (opts.settle) yield* this.waitVideo(opts.settle, { quietMs: 0 });
      });
      yield* this.idle(t, () => `ready (${prev} interactive elements)`, opts.edit, settle);
      yield* this.step("ready", `${prev}`);
    },
  );

  /**
   * Wait until the DOM has loaded and the interactive element
   * count is stable. Single-page apps render after `load`, so `goto` alone can hand back a
   * skeleton. Call this after navigation instead of guessing a fixed wait.
   */
  async readyForInteraction(opts: ReadyOptions = {}) {
    return this.runtime.runPromise(this.readyForInteractionEffect(opts));
  }

  /** Alias of readyForInteraction, for terse scenarios. */
  ready(opts: ReadyOptions = {}) {
    return this.readyForInteraction(opts);
  }

  /**
   * Apply an edit mode to the wait(s) a callback performs. Use it when a slow step should
   * be shown rather than trimmed:
   *
   * ```ts
   * await s.hold("keep", () => s.waitFor({ text: "Deployed" }, { timeout: 300000 }));   // real time
   * await s.hold(8,      () => s.waitFor({ text: "Deployed" }, { timeout: 300000 }));   // 8x time-lapse
   * ```
   */
  async hold<T>(edit: WaitEdit, fn: () => Promise<T> | T): Promise<T> {
    return this.withWaitEdit(edit, fn);
  }

  /** Alias of `hold("keep", fn)`: show this wait in full, real time. */
  async keep<T>(fn: () => Promise<T> | T): Promise<T> {
    return this.withWaitEdit("keep", fn);
  }

  /** Show this wait as a time-lapse, `factor` times faster. */
  async lapse<T>(factor: number, fn: () => Promise<T> | T): Promise<T> {
    return this.withWaitEdit(factor, fn);
  }

  /** Opt in to shortening this wait to `idleTrim.keep`. Waits are kept by default. */
  async trim<T>(fn: () => Promise<T> | T): Promise<T> {
    return this.withWaitEdit("trim", fn);
  }

  /** The callback is the scenario's own code, so what it throws comes back out as is. */
  private withWaitEdit<T>(edit: WaitEdit, fn: () => Promise<T> | T): Promise<T> {
    return this.runtime.runPromise(
      this.holdEffect(
        edit,
        Effect.promise(async () => fn()),
      ),
    );
  }

  /** {@link hold} for an Effect: the waits it performs take this edit mode. */
  holdEffect<A, E, R>(edit: WaitEdit, wait: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.suspend(() => {
      const before = this.events.length;
      const t = this.now();
      const pending: WaitEdit[] = [];
      this.waitEditStack.push(pending);
      return Effect.ensuring(
        wait,
        Effect.sync(() => {
          this.waitEditStack.pop();
          // Any idle events recorded during the callback inherit this edit mode. Waits log
          // theirs even when they throw, so a wait that times out is edited like one that passes.
          let waited = false;
          for (let i = before; i < this.events.length; i++) {
            const ev = this.events[i];
            if (ev.type === "idle") {
              ev.edit = edit;
              waited = true;
            }
          }
          // A callback that logged no wait of its own (s.wait, a custom poll) is one long wait.
          if (!waited) this.log({ type: "idle", t, end: this.now(), reason: "hold", edit });
          void pending;
        }),
      );
    });
  }

  readonly waitEffect = Effect.fn("Session.wait")({ self: this }, function* (ms: number) {
    // Click handlers often schedule their first request on a short debounce timer, so wait up to
    // 400 ms after a mutating action (staying real-time if a loading indicator turns on), while
    // non-mutating reading beats wait only for finite transitions and skip ambient CSS pulses.
    const mutated = this.lastActionMutated;
    this.lastActionMutated = false;
    if (this.skipsPacing) return;
    // Another actor may have just changed the page, before its first CDP frame arrived.
    // Probe the whole stage for a quiet window before advancing its shared offset.
    const staged = (this.mode.stage?.stage.surfaces.length ?? 0) > 1;
    yield* this.waitVideo(
      ms,
      mutated || staged ? { quietMs: mutated ? 360 : 120, maxRealMs: 400 } : { quietMs: 0 },
    );
    this.hooks.onWaited?.();
  });

  /** Intentional pause that stays in the video. */
  async wait(ms: number) {
    return this.runtime.runPromise(this.waitEffect(ms));
  }

  /** {@link run} for an Effect: its time is idle setup time. */
  runEffect<A, E, R>(effect: Effect.Effect<A, E, R>, label = "run"): Effect.Effect<A, E, R> {
    return Effect.suspend(() => this.idle(this.now(), () => label, undefined, effect));
  }

  /** Run an arbitrary function against the page; treated as idle setup time. What it throws comes back out as is. */
  async run<T>(fn: (page: Page) => Promise<T>, label = "run"): Promise<T> {
    return this.runtime.runPromise(
      this.runEffect(
        Effect.promise(() => fn(this.page)),
        label,
      ),
    );
  }

  // ----------------------------------------------------------------------
  // Pointer
  // ----------------------------------------------------------------------

  /**
   * Load the inventory written by `screenplay explore`. Handles like `@e12` resolve against
   * it. Missing file is not an error: selectors keep working without it.
   */
  private loadIndex(): AvrIndex | null {
    if (this.indexLoaded) return this.index;
    this.indexLoaded = true;
    const path = this.config.indexPath ?? this.config.explore?.index ?? DEFAULT_INDEX_PATH;
    this.index = this.runtime.runSync(
      readIndex(path).pipe(
        // A broken index only stops handles resolving; selectors and role+name targets still
        // work. The author hears why once, and the steps go on.
        Effect.catchTag("InventoryError", (e) => Effect.sync(() => (this.note(e.message), null))),
      ),
    );
    return this.index;
  }

  /** A CSS selector or Playwright locator, resolved synchronously. Selectors pass through. */
  locator(target: string | Locator): Locator {
    return typeof target === "string" ? this.page.locator(target).first() : target;
  }

  /**
   * Resolve any addressable target to a locator. Handles and role+name pairs are
   * resolved against the live page so a stale or ambiguous address fails with advice
   * rather than acting on the wrong element.
   */
  private readonly toLocator = Effect.fnUntraced(
    { self: this },
    function* (target: Target): Effect.fn.Return<Locator, Failure> {
      if (isLocator(target)) return target;
      if (isIdTarget(target)) {
        return this.page
          .locator(`[data-testid=${JSON.stringify(target.id)}], [id=${JSON.stringify(target.id)}]`)
          .first();
      }

      if (typeof target === "string") {
        if (!isHandle(target)) return this.page.locator(target).first();
        const page = this.page;
        const notInInventory = () =>
          new TargetNotFound({
            message: `${target} is not in the inventory for ${page.url()}. Run \`screenplay explore\` to refresh it, or address the element by role+name instead.`,
          });
        const entry = this.findByHandle(target);
        if (!entry) {
          const collisions = this.handleCollisions(target);
          if (collisions.length <= 1) return yield* notInInventory();
          return yield* new TargetNotFound({
            message: `${target} is defined on ${collisions.length} pages (${collisions.join(", ")}) and not on ${page.url()}. Handles are per page: run \`screenplay explore\` for this page, or address the element by role+name.`,
          });
        }
        const firstMatch = Effect.gen(function* () {
          for (const cand of candidateLocators(page, entry)) {
            // A candidate the page cannot count (a selector built from an unusual id) is not a match.
            const count = yield* tryPage(() => cand.locator.count()).pipe(
              Effect.catchTag("BrowserError", () => Effect.succeed(0)),
            );
            if (count >= 1) return cand.locator.first();
          }
          return yield* notInInventory();
        });
        const fallback = targetOf(entry);
        // An element with no name (a live region not filled in yet) is addressed by its own handle,
        // so there is no role+name to fall back to, and resolving the handle again would never end.
        // Its candidates are looked for until the browser timeout, as a role+name target is.
        if (isHandle(fallback)) return yield* untilPresent(firstMatch, this.config.browser.timeout);
        // Nothing matched: fall back to the recorded role+name so the caller gets a real error.
        return yield* firstMatch.pipe(
          Effect.catchTag("TargetNotFound", () => this.toLocator(fallback)),
        );
      }

      if (isRoleTarget(target) || isTextTarget(target)) {
        const lookup = isRoleTarget(target)
          ? resolveRoleTargetEffect(this.page, target, { diagnose: false })
          : resolveTextTargetEffect(this.page, target, { diagnose: false });
        const { locator } = yield* untilPresent(lookup, this.config.browser.timeout).pipe(
          Effect.catchTag("TargetNotFound", (e) => targetMiss(this.page, target, e.message)),
        );
        return locator;
      }

      const nameless = "role" in target ? notAPlace(target) : undefined;
      return yield* new TargetNotFound({
        message:
          nameless ??
          `Cannot use ${describe(target)} for this action: pass a selector, a @eNN handle, or a { role, name } target.`,
      });
    },
  );

  /** Pages in the index that also define this handle, so the error can explain a collision. */
  private handleCollisions(handle: string): string[] {
    const index = this.loadIndex();
    return index ? pagesWithHandle(index, handle) : [];
  }

  /** Handles resolve against the page that defined them, never a same-numbered element elsewhere. */
  private findByHandle(handle: string) {
    const index = this.loadIndex();
    if (!index) return undefined;
    return findEntry(index, handle, this.page.url());
  }

  private readonly rectOf = Effect.fnUntraced(
    { self: this },
    function* (
      target: Target,
      opts: { scrollIntoView?: boolean } = {},
    ): Effect.fn.Return<Rect, Failure> {
      const mobile = this.mode.mobile;
      if (mobile) {
        if (
          typeof target === "string" ||
          isIdTarget(target) ||
          isRoleTarget(target) ||
          isTextTarget(target)
        ) {
          const inv = yield* mobile.inventory;
          const needle = (
            isIdTarget(target)
              ? target.id
              : isTextTarget(target)
                ? String(target.text)
                : isRoleTarget(target)
                  ? String(target.name ?? target.role)
                  : target
          ).toLowerCase();
          const match = inv.nodes.find((n) => {
            if (isIdTarget(target))
              return n.resourceId?.toLowerCase() === needle || n.id.toLowerCase() === needle;
            if (isRoleTarget(target)) {
              const roleOk = n.role.toLowerCase() === target.role.toLowerCase();
              return target.name
                ? roleOk && n.name.toLowerCase().includes(String(target.name).toLowerCase())
                : roleOk;
            }
            return n.name.toLowerCase().includes(needle) || n.value?.toLowerCase().includes(needle);
          });
          if (!match) {
            return yield* new TargetNotFound({
              message: `No mobile element matching ${describe(target)} on ${mobile.label}.`,
            });
          }
          return match.bounds;
        }
        if (isLocator(target)) {
          return yield* new TargetNotFound({
            message:
              "Playwright locators cannot be used with a mobile simulator: pass { id }, { role, name }, { text } or coordinates.",
          });
        }
        const misnamed = notAPlace(target);
        if (misnamed) return yield* new TargetNotFound({ message: misnamed });
        if ("width" in target && "height" in target) return target as Rect;
        const vp = this.config.viewport;
        const p = { x: resolveCoord(target.x, vp.width), y: resolveCoord(target.y, vp.height) };
        return { x: p.x, y: p.y, width: 0, height: 0 };
      }
      const native = this.mode.native;
      if (native) {
        if (
          typeof target === "string" ||
          isIdTarget(target) ||
          isRoleTarget(target) ||
          isTextTarget(target)
        ) {
          const resolved = yield* untilPresent(
            resolveNativeElement(native, target, `resolveRect ${describe(target)}`, {
              allowScrollIntoView: opts.scrollIntoView !== false,
            }),
            this.config.browser.timeout,
          );
          return resolved.rect;
        }
        if (isLocator(target)) {
          return yield* new TargetNotFound({
            message:
              "Playwright locators cannot be used with a native desktop app: pass { id }, { role, name }, { text } or a string.",
          });
        }
        const misnamed = notAPlace(target);
        if (misnamed) return yield* new TargetNotFound({ message: misnamed });
        if ("width" in target && "height" in target) return target as Rect;
        const vp = this.config.viewport;
        const p = { x: resolveCoord(target.x, vp.width), y: resolveCoord(target.y, vp.height) };
        return { x: p.x, y: p.y, width: 0, height: 0 };
      }
      if (isIdTarget(target)) {
        const loc = this.page
          .locator(`[data-testid=${JSON.stringify(target.id)}], [id=${JSON.stringify(target.id)}]`)
          .first();
        return yield* this.rectOf(loc, opts);
      }
      if (
        typeof target === "string" ||
        isLocator(target) ||
        isRoleTarget(target) ||
        isTextTarget(target)
      ) {
        const loc = isLocator(target) ? target : yield* this.toLocator(target);
        yield* waitOnTarget(() => loc.waitFor({ state: "visible" }));
        // A checkbox or radio its label draws is aimed at through the label, where the viewer sees it,
        // as the view shows it. A page that navigated since the wait has no label to report, and the
        // element's own box is read next, which says so.
        const drawn = yield* tryPage(() => loc.evaluate(labelBoxOffset)).pipe(
          Effect.catchTag("BrowserError", () => Effect.succeed(null)),
        );
        const shown = (b: Rect | null): Rect | null =>
          b && drawn
            ? { x: b.x + drawn.dx, y: b.y + drawn.dy, width: drawn.width, height: drawn.height }
            : b;
        let box = shown(yield* tryPage(() => loc.boundingBox()));
        if (!box)
          return yield* new TargetNotFound({ message: `Target not visible: ${describe(target)}` });
        const vp = this.config.viewport;
        const outside =
          box.y < 0 || box.y + box.height > vp.height || box.x < 0 || box.x + box.width > vp.width;
        if (outside && opts.scrollIntoView !== false) {
          yield* this.scrollToEffect(loc);
          box = shown(yield* tryPage(() => loc.boundingBox())) ?? box;
        }
        return box;
      }
      const misnamed = notAPlace(target);
      if (misnamed) return yield* new TargetNotFound({ message: misnamed });
      if ("width" in target && "height" in target) return target as Rect;
      const vp = this.config.viewport;
      const p = { x: resolveCoord(target.x, vp.width), y: resolveCoord(target.y, vp.height) };
      return { x: p.x, y: p.y, width: 0, height: 0 };
    },
  );

  readonly resolveRectEffect = (
    target: Target,
    opts: { scrollIntoView?: boolean } = {},
  ): Effect.Effect<Rect, StepError | BrowserError> =>
    asStep(this.rectOf(target, opts), `resolveRect ${describe(target)}`);

  /** Resolve a target to a CSS px rectangle, scrolling it into view smoothly when needed. */
  async resolveRect(target: Target, opts: { scrollIntoView?: boolean } = {}): Promise<Rect> {
    return this.runtime.runPromise(this.resolveRectEffect(target, opts));
  }

  private readonly resolvePoint = Effect.fnUntraced(
    { self: this },
    function* (target: Target, offset?: Point) {
      const r = yield* this.rectOf(target);
      let ox = offset?.x ?? 0,
        oy = offset?.y ?? 0;
      if (Math.abs(ox) <= 0.5 && Math.abs(oy) <= 0.5 && (ox !== 0 || oy !== 0)) {
        ox *= r.width;
        oy *= r.height;
      }
      return { x: r.x + r.width / 2 + ox, y: r.y + r.height / 2 + oy };
    },
  );

  readonly moveEffect = Effect.fn("Session.move")(
    { self: this },
    function* (target: Target, opts: MoveOptions = {}): Effect.fn.Return<void, Failure> {
      if (this.mode.native) {
        return yield* new StepError({
          step: `move ${describe(target)}`,
          message:
            "Hover/pointer-only moves have no safe background route in native desktop apps because they require moving the real OS pointer: record this step in isolated mode instead.",
        });
      }
      const to = yield* this.resolvePoint(target, opts.offset);
      yield* this.moveToPoint(to, opts);
      yield* this.step("move", describe(target));
    },
    (effect, ...[target]) => asStep(effect, `move ${describe(target)}`),
  );

  /** Move the cursor to a target with a human-looking eased path. */
  async move(target: Target, opts: MoveOptions = {}) {
    return this.runtime.runPromise(this.moveEffect(target, opts));
  }

  /** Alias of move; hover states show in the recording because the real pointer moves. */
  hover(target: Target, opts: MoveOptions = {}) {
    return this.move(target, opts);
  }

  private readonly moveToPoint = Effect.fnUntraced(
    { self: this },
    function* (to: Point, opts: MoveOptions = {}) {
      const from = { ...this.cursor };
      const dist = Math.hypot(to.x - from.x, to.y - from.y);
      if (dist < 0.5) return;
      const m = this.config.motion;
      const moveReal = !this.mode.native;
      if (this.skipsPacing) {
        if (moveReal) yield* tryPage(() => this.page.mouse.move(to.x, to.y));
        this.cursor = to;
        this.log({ type: "mouse", t: this.now(), x: to.x, y: to.y });
        return;
      }
      const duration =
        opts.duration ??
        clamp(dist / resolveCursorSpeed(m.cursorSpeed), m.minMoveDuration, m.maxMoveDuration);
      const ease = resolveEasing(opts.easing ?? m.easing);
      const path = curvedPath(from, to);
      const start = this.now();
      const interval = 1000 / 120;
      const timeline = this.fastTimeline;
      if (timeline && !this.pressed && !opts.live && Number.isFinite(duration)) {
        for (let sample = 0; sample * interval < duration; sample++) {
          const elapsed = sample * interval;
          const p = path(ease(elapsed / duration));
          this.log({ type: "mouse", t: start + elapsed, x: p.x, y: p.y });
        }
        if (moveReal) {
          // Let the hover frame land near the end of the glide. On a new document
          // still awaiting its first paint, keep that opening frame at the start.
          if (this.navigationAt <= timeline.lastFrameWallMs())
            yield* this.stretch(timeline, start, duration - 40);
          yield* tryPage(() => this.page.mouse.move(to.x, to.y));
          const remaining = duration - (this.now() - start);
          if (remaining > 0) yield* pause(Math.min(remaining, 40));
        }
        yield* this.stretch(timeline, start, duration);
        this.cursor = to;
        this.log({ type: "mouse", t: this.now(), x: to.x, y: to.y });
        return;
      }
      let elapsed = 0;
      while (elapsed < duration) {
        const p = path(ease(elapsed / duration));
        if (moveReal) yield* tryPage(() => this.page.mouse.move(p.x, p.y));
        this.cursor = p;
        this.log({ type: "mouse", t: this.now(), x: p.x, y: p.y });
        yield* pause(interval);
        elapsed = this.now() - start;
      }
      if (moveReal) yield* tryPage(() => this.page.mouse.move(to.x, to.y));
      this.cursor = to;
      this.log({ type: "mouse", t: this.now(), x: to.x, y: to.y });
    },
  );

  readonly clickEffect = Effect.fn("Session.click")(
    { self: this },
    function* (target: Target, opts: ClickOptions = {}): Effect.fn.Return<void, Failure> {
      const native = this.mode.native;
      if (native) {
        const step = `click ${describe(target)}`;
        const button = opts.button ?? "left";
        if (button === "right") {
          return yield* new StepError({
            step,
            message:
              'Right-click context menus have no safe background route in native desktop apps because they open on your desktop or steal focus: use s.menu(["Menu", "Item"]) for menu-bar commands, or record in isolated mode.',
          });
        }
        if (button === "middle") {
          return yield* new StepError({
            step,
            message:
              "Middle-click has no safe background route in native desktop apps: record this step in isolated mode.",
          });
        }
        if (
          typeof target !== "string" &&
          !isIdTarget(target) &&
          !isRoleTarget(target) &&
          !isTextTarget(target)
        ) {
          return yield* new StepError({
            step,
            message:
              "Clicking by raw coordinates has no safe background route in native desktop apps: pass an element target ({ id }, { role, name }, { text } or a string), or record in isolated mode.",
          });
        }
        const resolved = yield* untilPresent(
          resolveNativeElement(native, target, step, { allowScrollIntoView: true }),
          this.config.browser.timeout,
        );
        const point = {
          x: resolved.rect.x + resolved.rect.width / 2,
          y: resolved.rect.y + resolved.rect.height / 2,
        };
        yield* this.moveToPoint(point, opts);
        const count = opts.clickCount ?? 1;
        for (let i = 0; i < count; i++) {
          this.pressed = true;
          this.log({
            type: "mousedown",
            t: this.now(),
            x: this.cursor.x,
            y: this.cursor.y,
            button: "left",
          });
          yield* runNativeVerb(native, "press", step, resolved.target);
          yield* this.clickHold(opts.hold);
          this.pressed = false;
          this.log({
            type: "mouseup",
            t: this.now(),
            x: this.cursor.x,
            y: this.cursor.y,
            button: "left",
          });
          if (count > 1 && i < count - 1 && !this.skipsPacing) yield* pause(80);
        }
        yield* this.waitVideo(opts.settle ?? 150);
        yield* this.step("click", describe(target));
        return;
      }
      yield* this.closeMenu();
      yield* this.moveToPointFor(target, opts);
      const button = opts.button ?? "left";
      const count = opts.clickCount ?? 1;
      // Each press says which click it is: the page sees a double-click only when the second one says 2.
      for (let i = 0; i < count; i++) {
        yield* tryPage(() => this.page.mouse.down({ button, clickCount: i + 1 }));
        this.pressed = true;
        this.log({ type: "mousedown", t: this.now(), x: this.cursor.x, y: this.cursor.y, button });
        yield* this.clickHold(opts.hold);
        yield* tryPage(() => this.page.mouse.up({ button, clickCount: i + 1 }));
        this.pressed = false;
        this.log({ type: "mouseup", t: this.now(), x: this.cursor.x, y: this.cursor.y, button });
        if (count > 1 && i < count - 1 && !this.skipsPacing) yield* pause(80);
      }
      // An app's native menu opens in the main process, a moment after the page asks for it.
      if (button === "right") yield* this.awaitPopup();
      yield* this.waitVideo(opts.settle ?? 150);
      yield* this.step(button === "right" ? "right-click" : "click", describe(target));
    },
    (effect, ...[target]) => asStep(effect, `click ${describe(target)}`),
  );

  async click(target: Target, opts: ClickOptions = {}) {
    return this.runtime.runPromise(this.clickEffect(target, opts));
  }

  dblclick(target: Target, opts: ClickOptions = {}) {
    return this.click(target, { ...opts, clickCount: 2 });
  }

  private readonly moveToPointFor = Effect.fnUntraced(
    { self: this },
    function* (target: Target, opts: MoveOptions) {
      const to = yield* this.resolvePoint(target, opts.offset);
      yield* this.moveToPoint(to, opts);
    },
  );

  readonly dragEffect = Effect.fn("Session.drag")(
    { self: this },
    function* (from: Target, to: Target, opts: MoveOptions = {}): Effect.fn.Return<void, Failure> {
      if (this.mode.native) {
        return yield* new StepError({
          step: `drag ${describe(from)} -> ${describe(to)}`,
          message:
            "Pointer drag has no safe background route in native desktop apps: use s.setRange()/s.increment()/s.decrement() for sliders, or record real drags in isolated mode.",
        });
      }
      yield* this.closeMenu();
      yield* this.moveToPointFor(from, opts);
      yield* tryPage(() => this.page.mouse.down());
      this.pressed = true;
      this.log({
        type: "mousedown",
        t: this.now(),
        x: this.cursor.x,
        y: this.cursor.y,
        button: "left",
      });
      if (!this.skipsPacing) yield* pause(120);
      yield* this.moveToPointFor(to, opts);
      yield* tryPage(() => this.page.mouse.up());
      this.pressed = false;
      this.log({
        type: "mouseup",
        t: this.now(),
        x: this.cursor.x,
        y: this.cursor.y,
        button: "left",
      });
      yield* this.step("drag", `${describe(from)} -> ${describe(to)}`);
    },
    (effect, ...[from, to]) => asStep(effect, `drag ${describe(from)} -> ${describe(to)}`),
  );

  /** Press and hold the mouse, drag to a target, release. */
  async drag(from: Target, to: Target, opts: MoveOptions = {}) {
    return this.runtime.runPromise(this.dragEffect(from, to, opts));
  }

  // ----------------------------------------------------------------------
  // Multi-touch gestures (CDP `Input.dispatchTouchEvent` & mobile drivers)
  // ----------------------------------------------------------------------

  private readonly getTouchCdp = Effect.fnUntraced({ self: this }, function* () {
    if (this.touchCdp) return this.touchCdp;
    const cdp = yield* tryPage(() => this.page.context().newCDPSession(this.page));
    this.touchCdp = cdp;
    return cdp;
  });

  private readonly dispatchTouch = Effect.fnUntraced(
    { self: this },
    function* (
      type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel",
      points: readonly TouchContact[],
    ) {
      const phase: "start" | "move" | "end" | "cancel" =
        type === "touchStart"
          ? "start"
          : type === "touchMove"
            ? "move"
            : type === "touchEnd"
              ? "end"
              : "cancel";
      this.log({
        type: "touch",
        t: this.now(),
        phase,
        points: points.map((p) => ({ ...p })),
      });
      if (!this.page || this.mode.mobile) return;
      const cdp = yield* this.getTouchCdp();
      // CDP lifts all active fingers when `touchPoints` is empty on touchEnd/touchCancel.
      const touchPoints =
        type === "touchEnd" || type === "touchCancel"
          ? []
          : points.map((p) => ({
              x: Math.round(p.x * 100) / 100,
              y: Math.round(p.y * 100) / 100,
              radiusX: p.radius ?? 8,
              radiusY: p.radius ?? 8,
              force: p.force ?? 1,
              id: p.id,
            }));
      yield* tryPage(() => cdp.send("Input.dispatchTouchEvent", { type, touchPoints }));
    },
  );

  private allocTouchId(): number {
    return this.nextTouchId++;
  }

  readonly tapEffect = Effect.fn("Session.tap")(
    { self: this },
    function* (target: Target, opts: TapOptions = {}): Effect.fn.Return<void, Failure> {
      const pt = yield* this.resolvePoint(target, opts.offset);
      const count = Math.max(1, Math.round(opts.count ?? 1));
      const hold = Math.max(10, opts.duration ?? 80);
      this.cursor = { ...pt };
      if (this.mode.mobile) {
        for (let i = 0; i < count; i++) {
          const id = this.allocTouchId();
          this.log({ type: "touch", t: this.now(), phase: "start", points: [{ id, ...pt }] });
          yield* this.mode.mobile.tap(pt.x, pt.y, hold);
          if (!this.skipsPacing) yield* pause(hold);
          this.log({ type: "touch", t: this.now(), phase: "end", points: [{ id, ...pt }] });
          if (i + 1 < count && !this.skipsPacing) yield* pause(90);
        }
      } else {
        for (let i = 0; i < count; i++) {
          const id = this.allocTouchId();
          yield* this.dispatchTouch("touchStart", [{ id, x: pt.x, y: pt.y }]);
          if (!this.skipsPacing) yield* pause(hold);
          yield* this.dispatchTouch("touchEnd", [{ id, x: pt.x, y: pt.y }]);
          if (i + 1 < count && !this.skipsPacing) yield* pause(90);
        }
      }
      if (!this.skipsPacing) yield* this.waitVideo(opts.settle ?? 150, { quietMs: 120 });
      yield* this.step("tap", describe(target));
    },
    (effect, ...[target]) => asStep(effect, `tap ${describe(target)}`),
  );

  /** Tap a target with a touch contact (CDP `Input.dispatchTouchEvent` or native mobile driver). */
  async tap(target: Target, opts: TapOptions = {}) {
    return this.runtime.runPromise(this.tapEffect(target, opts));
  }

  readonly longPressEffect = Effect.fn("Session.longPress")(
    { self: this },
    function* (target: Target, opts: LongPressOptions = {}): Effect.fn.Return<void, Failure> {
      const pt = yield* this.resolvePoint(target, opts.offset);
      const hold = Math.max(200, opts.duration ?? 600);
      this.cursor = { ...pt };
      const id = this.allocTouchId();
      if (this.mode.mobile) {
        this.log({ type: "touch", t: this.now(), phase: "start", points: [{ id, ...pt }] });
        yield* this.mode.mobile.longPress(pt.x, pt.y, hold);
        if (!this.skipsPacing) yield* pause(hold);
        this.log({ type: "touch", t: this.now(), phase: "end", points: [{ id, ...pt }] });
      } else {
        yield* this.dispatchTouch("touchStart", [{ id, x: pt.x, y: pt.y }]);
        yield* pause(hold);
        yield* this.dispatchTouch("touchEnd", [{ id, x: pt.x, y: pt.y }]);
      }
      if (!this.skipsPacing) yield* this.waitVideo(opts.settle ?? 150, { quietMs: 120 });
      yield* this.step("longPress", describe(target));
    },
    (effect, ...[target]) => asStep(effect, `longPress ${describe(target)}`),
  );

  /** Press and hold a touch contact on a target. */
  async longPress(target: Target, opts: LongPressOptions = {}) {
    return this.runtime.runPromise(this.longPressEffect(target, opts));
  }

  readonly swipeEffect = Effect.fn("Session.swipe")(
    { self: this },
    function* (from: Target, to: Target, opts: SwipeOptions = {}): Effect.fn.Return<void, Failure> {
      const a = yield* this.resolvePoint(from, opts.offset);
      const b = yield* this.resolvePoint(to, opts.offset);
      const duration = Math.max(40, opts.duration ?? 350);
      const steps = Math.max(2, opts.steps ?? 12);
      const ease = resolveEasing(opts.easing ?? "easeOut");
      const id = this.allocTouchId();
      const stepDelay = this.skipsPacing ? 0 : Math.max(8, Math.round(duration / steps));

      if (this.mode.mobile) {
        this.log({ type: "touch", t: this.now(), phase: "start", points: [{ id, ...a }] });
        yield* this.mode.mobile.swipe(a.x, a.y, b.x, b.y, duration);
        for (let i = 1; i <= steps; i++) {
          const p = ease(i / steps);
          const x = a.x + (b.x - a.x) * p;
          const y = a.y + (b.y - a.y) * p;
          if (stepDelay) yield* pause(stepDelay);
          this.log({ type: "touch", t: this.now(), phase: "move", points: [{ id, x, y }] });
        }
        this.log({ type: "touch", t: this.now(), phase: "end", points: [{ id, ...b }] });
      } else {
        yield* this.dispatchTouch("touchStart", [{ id, x: a.x, y: a.y }]);
        for (let i = 1; i <= steps; i++) {
          const p = ease(i / steps);
          const x = a.x + (b.x - a.x) * p;
          const y = a.y + (b.y - a.y) * p;
          if (stepDelay) yield* pause(stepDelay);
          yield* this.dispatchTouch("touchMove", [{ id, x, y }]);
        }
        yield* this.dispatchTouch("touchEnd", [{ id, x: b.x, y: b.y }]);
      }
      this.cursor = { ...b };
      if (!this.skipsPacing) yield* this.waitVideo(opts.settle ?? 180, { quietMs: 120 });
      yield* this.step("swipe", `${describe(from)} -> ${describe(to)}`);
    },
    (effect, ...[from, to]) => asStep(effect, `swipe ${describe(from)} -> ${describe(to)}`),
  );

  /** Swipe a single touch contact from `from` to `to`. */
  async swipe(from: Target, to: Target, opts: SwipeOptions = {}) {
    return this.runtime.runPromise(this.swipeEffect(from, to, opts));
  }

  readonly flingEffect = Effect.fn("Session.fling")(
    { self: this },
    function* (
      direction: FlingDirection,
      opts: FlingOptions = {},
    ): Effect.fn.Return<void, Failure> {
      const vp = this.config.viewport;
      const start = opts.from
        ? yield* this.resolvePoint(opts.from)
        : { x: vp.width / 2, y: vp.height / 2 };
      const vertical = direction === "up" || direction === "down";
      const dist = opts.distance ?? (vertical ? vp.height * 0.55 : vp.width * 0.55);
      const end: Point =
        direction === "up"
          ? { x: start.x, y: Math.max(12, start.y - dist / 2) }
          : direction === "down"
            ? { x: start.x, y: Math.min(vp.height - 12, start.y + dist / 2) }
            : direction === "left"
              ? { x: Math.max(12, start.x - dist / 2), y: start.y }
              : { x: Math.min(vp.width - 12, start.x + dist / 2), y: start.y };
      const fromPt: Point =
        direction === "up"
          ? { x: start.x, y: Math.min(vp.height - 12, start.y + dist / 2) }
          : direction === "down"
            ? { x: start.x, y: Math.max(12, start.y - dist / 2) }
            : direction === "left"
              ? { x: Math.min(vp.width - 12, start.x + dist / 2), y: start.y }
              : { x: Math.max(12, start.x - dist / 2), y: start.y };
      yield* this.swipeEffect(fromPt, end, {
        duration: opts.duration ?? 180,
        steps: 8,
        easing: "easeOut",
        settle: opts.settle ?? 220,
      });
    },
    (effect, ...[direction]) => asStep(effect, `fling ${direction}`),
  );

  /** Perform a fast flick/fling gesture in one of four cardinal directions. */
  async fling(direction: FlingDirection, opts: FlingOptions = {}) {
    return this.runtime.runPromise(this.flingEffect(direction, opts));
  }

  readonly pinchEffect = Effect.fn("Session.pinch")(
    { self: this },
    function* (target: Target, opts: PinchOptions): Effect.fn.Return<void, Failure> {
      const center = yield* this.resolvePoint(target, opts.offset);
      const scale = Math.max(0.1, opts.scale);
      const duration = Math.max(60, opts.duration ?? 450);
      const steps = Math.max(4, opts.steps ?? 16);
      const startSpread = Math.max(12, opts.spread ?? 70);
      const endSpread = clamp(
        startSpread * scale,
        12,
        Math.min(this.config.viewport.width, this.config.viewport.height) * 0.45,
      );
      const id1 = this.allocTouchId();
      const id2 = this.allocTouchId();
      const pair = (r: number): TouchContact[] => [
        { id: id1, x: center.x - r, y: center.y },
        { id: id2, x: center.x + r, y: center.y },
      ];
      const stepDelay = this.skipsPacing ? 0 : Math.max(8, Math.round(duration / steps));

      if (this.mode.mobile) {
        this.log({ type: "touch", t: this.now(), phase: "start", points: pair(startSpread) });
        yield* this.mode.mobile.pinch(center.x, center.y, scale, duration);
        for (let i = 1; i <= steps; i++) {
          const r = startSpread + (endSpread - startSpread) * (i / steps);
          if (stepDelay) yield* pause(stepDelay);
          this.log({ type: "touch", t: this.now(), phase: "move", points: pair(r) });
        }
        this.log({ type: "touch", t: this.now(), phase: "end", points: pair(endSpread) });
      } else {
        yield* this.dispatchTouch("touchStart", pair(startSpread));
        for (let i = 1; i <= steps; i++) {
          const r = startSpread + (endSpread - startSpread) * (i / steps);
          if (stepDelay) yield* pause(stepDelay);
          yield* this.dispatchTouch("touchMove", pair(r));
        }
        yield* this.dispatchTouch("touchEnd", pair(endSpread));
      }
      this.cursor = { ...center };
      if (!this.skipsPacing) yield* this.waitVideo(opts.settle ?? 200, { quietMs: 120 });
      yield* this.step("pinch", `${describe(target)} (${scale}x)`);
    },
    (effect, ...[target]) => asStep(effect, `pinch ${describe(target)}`),
  );

  /** Perform a two-finger pinch/spread gesture centred on `target`. */
  async pinch(target: Target, opts: PinchOptions) {
    return this.runtime.runPromise(this.pinchEffect(target, opts));
  }

  readonly rotateEffect = Effect.fn("Session.rotate")(
    { self: this },
    function* (target: Target, opts: RotateOptions): Effect.fn.Return<void, Failure> {
      const center = yield* this.resolvePoint(target, opts.offset);
      const duration = Math.max(60, opts.duration ?? 450);
      const steps = Math.max(4, opts.steps ?? 16);
      const radius = Math.max(16, opts.radius ?? 80);
      const totalRad = (opts.degrees * Math.PI) / 180;
      const id1 = this.allocTouchId();
      const id2 = this.allocTouchId();
      const pair = (angle: number): TouchContact[] => [
        { id: id1, x: center.x + radius * Math.cos(angle), y: center.y + radius * Math.sin(angle) },
        {
          id: id2,
          x: center.x - radius * Math.cos(angle),
          y: center.y - radius * Math.sin(angle),
        },
      ];
      const stepDelay = this.skipsPacing ? 0 : Math.max(8, Math.round(duration / steps));

      if (this.mode.mobile) {
        this.log({ type: "touch", t: this.now(), phase: "start", points: pair(0) });
        yield* this.mode.mobile.rotate(center.x, center.y, opts.degrees, duration);
        for (let i = 1; i <= steps; i++) {
          const angle = totalRad * (i / steps);
          if (stepDelay) yield* pause(stepDelay);
          this.log({ type: "touch", t: this.now(), phase: "move", points: pair(angle) });
        }
        this.log({ type: "touch", t: this.now(), phase: "end", points: pair(totalRad) });
      } else {
        yield* this.dispatchTouch("touchStart", pair(0));
        for (let i = 1; i <= steps; i++) {
          const angle = totalRad * (i / steps);
          if (stepDelay) yield* pause(stepDelay);
          yield* this.dispatchTouch("touchMove", pair(angle));
        }
        yield* this.dispatchTouch("touchEnd", pair(totalRad));
      }
      this.cursor = { ...center };
      if (!this.skipsPacing) yield* this.waitVideo(opts.settle ?? 200, { quietMs: 120 });
      yield* this.step("rotate", `${describe(target)} (${opts.degrees}deg)`);
    },
    (effect, ...[target]) => asStep(effect, `rotate ${describe(target)}`),
  );

  /** Perform a two-finger rotation gesture around `target`. */
  async rotate(target: Target, opts: RotateOptions) {
    return this.runtime.runPromise(this.rotateEffect(target, opts));
  }

  readonly shakeEffect = Effect.fn("Session.shake")(
    { self: this },
    function* (opts: ShakeOptions = {}): Effect.fn.Return<void, Failure> {
      const intensity = opts.intensity ?? 18;
      if (this.mode.mobile) {
        yield* this.mode.mobile.shake;
      } else if (this.page) {
        yield* tryPage(() =>
          this.page.evaluate((strength) => {
            const win = globalThis as unknown as {
              dispatchEvent?: (e: Event) => boolean;
              DeviceMotionEvent?: new (type: string, init?: Record<string, unknown>) => Event;
              Event?: new (type: string) => Event;
            };
            const samples = [
              { x: strength, y: 2, z: 0 },
              { x: -strength, y: -3, z: 1 },
              { x: strength * 0.7, y: 1, z: -1 },
              { x: 0, y: 0, z: 0 },
            ];
            for (const acc of samples) {
              const ev =
                typeof win.DeviceMotionEvent === "function"
                  ? new win.DeviceMotionEvent("devicemotion", {
                      acceleration: acc,
                      accelerationIncludingGravity: { x: acc.x, y: acc.y + 9.81, z: acc.z },
                      interval: 16,
                    })
                  : typeof win.Event === "function"
                    ? new win.Event("devicemotion")
                    : null;
              if (ev) win.dispatchEvent?.(ev);
            }
          }, intensity),
        );
      }
      if (!this.skipsPacing) yield* pause(opts.duration ?? 350);
      if (!this.skipsPacing) yield* this.waitVideo(opts.settle ?? 200, { quietMs: 120 });
      yield* this.step("shake", `${intensity}m/s^2`);
    },
    (effect, ...[_opts]) => asStep(effect, "shake"),
  );

  /** Simulate shaking the device (`devicemotion` on web, simulator/broadcast shake on mobile). */
  async shake(opts: ShakeOptions = {}) {
    return this.runtime.runPromise(this.shakeEffect(opts));
  }

  // ----------------------------------------------------------------------
  // Forms: select and upload
  // ----------------------------------------------------------------------

  /**
   * A click the viewer sees and the page does not get, where the cursor is. A native select and
   * a file input are set directly instead: the popup or file dialog a real click opens is not
   * drawn in a headless capture, and would hold the keyboard.
   */
  private readonly shownClick = Effect.fnUntraced({ self: this }, function* () {
    this.log({
      type: "mousedown",
      t: this.now(),
      x: this.cursor.x,
      y: this.cursor.y,
      button: "left",
    });
    yield* this.waitVideo(this.config.motion.clickHold);
    this.log({
      type: "mouseup",
      t: this.now(),
      x: this.cursor.x,
      y: this.cursor.y,
      button: "left",
    });
  });

  /** A real click where the cursor is, as click() makes one. */
  private readonly pressHere = Effect.fnUntraced({ self: this }, function* () {
    yield* tryPage(() => this.page.mouse.down());
    this.pressed = true;
    this.log({
      type: "mousedown",
      t: this.now(),
      x: this.cursor.x,
      y: this.cursor.y,
      button: "left",
    });
    yield* this.waitVideo(this.config.motion.clickHold);
    yield* tryPage(() => this.page.mouse.up());
    this.pressed = false;
    this.log({
      type: "mouseup",
      t: this.now(),
      x: this.cursor.x,
      y: this.cursor.y,
      button: "left",
    });
  });

  /** The listbox a control opened, once it shows, up to the browser timeout. */
  private readonly listboxOf = Effect.fnUntraced(
    { self: this },
    function* (loc: Locator, what: string): Effect.fn.Return<ElementHandle, Failure> {
      const deadline = Date.now() + this.config.browser.timeout;
      for (;;) {
        const box = (yield* tryPage(() => loc.evaluateHandle(openedListbox))).asElement();
        if (box) return box;
        if (Date.now() >= deadline)
          return yield* new TargetNotFound({
            message: `${what} opened no listbox: no element with role=listbox showed within ${this.config.browser.timeout}ms of the click.`,
          });
        yield* Effect.sleep(50);
      }
    },
  );

  readonly selectEffect = Effect.fn("Session.select")(
    { self: this },
    function* (
      target: Target,
      option: SelectOption,
      opts: MoveOptions = {},
    ): Effect.fn.Return<void, Failure> {
      const what = describe(target);
      if (this.mode.native) {
        if (typeof option === "string" || typeof option === "number") {
          yield* this.setValueEffect(target, option, opts);
          return;
        }
        return yield* new StepError({
          step: `select ${what}`,
          message:
            "In native desktop apps, s.select() takes a value string/number (via setValue), or use s.setValue() directly.",
        });
      }
      yield* this.closeMenu();
      const loc = yield* this.toLocator(target);
      yield* waitOnTarget(() => loc.waitFor({ state: "visible" }));
      const kind = yield* tryPage(() => loc.evaluate(selectKind));
      const noOption = (options: string[]) =>
        new StepError({
          step: `select ${what}`,
          message: `${what} has no option ${describeOption(option)}. Its options: ${options
            .slice(0, 12)
            .map((o) => JSON.stringify(o))
            .join(", ")}${options.length > 12 ? `, and ${options.length - 12} more` : ""}.`,
        });
      if (!kind)
        return yield* new StepError({
          step: `select ${what}`,
          message: `${what} is not a select: it is no <select>, listbox, combobox, or button with aria-haspopup="listbox". Click it, then click the option.`,
        });
      if (kind === "native") {
        const found = yield* tryPage(() => loc.evaluate(nativeOptionIndex, option));
        if ("options" in found) return yield* noOption(found.options);
        yield* this.moveToPointFor(loc, opts);
        yield* this.shownClick();
        // A label passes the choice on to its select; a wrapper is asked for the select inside it.
        const tag = yield* tryPage(() => loc.evaluate((el) => el.tagName));
        const field = tag === "SELECT" || tag === "LABEL" ? loc : loc.locator("select").first();
        yield* tryPage(() => field.selectOption({ index: found.index }));
      } else {
        // A listbox the viewer can see: a control opens it with a click, and the option is clicked in it.
        if (kind === "popup") {
          yield* this.moveToPointFor(loc, opts);
          yield* this.pressHere();
        }
        const listbox = yield* this.listboxOf(loc, what);
        const found = yield* tryPage(() => listbox.evaluate(listboxOptionIndex, option));
        if ("options" in found) return yield* noOption(found.options);
        const item = (yield* tryPage(() => listbox.$$("[role=option]")))[found.index];
        yield* tryPage(() => item.scrollIntoViewIfNeeded());
        const r = yield* tryPage(() => item.boundingBox());
        if (!r)
          return yield* new TargetNotFound({
            message: `The option ${describeOption(option)} of ${what} does not show.`,
          });
        yield* this.moveToPoint({ x: r.x + r.width / 2, y: r.y + r.height / 2 }, opts);
        yield* this.pressHere();
      }
      yield* this.waitVideo(150);
      yield* this.step("select", `${what} = ${describeOption(option)}`);
    },
    (effect, ...[target]) => asStep(effect, `select ${describe(target)}`),
  );

  /**
   * Pick an option. A native `<select>` is set directly, with the cursor moving to it and a click
   * shown. A listbox, a combobox, or a button with aria-haspopup="listbox" is opened with a click
   * and the option clicked, so the viewer sees the list. `option` is a value or a label, or
   * `{ label }`, `{ value }` or `{ index }` (from 0).
   */
  async select(target: Target, option: SelectOption, opts: MoveOptions = {}) {
    return this.runtime.runPromise(this.selectEffect(target, option, opts));
  }

  readonly uploadEffect = Effect.fn("Session.upload")(
    { self: this },
    function* (
      target: Target,
      files: string | ReadonlyArray<string>,
      opts: MoveOptions = {},
    ): Effect.fn.Return<void, Failure> {
      const what = describe(target);
      if (this.mode.native) {
        return yield* new StepError({
          step: `upload ${what}`,
          message:
            "File chooser dialogs cannot be driven in native background mode: record file uploads in isolated mode or open the file via app arguments.",
        });
      }
      const paths = (typeof files === "string" ? [files] : [...files]).map((f) =>
        resolvePath(this.mode.baseDir ?? "", f),
      );
      if (!paths.length)
        return yield* new StepError({
          step: `upload ${what}`,
          message: "upload needs a file, or a list of files.",
        });
      const missing = paths.filter((p) => !existsSync(p));
      if (missing.length)
        return yield* new StepError({
          step: `upload ${what}`,
          message: `No file at ${missing.join(", ")}.`,
        });
      yield* this.closeMenu();
      const loc = yield* this.toLocator(target);
      // A file input is often hidden behind the control that shows, so it only has to be there.
      yield* waitOnTarget(() => loc.waitFor({ state: "attached" }));
      const input = (yield* tryPage(() => loc.evaluateHandle(fileInputOf))).asElement();
      if (input) {
        const control = yield* tryPage(() => loc.evaluate(uploadControl));
        const shown =
          control?.via === "self"
            ? loc
            : control?.via === "label"
              ? control.id
                ? this.page.locator(`label[for=${JSON.stringify(control.id)}]`).first()
                : loc.locator("xpath=ancestor::label[1]")
              : control
                ? loc.locator(`xpath=ancestor::*[${control.up}]`)
                : undefined;
        if (shown) {
          yield* this.moveToPointFor(shown, opts);
          yield* this.shownClick();
        }
        yield* tryPage(() => input.setInputFiles(paths));
      } else {
        // A control that opens a file chooser from script: it is clicked for real, and the chooser answered.
        yield* this.moveToPointFor(loc, opts);
        const chooser = tryPage(() =>
          this.page.waitForEvent("filechooser", { timeout: this.config.browser.timeout }),
        ).pipe(
          Effect.catchTag("BrowserError", (e): Effect.Effect<never, StepError | BrowserError> =>
            e.cause instanceof playwrightErrors.TimeoutError
              ? Effect.fail(
                  new StepError({
                    step: `upload ${what}`,
                    message: `${what} has no file input (inside it, its label's, or one its aria-controls names), and clicking it opened no file chooser within ${this.config.browser.timeout}ms.`,
                  }),
                )
              : Effect.fail(e),
          ),
        );
        // The wait starts listening as it starts, before the click it waits for reaches the page.
        const [opened] = yield* Effect.all([chooser, this.pressHere()], { concurrency: 2 });
        yield* tryPage(() => opened.setFiles(paths));
      }
      yield* this.waitVideo(150);
      yield* this.step("upload", `${what} <- ${paths.map((p) => basename(p)).join(", ")}`);
    },
    (effect, ...[target]) => asStep(effect, `upload ${describe(target)}`),
  );

  /**
   * Set the files of a file input. The target is the input, or the control that shows for it: its
   * label, a dropzone with the input inside, a control whose aria-controls names it, or a button
   * that opens a file chooser. The cursor moves to what shows, and a click is shown. A relative
   * path is read from the scenario file's folder.
   */
  async upload(target: Target, files: string | ReadonlyArray<string>, opts: MoveOptions = {}) {
    return this.runtime.runPromise(this.uploadEffect(target, files, opts));
  }

  // ----------------------------------------------------------------------
  // Keyboard
  // ----------------------------------------------------------------------

  /**
   * Whether what is typed now stays out of the event log, the sheets and the key overlay; the page
   * still gets it. Text typed while recording is paused or stopped is off camera, and often a
   * secret. So is text typed while anything is redacted, whatever field it goes into: a name typed
   * into a search box is often the one redacted in the results, the session cannot tell which
   * field a redaction will cover, and the overlay and the sheets' labels are drawn outside the
   * page, where no redaction reaches.
   */
  private get typingHidden(): boolean {
    return this.recordingState === "paused" || this.recordingState === "stopped" || this.redacting;
  }

  /** What has focus now. A page in the middle of navigating cannot say, and that is no reason to stop typing. */
  private focused() {
    return tryPage(() => this.page.evaluate(focusedEditable)).pipe(
      Effect.catchTag("BrowserError", () => Effect.succeed(null)),
    );
  }

  private readonly keyDelay = Effect.fnUntraced(
    { self: this },
    function* (start: number, delay: number, live?: boolean) {
      const timeline = this.fastTimeline;
      if (this.skipsPacing) return;
      if (!timeline || live) return yield* pause(delay);
      yield* pause(Math.min(12, delay));
      yield* this.stretch(timeline, start, delay);
    },
  );

  readonly typeEffect = Effect.fn("Session.type")(
    { self: this },
    function* (
      target: Target | null,
      text: string,
      opts: TypeOptions = {},
    ): Effect.fn.Return<void, Failure> {
      const native = this.mode.native;
      if (native) {
        const step = `type ${describe(target)}`;
        const useTarget = target ?? this.lastNativeTextTarget;
        if (
          !useTarget ||
          (typeof useTarget !== "string" &&
            !isIdTarget(useTarget) &&
            !isRoleTarget(useTarget) &&
            !isTextTarget(useTarget))
        ) {
          return yield* new StepError({
            step,
            message:
              "In native desktop apps, s.type() needs a field target ({ id }, { role, name }, { text } or string) so it can write without focusing the app.",
          });
        }
        const resolved = yield* untilPresent(
          resolveNativeElement(native, useTarget, step, { allowScrollIntoView: true }),
          this.config.browser.timeout,
        );
        this.lastNativeTextTarget = useTarget;
        const point = {
          x: resolved.rect.x + resolved.rect.width / 2,
          y: resolved.rect.y + resolved.rect.height / 2,
        };
        if (target && opts.click !== false) {
          yield* this.moveToPoint(point);
        }
        const m = this.config.motion;
        const wpm = opts.wpm ?? m.wpm;
        const jitter = opts.jitter ?? m.typingJitter;
        const base = 60000 / (wpm * 5);
        const hidden = this.typingHidden;
        const key = (k: string) => (hidden ? "•" : k);
        const at = {
          x: this.cursor.x,
          y: this.cursor.y,
          source: "type" as const,
          show: hidden ? false : opts.showKeys,
        };
        if (opts.instant || this.mode.fast || text.length > 60) {
          yield* runNativeVerb(native, "type", step, resolved.target, { text });
          this.log({ type: "key", t: this.now(), key: "insertText", ...at });
        } else {
          for (const ch of Array.from(text)) {
            const start = this.now();
            yield* runNativeVerb(native, "type", step, resolved.target, { text: ch });
            this.log({ type: "key", t: this.now(), key: key(ch), ...at });
            let delay = base * (1 + (this.rng() * 2 - 1) * jitter);
            if (ch === " " || ch === "." || ch === ",") delay *= 1.6;
            yield* this.keyDelay(start, delay, opts.live);
          }
        }
        yield* this.waitVideo(opts.settle ?? 200);
        yield* this.step(
          "type",
          hidden ? "•••" : text.length > 40 ? text.slice(0, 40) + "…" : text,
        );
        return;
      }
      yield* this.closeMenu();
      if (target && opts.click !== false) {
        yield* this.clickEffect(target, { settle: 80 });
        let focused = yield* this.focused();
        // Focus can land a moment later, in a palette or editor the click opened.
        if (focused && !focused.editable) {
          yield* pause(150);
          focused = yield* this.focused();
        }
        if (focused && !focused.editable) {
          const msg = `${describe(target)} is not a text field: after clicking it, ${focused.what} has focus, so the typing goes nowhere. Pick the input itself, or type with no target if the app reads keys directly.`;
          // A rehearsal stops here so the step never reaches the scenario; an existing scenario keeps running.
          if (this.mode.rehearsal)
            return yield* new StepError({ step: `type ${describe(target)}`, message: msg });
          this.note(msg);
        }
      }
      const m = this.config.motion;
      const wpm = opts.wpm ?? m.wpm;
      const jitter = opts.jitter ?? m.typingJitter;
      const base = 60000 / (wpm * 5);
      const hidden = this.typingHidden;
      const key = (k: string) => (hidden ? "•" : k);
      const at = {
        x: this.cursor.x,
        y: this.cursor.y,
        source: "type" as const,
        show: hidden ? false : opts.showKeys,
      };
      const keyboard = this.page.keyboard;
      if (opts.instant || (this.mode.fast && !this.mode.replay)) {
        yield* tryPage(() => keyboard.insertText(text));
        this.log({ type: "key", t: this.now(), key: "insertText", ...at });
      } else {
        const chars = Array.from(text);
        for (const ch of chars) {
          if (opts.mistakes && this.rng() < opts.mistakes && /[a-z]/i.test(ch)) {
            const wrong = neighbour(ch, this.rng);
            const mistake = this.now();
            yield* tryPage(() => keyboard.type(wrong));
            this.log({ type: "key", t: this.now(), key: key(wrong), ...at });
            yield* this.keyDelay(mistake, base * (1 + this.rng()) + 120, opts.live);
            const correction = this.now();
            yield* tryPage(() => keyboard.press("Backspace"));
            this.log({ type: "key", t: this.now(), key: key("Backspace"), ...at });
            yield* this.keyDelay(correction, base * 0.8, opts.live);
          }
          const start = this.now();
          if (ch === "\n") yield* tryPage(() => keyboard.press("Enter"));
          else yield* tryPage(() => keyboard.type(ch));
          this.log({ type: "key", t: this.now(), key: key(ch), ...at });
          let delay = base * (1 + (this.rng() * 2 - 1) * jitter);
          if (ch === " " || ch === "." || ch === ",") delay *= 1.6;
          yield* this.keyDelay(start, delay, opts.live);
        }
      }
      yield* this.waitVideo(opts.settle ?? 200);
      yield* this.step("type", hidden ? "•••" : text.length > 40 ? text.slice(0, 40) + "…" : text);
    },
    (effect, ...[target]) => asStep(effect, `type ${describe(target)}`),
  );

  /**
   * Type text with a natural cadence. Pass `null` as the target to type into whatever is focused.
   */
  async type(target: Target | null, text: string, opts: TypeOptions = {}) {
    return this.runtime.runPromise(this.typeEffect(target, text, opts));
  }

  readonly pressEffect = Effect.fn("Session.press")(
    { self: this },
    function* (
      key: string,
      opts: { settle?: number; showKeys?: boolean } = {},
    ): Effect.fn.Return<void, StepError | BrowserError> {
      const native = this.mode.native;
      if (native) {
        if (/^(Meta|Control|Cmd|Ctrl)\+a$/i.test(key) && this.lastNativeTextTarget) {
          yield* this.selectAllEffect(this.lastNativeTextTarget, opts);
          return;
        }
        return yield* new StepError({
          step: `press ${key}`,
          message: `Key press "${key}" has no safe background route in native desktop apps: use s.menu(["Menu", "Item"]) for menu commands or s.selectAll(target) to select text, or record in isolated mode.`,
        });
      }
      // Escape closes an open native menu, and the page never sees it, as for a person.
      const closesMenu = !!this.openMenu && key === "Escape";
      yield* this.closeMenu();
      if (!closesMenu) yield* tryPage(() => this.page.keyboard.press(key));
      // A key that types a character is typing, and hidden as type() hides it: "s", "KeyS" or
      // "Shift+Digit1". A chord with Control, Alt or Meta, or a named key such as Enter, is not.
      const hidden = typesCharacter(key) && this.typingHidden;
      const shown = hidden ? "•" : key;
      this.log({
        type: "key",
        t: this.now(),
        key: shown,
        x: this.cursor.x,
        y: this.cursor.y,
        source: "press",
        show: hidden ? false : opts.showKeys,
      });
      yield* this.waitVideo(opts.settle ?? 150);
      yield* this.step("press", shown);
    },
  );

  /** Press a key or chord, e.g. "Enter", "Control+K". `showKeys` overrides the keys.mode overlay rule. */
  async press(key: string, opts: { settle?: number; showKeys?: boolean } = {}) {
    return this.runtime.runPromise(this.pressEffect(key, opts));
  }

  // ----------------------------------------------------------------------
  // Value, selection and range controls (native & web)
  // ----------------------------------------------------------------------

  readonly setValueEffect = Effect.fn("Session.setValue")(
    { self: this },
    function* (
      target: Target,
      value: string | number | boolean,
      opts: MoveOptions = {},
    ): Effect.fn.Return<void, Failure> {
      const step = `setValue ${describe(target)}`;
      const native = this.mode.native;
      if (native) {
        if (
          typeof target !== "string" &&
          !isIdTarget(target) &&
          !isRoleTarget(target) &&
          !isTextTarget(target)
        ) {
          return yield* new StepError({
            step,
            message: `setValue needs an element target ({ id }, { role, name }, { text } or string), not ${describe(target)}.`,
          });
        }
        const resolved = yield* untilPresent(
          resolveNativeElement(native, target, step, { allowScrollIntoView: true }),
          this.config.browser.timeout,
        );
        this.lastNativeTextTarget = target;
        yield* this.moveToPoint(
          {
            x: resolved.rect.x + resolved.rect.width / 2,
            y: resolved.rect.y + resolved.rect.height / 2,
          },
          opts,
        );
        yield* runNativeVerb(native, "setValue", step, resolved.target, { value });
        yield* this.waitVideo(150);
        yield* this.step("setValue", this.typingHidden ? "•••" : String(value).slice(0, 40));
        return;
      }
      yield* this.closeMenu();
      const loc = yield* this.toLocator(target);
      yield* this.moveToPointFor(loc, opts);
      yield* tryPage(() => loc.fill(String(value)));
      yield* this.waitVideo(150);
      yield* this.step("setValue", this.typingHidden ? "•••" : String(value).slice(0, 40));
    },
    (effect, ...[target]) => asStep(effect, `setValue ${describe(target)}`),
  );

  /** Replace a field's value directly (accessibility `setValue` on native apps, `fill` on web). */
  async setValue(target: Target, value: string | number | boolean, opts: MoveOptions = {}) {
    return this.runtime.runPromise(this.setValueEffect(target, value, opts));
  }

  readonly selectAllEffect = Effect.fn("Session.selectAll")(
    { self: this },
    function* (
      target: Target,
      opts: { settle?: number; showKeys?: boolean } = {},
    ): Effect.fn.Return<void, Failure> {
      const step = `selectAll ${describe(target)}`;
      const native = this.mode.native;
      const chord = process.platform === "darwin" ? "Meta+a" : "Control+a";
      if (native) {
        if (
          typeof target !== "string" &&
          !isIdTarget(target) &&
          !isRoleTarget(target) &&
          !isTextTarget(target)
        ) {
          return yield* new StepError({
            step,
            message: `selectAll needs a text field target ({ id }, { role, name }, { text } or string), not ${describe(target)}.`,
          });
        }
        const resolved = yield* untilPresent(
          resolveNativeElement(native, target, step, { allowScrollIntoView: true }),
          this.config.browser.timeout,
        );
        this.lastNativeTextTarget = target;
        yield* this.moveToPoint({
          x: resolved.rect.x + resolved.rect.width / 2,
          y: resolved.rect.y + resolved.rect.height / 2,
        });
        yield* runNativeVerb(native, "selectAll", step, resolved.target);
        this.log({
          type: "key",
          t: this.now(),
          key: chord,
          x: this.cursor.x,
          y: this.cursor.y,
          source: "press",
          show: opts.showKeys,
        });
        yield* this.waitVideo(opts.settle ?? 150);
        yield* this.step("selectAll", describe(target));
        return;
      }
      yield* this.clickEffect(target, { settle: 60 });
      yield* this.pressEffect(chord, opts);
    },
    (effect, ...[target]) => asStep(effect, `selectAll ${describe(target)}`),
  );

  /** Select all text in a field without stealing focus on native apps. */
  async selectAll(target: Target, opts: { settle?: number; showKeys?: boolean } = {}) {
    return this.runtime.runPromise(this.selectAllEffect(target, opts));
  }

  readonly setRangeEffect = Effect.fn("Session.setRange")(
    { self: this },
    function* (
      target: Target,
      value: number,
      opts: MoveOptions = {},
    ): Effect.fn.Return<void, Failure> {
      const step = `setRange ${describe(target)}`;
      const native = this.mode.native;
      if (native) {
        if (
          typeof target !== "string" &&
          !isIdTarget(target) &&
          !isRoleTarget(target) &&
          !isTextTarget(target)
        ) {
          return yield* new StepError({
            step,
            message: `setRange needs a slider/range target ({ id }, { role, name }, { text } or string), not ${describe(target)}.`,
          });
        }
        const resolved = yield* untilPresent(
          resolveNativeElement(native, target, step, { allowScrollIntoView: true }),
          this.config.browser.timeout,
        );
        yield* this.moveToPoint(
          {
            x: resolved.rect.x + resolved.rect.width / 2,
            y: resolved.rect.y + resolved.rect.height / 2,
          },
          opts,
        );
        yield* runNativeVerb(native, "setRange", step, resolved.target, { value });
        yield* this.waitVideo(150);
        yield* this.step("setRange", `${describe(target)} -> ${value}`);
        return;
      }
      const loc = yield* this.toLocator(target);
      yield* this.moveToPointFor(loc, opts);
      yield* tryPage(() => loc.fill(String(value)));
      yield* this.waitVideo(150);
      yield* this.step("setRange", `${describe(target)} -> ${value}`);
    },
    (effect, ...[target]) => asStep(effect, `setRange ${describe(target)}`),
  );

  /** Set a slider or range control to a numeric value. */
  async setRange(target: Target, value: number, opts: MoveOptions = {}) {
    return this.runtime.runPromise(this.setRangeEffect(target, value, opts));
  }

  readonly stepRangeEffect = Effect.fn("Session.stepRange")(
    { self: this },
    function* (
      verb: "increment" | "decrement",
      target: Target,
      opts: MoveOptions = {},
    ): Effect.fn.Return<void, Failure> {
      const step = `${verb} ${describe(target)}`;
      const native = this.mode.native;
      if (native) {
        if (
          typeof target !== "string" &&
          !isIdTarget(target) &&
          !isRoleTarget(target) &&
          !isTextTarget(target)
        ) {
          return yield* new StepError({
            step,
            message: `${verb} needs a slider/stepper target ({ id }, { role, name }, { text } or string), not ${describe(target)}.`,
          });
        }
        const resolved = yield* untilPresent(
          resolveNativeElement(native, target, step, { allowScrollIntoView: true }),
          this.config.browser.timeout,
        );
        yield* this.moveToPoint(
          {
            x: resolved.rect.x + resolved.rect.width / 2,
            y: resolved.rect.y + resolved.rect.height / 2,
          },
          opts,
        );
        yield* runNativeVerb(native, verb, step, resolved.target);
        yield* this.waitVideo(150);
        yield* this.step(verb, describe(target));
        return;
      }
      const loc = yield* this.toLocator(target);
      yield* this.moveToPointFor(loc, opts);
      yield* tryPage(() => loc.press(verb === "increment" ? "ArrowUp" : "ArrowDown"));
      yield* this.waitVideo(150);
      yield* this.step(verb, describe(target));
    },
    (effect, ...[verb, target]) => asStep(effect, `${verb} ${describe(target)}`),
  );

  /** Increment a slider or stepper control by one step. */
  async increment(target: Target, opts: MoveOptions = {}) {
    return this.runtime.runPromise(this.stepRangeEffect("increment", target, opts));
  }

  /** Decrement a slider or stepper control by one step. */
  async decrement(target: Target, opts: MoveOptions = {}) {
    return this.runtime.runPromise(this.stepRangeEffect("decrement", target, opts));
  }

  // ----------------------------------------------------------------------
  // Scrolling
  // ----------------------------------------------------------------------

  readonly scrollEffect = Effect.fn("Session.scroll")(
    { self: this },
    function* (opts: ScrollOptions & { within?: Target } = {}): Effect.fn.Return<void, Failure> {
      const dx = opts.dx ?? 0,
        dy = opts.dy ?? 0;
      if (dx === 0 && dy === 0) return;
      const native = this.mode.native;
      if (native) {
        const step = `scroll ${dx},${dy}`;
        let target: NativeTarget;
        if (opts.within) {
          if (
            typeof opts.within !== "string" &&
            !isIdTarget(opts.within) &&
            !isRoleTarget(opts.within) &&
            !isTextTarget(opts.within)
          ) {
            return yield* new StepError({
              step,
              message: `scroll within needs an element target, not ${describe(opts.within)}.`,
            });
          }
          const resolved = yield* untilPresent(
            resolveNativeElement(native, opts.within, step),
            this.config.browser.timeout,
          );
          target = resolved.target;
        } else {
          const inv = yield* native.client
            .inventory(native.window.windowId, 1000)
            .pipe(Effect.mapError((e) => mapNativeError(e, step)));
          const area =
            inv.nodes.find((n) => n.role === "scrollarea") ??
            inv.nodes.find((n) => n.actions.includes("scroll"));
          if (!area) {
            return yield* new StepError({
              step,
              message: `No scrollable area found in ${native.label}. Pass { within: target } to name the scroll container.`,
            });
          }
          target = { ref: area.ref };
        }
        const t0 = this.now();
        yield* runNativeVerb(native, "scroll", step, target, { dx, dy });
        this.log({ type: "scroll", t: t0, dx, dy });
        yield* this.waitVideo(150);
        yield* this.step("scroll", `${dx},${dy}`);
        return;
      }
      yield* this.closeMenu();
      const duration = this.skipsPacing ? 0 : (opts.duration ?? this.config.motion.scrollDuration);
      const table = easingTable(resolveEasing(opts.easing ?? "smooth"));
      const t0 = this.now();
      const within = opts.within ? yield* this.toLocator(opts.within) : null;
      const handle = within ? yield* tryPage(() => within.elementHandle()) : null;
      yield* tryPage(() =>
        this.page.evaluate(animateScroll, { el: handle, dx, dy, duration, table }),
      );
      this.log({ type: "scroll", t: t0, dx, dy });
      if (!this.skipsPacing) yield* pause(100);
      yield* this.step("scroll", `${dx},${dy}`);
    },
    (effect, ...[opts]) => asStep(effect, `scroll ${opts?.dx ?? 0},${opts?.dy ?? 0}`),
  );

  /**
   * Scroll by a delta with an eased animation. Scrolls the document by default, or the
   * container given in `within`. Programmatic, so it does not depend on where the pointer is.
   */
  async scroll(opts: ScrollOptions & { within?: Target } = {}) {
    return this.runtime.runPromise(this.scrollEffect(opts));
  }

  readonly scrollToEffect = Effect.fn("Session.scrollTo")(
    { self: this },
    function* (target: Target, opts: ScrollOptions = {}): Effect.fn.Return<void, Failure> {
      const native = this.mode.native;
      if (native) {
        const step = `scrollTo ${describe(target)}`;
        if (
          typeof target !== "string" &&
          !isIdTarget(target) &&
          !isRoleTarget(target) &&
          !isTextTarget(target)
        ) {
          return yield* new StepError({
            step,
            message: `scrollTo needs an element target, not ${describe(target)}.`,
          });
        }
        const resolved = yield* untilPresent(
          resolveNativeElement(native, target, step),
          this.config.browser.timeout,
        );
        const t0 = this.now();
        yield* runNativeVerb(native, "scroll", step, resolved.target, { toVisible: true });
        this.log({ type: "scroll", t: t0, dx: 0, dy: 0 });
        yield* this.waitVideo(150);
        yield* this.step("scrollTo", describe(target));
        return;
      }
      yield* this.closeMenu();
      const loc = yield* this.toLocator(target);
      yield* waitOnTarget(() => loc.waitFor({ state: "attached" }));
      const duration = this.skipsPacing ? 0 : (opts.duration ?? this.config.motion.scrollDuration);
      const table = easingTable(resolveEasing(opts.easing ?? "smooth"));
      const t0 = this.now();
      const dy = yield* tryPage(() =>
        loc.evaluate(scrollElementIntoView, {
          block: opts.block ?? "center",
          margin: opts.margin ?? 40,
          duration,
          table,
        }),
      );
      this.log({ type: "scroll", t: t0, dx: 0, dy });
      if (!this.skipsPacing) yield* pause(100);
      yield* this.step("scrollTo", describe(target));
    },
    (effect, ...[target]) => asStep(effect, `scrollTo ${describe(target)}`),
  );

  /** Smoothly scroll the element's scroll container until the element sits at the given block position. */
  async scrollTo(target: Target, opts: ScrollOptions = {}) {
    return this.runtime.runPromise(this.scrollToEffect(target, opts));
  }

  // ----------------------------------------------------------------------
  // Camera
  // ----------------------------------------------------------------------

  /** What of an element is drawn. One that cannot be measured is framed by its box. */
  private inkOf(loc: Locator) {
    return tryPage(() => loc.evaluate(inkRect)).pipe(
      Effect.catchTag("BrowserError", () => Effect.succeed(null)),
    );
  }

  private readonly overlayTarget = Effect.fnUntraced({ self: this }, function* (target: Target) {
    const loc =
      !this.mode.native &&
      (typeof target === "string" ||
        isLocator(target) ||
        isRoleTarget(target) ||
        isTextTarget(target) ||
        isIdTarget(target))
        ? yield* this.toLocator(target)
        : null;
    return { loc, box: yield* this.rectOf(loc ?? target) };
  });

  readonly zoomEffect = Effect.fn("Session.zoom")(
    { self: this },
    function* (target: Target, opts: ZoomOptions = {}): Effect.fn.Return<void, Failure> {
      const z = this.config.zoom;
      const vp = this.config.viewport;
      const { loc, box } = yield* this.overlayTarget(target);
      // Frame the drawn text when its container is wider.
      const rect = loc && opts.scale === undefined ? ((yield* this.inkOf(loc)) ?? box) : box;
      const margin = opts.margin ?? z.margin;
      let scale = opts.scale;
      if (scale === undefined) {
        scale = rect.width > 0 && rect.height > 0 ? fitScale(rect, vp, margin) : z.autoScale;
        if (scale < MIN_USEFUL_ZOOM) {
          // Fitting the whole target would barely move the camera. Zoom to the usual scale on its centre instead.
          this.note(
            `${describe(target)} is ${Math.round(rect.width)}x${Math.round(rect.height)}px, too big to zoom onto whole; zoomed x${z.autoScale} on its centre. Pass a scale, or zoom onto something smaller inside it.`,
          );
          scale = z.autoScale;
        }
      }
      scale = clamp(scale, 1, z.maxScale);
      if (scale < MIN_USEFUL_ZOOM) this.note(`zoom x${scale.toFixed(2)} barely moves the camera.`);
      const cam: CameraTarget = {
        cx: rect.x + rect.width / 2,
        cy: rect.y + rect.height / 2,
        scale,
      };
      const duration = opts.duration ?? z.duration;
      this.manualZoomActive = true;
      // A zoom frames its target; panning after the cursor would only move the target off its framing.
      this.log({
        type: "zoom",
        t: this.now(),
        target: cam,
        duration,
        easing: this.easingOf(opts.easing, z.easing),
        follow: opts.follow ?? false,
        source: "manual",
      });
      if (opts.wait !== false) yield* this.waitVideo(duration, { quietMs: 0 });
      yield* this.step("zoom", `${describe(target)} x${scale.toFixed(2)}`);
    },
    (effect, ...[target]) => asStep(effect, `zoom ${describe(target)}`),
  );

  /** Zoom the camera onto a target. Purely a post-processing instruction; the page is untouched. */
  async zoom(target: Target, opts: ZoomOptions = {}) {
    return this.runtime.runPromise(this.zoomEffect(target, opts));
  }

  readonly zoomOutEffect = Effect.fn("Session.zoomOut")(
    { self: this },
    function* (opts: { duration?: number; easing?: Easing; wait?: boolean } = {}) {
      const duration = opts.duration ?? this.config.zoom.duration;
      this.manualZoomActive = false;
      this.log({
        type: "zoomOut",
        t: this.now(),
        duration,
        easing: this.easingOf(opts.easing, this.config.zoom.easing),
        source: "manual",
      });
      if (opts.wait !== false) yield* this.waitVideo(duration, { quietMs: 0 });
      yield* this.step("zoomOut");
    },
  );

  /** Return the camera to the full frame. */
  async zoomOut(opts: { duration?: number; easing?: Easing; wait?: boolean } = {}) {
    return this.runtime.runPromise(this.zoomOutEffect(opts));
  }

  /** Turn automatic click zooming on or off from this point in the timeline. */
  autoZoom(on: boolean) {
    this.log({ type: on ? "autoZoomOn" : "autoZoomOff", t: this.now() });
  }

  // ----------------------------------------------------------------------
  // Overlays: drawn in post, the page is untouched
  // ----------------------------------------------------------------------

  private liftNumber = 0;
  private lifted = false;

  private lowerPlate() {
    if (!this.lifted) return;
    this.log({ type: "unlift", t: this.now() });
    this.lifted = false;
  }

  readonly liftEffect = Effect.fn("Session.lift")(
    { self: this },
    function* (target: Target | LiftRole, opts: LiftOptions = {}): Effect.fn.Return<void, Failure> {
      if (!this.page || this.mode.mobile || this.mode.native)
        return yield* new StepError({
          step: "lift",
          message: "Lifting an element requires a web page.",
        });
      const { hold, ...settings } = yield* liftOptions(opts);
      const loc =
        typeof target !== "string" && "role" in target && !("name" in target)
          ? this.page.getByRole(target.role)
          : yield* this.toLocator(target);
      yield* tryPage(() => loc.scrollIntoViewIfNeeded());
      if (this.lifted) yield* this.unliftEffect();
      if (!this.mode.dry && !this.mode.replay) {
        const plate = yield* capturePlate({
          loc,
          id: `lift-${++this.liftNumber}`,
          chapter: this.chapterState === "inside" ? this.chaptersBegun : undefined,
          cfg: this.config,
          events: this.events,
          isRedaction: (id) => this.followed.get(id)?.kind === "redact",
          masks: this.redactedRectsEffect(true),
          writing: async (on) => {
            // Pausing again drops the frame held by the screencast. Resuming
            // directly can commit the isolated screenshot as the new base page.
            await this.onRecordingChange("pause");
            if (on && (this.isRecording || this.recordingState === "idle"))
              await this.onRecordingChange("resume");
          },
        });
        this.log({ type: "lift", t: this.now(), ...plate, ...settings });
        this.lifted = true;
      }
      yield* this.waitVideo(LIFT_IN, { quietMs: 0 });
      yield* this.step("lift");
      if (hold !== undefined) {
        yield* this.waitVideo(hold);
        yield* this.unliftEffect();
      }
    },
    (effect) => asStep(effect, "lift"),
  );

  /** Raise one web element above the page. Without a hold it stays up until unlift(). */
  lift(target: Target | LiftRole, opts?: LiftOptions) {
    return this.runtime.runPromise(this.liftEffect(target, opts));
  }

  readonly unliftEffect = Effect.fn("Session.unlift")({ self: this }, function* () {
    if (!this.lifted && !this.mode.dry && !this.mode.replay) return;
    this.lowerPlate();
    yield* this.waitVideo(LIFT_OUT, { quietMs: 0 });
    yield* this.step("unlift");
  });

  unlift() {
    return this.runtime.runPromise(this.unliftEffect());
  }

  readonly spotlightEffect = Effect.fn("Session.spotlight")(
    { self: this },
    function* (target: Target, opts: { wait?: number } = {}): Effect.fn.Return<void, Failure> {
      const { loc, box } = yield* this.overlayTarget(target);
      const rect = loc ? ((yield* this.inkOf(loc)) ?? box) : box;
      this.spotRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      this.spotTarget = loc;
      this.log({ type: "spotlight", t: this.now(), rect: this.spotRect });
      yield* this.waitVideo(opts.wait ?? 300, { quietMs: 0 });
      yield* this.step("spotlight", describe(target));
    },
    (effect, ...[target]) => asStep(effect, `spotlight ${describe(target)}`),
  );

  /**
   * Dim everything but a target. It stays on through the steps that follow, until
   * `spotlightOff()` or another `spotlight()`, which glides straight to the new target.
   */
  async spotlight(target: Target, opts: { wait?: number } = {}) {
    return this.runtime.runPromise(this.spotlightEffect(target, opts));
  }

  readonly spotlightOffEffect = Effect.fn("Session.spotlightOff")({ self: this }, function* () {
    this.spotRect = null;
    this.spotTarget = null;
    this.log({ type: "spotlight", t: this.now(), rect: null });
    yield* this.step("spotlightOff");
  });

  /** Stop dimming. */
  async spotlightOff() {
    return this.runtime.runPromise(this.spotlightOffEffect());
  }

  private spotRect: Rect | null = null;
  private spotTarget: Locator | null = null;

  /**
   * After a step, keep the spotlight on its element: a scroll or a layout change moves it, and a
   * hole left where it used to be would highlight whatever took its place.
   */
  private readonly followSpotlight = Effect.fnUntraced({ self: this }, function* () {
    const spotTarget = this.spotTarget;
    if (!this.spotRect || !spotTarget) return;
    const now = yield* tryPage(() =>
      spotTarget.evaluate(inkRect, undefined, { timeout: 500 }),
    ).pipe(
      // Short: a gone element should end the spotlight now, not after the browser timeout.
      Effect.catchTag("BrowserError", () => Effect.undefined),
    );
    if (now === undefined) {
      this.spotRect = null;
      this.spotTarget = null;
      this.log({ type: "spotlight", t: this.now(), rect: null });
      this.note("the spotlit element went away, so the spotlight ended with it");
      return;
    }
    if (!now) return;
    const r = this.spotRect;
    if (
      Math.abs(now.x - r.x) +
        Math.abs(now.y - r.y) +
        Math.abs(now.width - r.width) +
        Math.abs(now.height - r.height) <
      2
    )
      return;
    this.spotRect = now;
    this.log({ type: "spotlight", t: this.now(), rect: now });
  });

  // ----------------------------------------------------------------------
  // Redaction and callouts: drawn in post, following their elements frame by frame
  // ----------------------------------------------------------------------

  private followed = new Map<string, Followed>();
  private followSeq = { redact: 0, callout: 0 };
  private configArmed = false;
  private loadListener = false;
  /** How far the page's clock is ahead of this process's: `clean.clock` gives a page a clock of its own. */
  private pageSkew = 0;

  /** A locator without a page rule is bound to this tab. Keep that batch serial. */
  snapshotRedactions(): RedactionSnapshot | null {
    const rules: RedactionSnapshot["rules"] = [];
    for (const { kind, id, label, fromConfig, rule, rect } of this.followed.values()) {
      if (kind !== "redact") continue;
      const event = this.events.find((e) => e.type === "redact" && e.id === id);
      if (event?.type !== "redact") return null;
      if (rule) rules.push({ event, label, fromConfig, rule });
      else if (rect) rules.push({ event, label, fromConfig, rect });
      else return null;
    }
    return { configArmed: this.configArmed, sequence: this.followSeq.redact, rules };
  }

  /** Install on a fresh tab before setup can navigate to sensitive content. */
  async installRedactions(snapshot: RedactionSnapshot) {
    this.configArmed = snapshot.configArmed;
    this.followSeq.redact = snapshot.sequence;
    const dynamic: string[] = [];
    for (const item of snapshot.rules) {
      const { event, label, fromConfig } = item;
      const { id } = event;
      this.log({ ...event, t: 0 });
      const followed: Followed = { id, kind: "redact", label, fromConfig };
      if ("rect" in item) {
        followed.rect = item.rect;
        this.log({ type: "track", t: 0, id, rects: [item.rect] });
      } else {
        followed.rule = item.rule;
        if (item.rule.css) followed.locator = this.page.locator(`css=${item.rule.css}`);
        dynamic.push(id);
      }
      this.followed.set(id, followed);
    }
    if (!dynamic.length) return;
    await this.runtime.runPromise(
      Effect.gen({ self: this }, function* () {
        yield* this.retrack();
        yield* this.handFollowed();
        const tracked = yield* measure(this.page);
        if (dynamic.some((id) => !tracked[id])) {
          return yield* new BrowserError({
            message: "Could not install chapter redactions on the new tab.",
          });
        }
        this.logTracked(this.now(), tracked);
      }),
    );
  }

  /** Ask the page (or native poller) to follow the rules as they are now. Every change goes to the log. */
  private readonly retrack = Effect.fnUntraced({ self: this }, function* () {
    const native = this.mode.native;
    if (native) {
      const tracked = [...this.followed.values()].filter((f) => f.nativeTarget);
      if (!tracked.length) {
        this.stopNativePolling();
        return;
      }
      if (!this.nativePoll && !this.mode.dry) {
        this.nativePoll = setInterval(() => {
          if (this.nativePollBusy) return;
          this.nativePollBusy = true;
          void this.runtime
            .runPromise(this.pollNativeFollowed())
            .catch((e) => this.note(`native tracking poll failed: ${String(e)}`))
            .finally(() => {
              this.nativePollBusy = false;
            });
        }, 120);
      }
      return;
    }
    const rules = [...this.followed.values()].flatMap((f) => (f.rule ? [f.rule] : []));
    // The page stamps its reports on its own clock. Taken as this process's, a pinned clock would
    // put every report months away, and each frame would hide where an element ended up.
    if (!this.loadListener) this.pageSkew = yield* clockSkew(this.page);
    yield* trackRules(this.page, rules, (t, tracked) =>
      this.logTracked(this.fromWall(t - this.pageSkew), tracked),
    ).pipe(
      Effect.catchTag("BrowserError", (e) =>
        Effect.sync(() =>
          this.note(
            `could not follow the redacted and called-out elements on this page: ${e.message}`,
          ),
        ),
      ),
    );
    if (!this.loadListener) {
      this.loadListener = true;
      // A new document has none of the elements Node handed in, so they are found again as it
      // loads, and its clock may have been set again (a session tab's is, before each goto).
      const reload = clockSkew(this.page).pipe(
        Effect.tap((skew) => Effect.sync(() => (this.pageSkew = skew))),
        Effect.andThen(this.handFollowed()),
      );
      this.page.on("domcontentloaded", () => void this.runtime.runFork(reload));
    }
  });

  /** Cover the current frame even if its rAF report is still in flight at the jump. */
  private readonly flushTracked = Effect.fnUntraced(
    { self: this },
    function* (timeline: TimelineClock) {
      if (!this.loadListener) return;
      yield* this.handFollowed();
      const tracked = yield* measureNow(this.page);
      const wall = timeline.lastFrameWallMs();
      const now = this.now();
      const frame = wall ? Math.min(now, Math.round(timeline.toTake(wall))) : now;
      // Cover both a held frame and a paint in flight. Never backdate a disappearance.
      if (frame < now) {
        for (const [id, rects] of Object.entries(tracked)) {
          if (rects.length && this.followed.has(id))
            this.log({ type: "track", t: frame, id, rects });
        }
      }
      this.logTracked(now, tracked);
    },
  );

  /** The page's report of where followed elements are, at session time `t`. */
  private logTracked(t: number, tracked: Tracked) {
    for (const [id, rects] of Object.entries(tracked)) {
      if (!this.followed.has(id)) continue;
      this.log({ type: "track", t, id, rects });
    }
  }

  /** Poll native followed elements once and emit `track` events (failing closed on missing redactions). */
  private readonly pollNativeFollowed = Effect.fnUntraced({ self: this }, function* () {
    const native = this.mode.native;
    if (!native) return;
    const list = [...this.followed.values()].filter(
      (f): f is Followed & { nativeTarget: NativeTarget } => Boolean(f.nativeTarget),
    );
    if (!list.length) return;
    const measured = yield* measureNativeTargets(
      native,
      list.map((f) => ({ id: f.id, target: f.nativeTarget, kind: f.kind, last: f.lastRects })),
    ).pipe(Effect.catchTag("BrowserError", () => Effect.succeed(null)));
    if (!measured) return;
    const t = this.now();
    for (const f of list) {
      const rects = measured.rects[f.id] ?? [];
      if (rects.length && JSON.stringify(rects) !== JSON.stringify(f.lastRects)) {
        f.lastRects = rects;
        this.log({ type: "track", t, id: f.id, rects });
      }
    }
  });

  /** Hand the page the elements of every rule a locator finds, as they are now. */
  private readonly handFollowed = Effect.fnUntraced({ self: this }, function* () {
    if (this.mode.native) {
      yield* this.pollNativeFollowed();
      return;
    }
    for (const f of this.followed.values()) {
      if (f.locator) yield* giveElements(this.page, f.id, f.locator, f.inset);
    }
  });

  /** Log where a rule's elements are now, so the first frame after the step has them without waiting on the page's next report. */
  private readonly measureFollowed = Effect.fnUntraced({ self: this }, function* (ids: string[]) {
    if (this.mode.native) {
      yield* this.pollNativeFollowed();
      return;
    }
    const now = yield* measureNow(this.page);
    const t = this.now();
    for (const id of ids) if (now[id]) this.log({ type: "track", t, id, rects: now[id] });
  });

  /**
   * Where every redacted element is now, for a screenshot of the page that must not show them. A
   * page that cannot be measured fails it: the screenshot would hide nothing.
   */
  readonly redactedRectsEffect = Effect.fnUntraced({ self: this }, function* (strict = false) {
    yield* this.armConfigRedactions();
    const redacted = [...this.followed.values()].filter((f) => f.kind === "redact");
    if (!redacted.length) return this.privacy?.rects() ?? [];
    const native = this.mode.native;
    if (native) {
      const dynamic = redacted.filter(
        (f): f is Followed & { nativeTarget: NativeTarget } => !f.rect && Boolean(f.nativeTarget),
      );
      const measured = dynamic.length
        ? yield* measureNativeTargets(
            native,
            dynamic.map((f) => ({
              id: f.id,
              target: f.nativeTarget,
              kind: f.kind,
              last: f.lastRects,
            })),
          )
        : { rects: {} as Record<string, Rect[]> };
      return redacted.flatMap((f) => (f.rect ? [f.rect] : (measured.rects[f.id] ?? [])));
    }
    yield* this.handFollowed();
    const now: Tracked = redacted.some((f) => !f.rect) ? yield* measure(this.page) : {};
    if (strict && redacted.some((f) => !f.rect && !now[f.id]))
      return yield* new StepError({
        step: "lift",
        message: "Could not verify every active redaction. No lifted plate was saved.",
      });
    return redacted
      .flatMap((f) => (f.rect ? [f.rect] : (now[f.id] ?? [])))
      .concat(this.privacy?.rects() ?? []);
  });

  /** Whether anything is redacted now. */
  get redacting(): boolean {
    const cfg = this.config.redact;
    const fromConfig = !!cfg && (Array.isArray(cfg) ? cfg.length > 0 : !!cfg.targets?.length);
    return (
      !!this.privacy?.active ||
      fromConfig ||
      [...this.followed.values()].some((f) => f.kind === "redact")
    );
  }

  /**
   * The config's redactions, from the session's first navigation or recording start on. Each is
   * checked before any is armed, and a target the page cannot follow fails the step, this one and
   * every one after: no step runs with only some of the config's redactions on.
   */
  private readonly armConfigRedactions = Effect.fnUntraced({ self: this }, function* () {
    if (this.configArmed) return;
    if (this.privacy && !this.privacy.active) yield* tryPage(() => this.privacy!.start());
    const cfg = this.config.redact;
    const given = !cfg
      ? []
      : Array.isArray(cfg)
        ? cfg
        : cfg.style === "replace"
          ? []
          : (cfg.targets ?? []);
    const targets: Target[] = [];
    for (const target of given) {
      targets.push(
        yield* this.followable(target as Target, "The config's redact target ").pipe(
          Effect.catchTag("TargetNotFound", (e) =>
            Effect.fail(new StepError({ step: "redact (config)", message: e.message, cause: e })),
          ),
        ),
      );
    }
    this.configArmed = true;
    if (!targets.length) return;
    for (const target of targets) this.addRedaction(target, {}, true);
    yield* this.retrack();
    yield* this.handFollowed();
  });

  /**
   * A redaction's target as the page follows it: a selector string as {@link pageSelector} reads
   * it, checked against the page's own CSS parser. A selector the page cannot follow fails here,
   * since the box it left would be empty, or would miss what appears between steps.
   */
  private readonly followable = Effect.fnUntraced(
    { self: this },
    function* (
      target: Target,
      prefix = "",
    ): Effect.fn.Return<Target, TargetNotFound | BrowserError> {
      if (this.mode.native) return target;
      if (typeof target !== "string" || isHandle(target)) return target;
      const what = `${prefix}${JSON.stringify(target)}`;
      const sel = pageSelector(target);
      if (sel === null) {
        return yield* new TargetNotFound({
          message: `${what} is a Playwright selector, which the page cannot follow on its own: an element it matches that appears between steps would show until the next step. Redact a CSS selector, with or without css=, or a text (text=… or { text }); the page matches those from the frame an element appears in.`,
        });
      }
      if (typeof sel !== "string") return sel;
      const problem = yield* cssProblem(this.page, sel);
      if (problem)
        return yield* new TargetNotFound({
          message: `${what} is not a CSS selector the page can match: ${problem}`,
        });
      return sel;
    },
  );

  /** Add a redaction rule and log it. A point cannot be redacted; a rect is hidden where it is. */
  private addRedaction(target: Target, opts: RedactOptions, fromConfig = false): Followed {
    const id = `r${++this.followSeq.redact}`;
    const label = describe(target);
    const f: Followed = { id, label, kind: "redact", fromConfig };
    if (this.mode.native) {
      if (isIdTarget(target)) {
        f.nativeTarget = { id: target.id };
      } else if (isRoleTarget(target)) {
        f.nativeTarget = {
          role: target.role,
          ...(typeof target.name === "string" ? { name: target.name } : {}),
          ...(target.nth !== undefined ? { nth: target.nth - 1 } : {}),
        };
      } else if (typeof target === "string") {
        f.nativeTarget = target.startsWith("id=")
          ? { id: target.slice(3) }
          : target.startsWith("#")
            ? { id: target.slice(1) }
            : { id: target };
      }
      this.followed.set(id, f);
      this.log({
        type: "redact",
        t: this.now(),
        id,
        target: unsaid(target),
        style: opts.style,
        amount: opts.amount,
      });
      return f;
    }
    if (typeof target === "string" && !isHandle(target)) {
      // CSS, as `followable` left it: the page matches it, and Node hands in what Playwright finds too.
      f.rule = { id, css: target };
      f.locator = this.page.locator(`css=${target}`);
    } else if (isLocator(target)) {
      f.locator = target;
    } else if (isRoleTarget(target)) {
      const scope = target.within
        ? typeof target.within === "string"
          ? this.page.locator(target.within).first()
          : target.within
        : this.page;
      // Every match is hidden: a name on a list shows once per row. A string also hides a longer name that holds it, any case.
      const name =
        target.name instanceof RegExp || target.exact
          ? target.name
          : new RegExp(escapeRe(target.name), "i");
      f.locator = scope.getByRole(target.role as any, { name, exact: target.exact });
    } else if (isTextTarget(target)) {
      const text = target.text;
      f.rule = {
        id,
        text:
          text instanceof RegExp
            ? { source: text.source, flags: text.flags }
            : { value: text, exact: target.exact },
      };
      const scope = target.within
        ? typeof target.within === "string"
          ? this.page.locator(target.within).first()
          : target.within
        : this.page;
      f.locator = scope.getByText(
        text instanceof RegExp || target.exact ? text : new RegExp(escapeRe(text), "i"),
        { exact: target.exact },
      );
    }
    this.followed.set(id, f);
    this.log({
      type: "redact",
      t: this.now(),
      id,
      target: unsaid(target),
      style: opts.style,
      amount: opts.amount,
    });
    return f;
  }

  readonly redactEffect = Effect.fn("Session.redact")(
    { self: this },
    function* (given: Target, opts: RedactOptions = {}): Effect.fn.Return<void, Failure> {
      yield* this.armConfigRedactions();
      const target = yield* this.followable(given);
      if (
        typeof target === "object" &&
        !isLocator(target) &&
        !isIdTarget(target) &&
        !isRoleTarget(target) &&
        !isTextTarget(target)
      ) {
        const misnamed = notAPlace(target);
        if (misnamed) return yield* new TargetNotFound({ message: misnamed });
        if (!("width" in target))
          return yield* new TargetNotFound({
            message: `${describe(target)} is a point, which has nothing to hide. Pass a selector, { role, name }, { text } or a rect { x, y, width, height }.`,
          });
        // A rect stays where it is on screen: there is no element for it to follow.
        const t = target as Rect;
        const rect = { x: t.x, y: t.y, width: t.width, height: t.height };
        const id = `r${++this.followSeq.redact}`;
        this.followed.set(id, { id, label: describe(target), kind: "redact", rect });
        this.log({
          type: "redact",
          t: this.now(),
          id,
          target: unsaid(target),
          style: opts.style,
          amount: opts.amount,
        });
        this.log({ type: "track", t: this.now(), id, rects: [rect] });
        return yield* this.step("redact", unsaid(target));
      }
      if (
        this.mode.native &&
        (isIdTarget(target) ||
          isRoleTarget(target) ||
          isTextTarget(target) ||
          typeof target === "string")
      ) {
        const native = this.mode.native;
        const resolved = yield* resolveNativeElement(
          native,
          target,
          `redact ${describe(target)}`,
        ).pipe(Effect.option);
        const f = this.addRedaction(target, opts);
        if (resolved._tag === "Some") {
          const inv = yield* native.client
            .inventory(native.window.windowId, 2000)
            .pipe(Effect.option);
          f.nativeTarget =
            inv._tag === "Some"
              ? durableNativeSelector(resolved.value.node, inv.value.nodes)
              : resolved.value.target;
          f.lastRects = [resolved.value.rect];
          this.log({ type: "track", t: this.now(), id: f.id, rects: [resolved.value.rect] });
        } else {
          this.note(
            `nothing matching ${unsaid(target)} is on screen yet; redaction fails closed until it appears.`,
          );
        }
        yield* this.retrack();
        yield* this.step("redact", unsaid(target));
        return;
      }
      if (typeof target === "string" && isHandle(target)) {
        const loc = yield* this.toLocator(target);
        const f = this.addRedaction(loc, opts);
        f.label = target;
      } else this.addRedaction(target, opts);
      const id = `r${this.followSeq.redact}`;
      yield* this.retrack();
      yield* this.handFollowed();
      yield* this.measureFollowed([id]);
      const last = [...this.events].reverse().find((e) => e.type === "track" && e.id === id);
      if (!last || (last.type === "track" && !last.rects.length)) {
        this.note(
          `nothing matching ${unsaid(target)} is on screen yet; it is hidden from the frame it appears in.`,
        );
      }
      yield* this.step("redact", unsaid(target));
    },
    (effect, ...[target]) => asStep(effect, `redact ${describe(target)}`),
  );

  /**
   * Hide an element in the video from now on: every element a selector, `{ role, name }` or
   * `{ text }` matches, including ones that appear later, followed as they move. The page is
   * untouched, and the take's raw frames are not redacted; every video, GIF and sheet made from
   * them is. The look's `redact` sets the style.
   */
  async redact(target: Target, opts: RedactOptions = {}) {
    return this.runtime.runPromise(this.redactEffect(target, opts));
  }

  readonly unredactEffect = Effect.fn("Session.unredact")(
    { self: this },
    function* (target?: Target) {
      // Read as redact() read it, so unredact("css=.name") ends redact(".name").
      const read =
        typeof target === "string" && !isHandle(target) ? (pageSelector(target) ?? target) : target;
      const label = read === undefined ? undefined : describe(read);
      const ended = [...this.followed.values()].filter(
        (f) => f.kind === "redact" && (label === undefined ? !f.fromConfig : f.label === label),
      );
      if (!ended.length)
        this.note(
          target !== undefined
            ? `${unsaid(target)} was not redacted, so there was nothing to unredact.`
            : "nothing was redacted by s.redact(), so there was nothing to unredact.",
        );
      for (const f of ended) {
        this.followed.delete(f.id);
        this.log({ type: "unredact", t: this.now(), id: f.id });
        if (!this.mode.native) yield* dropRule(this.page, f.id);
      }
      if (this.mode.native) yield* this.retrack();
      else if (ended.some((f) => f.rule)) yield* this.retrack();
      yield* this.step("unredact", target === undefined ? undefined : unsaid(target));
    },
  );

  /**
   * Show again what `redact(target)` hid, from now on. With no target, everything `redact()`
   * hid; the config's `redact` targets stay hidden for the whole take.
   */
  async unredact(target?: Target) {
    return this.runtime.runPromise(this.unredactEffect(target));
  }

  readonly calloutEffect = Effect.fn("Session.callout")(
    { self: this },
    function* (
      target: Target,
      text: string,
      opts: CalloutOptions = {},
    ): Effect.fn.Return<void, Failure> {
      const id = `c${++this.followSeq.callout}`;
      const label = describe(target);
      const { loc, box: bounds } = yield* this.overlayTarget(target);
      let rect = bounds;
      const isElement =
        typeof target === "string" ||
        isLocator(target) ||
        isIdTarget(target) ||
        isRoleTarget(target) ||
        isTextTarget(target);
      const f: Followed = { id, label, kind: "callout" };
      if (this.mode.native && isElement && !isLocator(target)) {
        const native = this.mode.native;
        const resolved = yield* resolveNativeElement(native, target, `callout ${label}`).pipe(
          Effect.option,
        );
        if (resolved._tag === "Some") {
          const inv = yield* native.client
            .inventory(native.window.windowId, 2000)
            .pipe(Effect.option);
          f.nativeTarget =
            inv._tag === "Some"
              ? durableNativeSelector(resolved.value.node, inv.value.nodes)
              : resolved.value.target;
          f.lastRects = [rect];
        }
      } else if (loc) {
        const ink = yield* this.inkOf(loc);
        const box = yield* tryPage(() => loc.boundingBox()).pipe(
          Effect.catchTag("BrowserError", () => Effect.succeed(null)),
        );
        if (ink) rect = ink;
        // What is drawn sits at the same place in the box as the element moves.
        f.inset =
          ink && box
            ? { dx: ink.x - box.x, dy: ink.y - box.y, width: ink.width, height: ink.height }
            : null;
        f.locator = loc;
      }
      this.followed.set(id, f);
      this.log({
        type: "callout",
        t: this.now(),
        id,
        target: label,
        text,
        style: opts.style,
        side: opts.side,
      });
      this.log({
        type: "track",
        t: this.now(),
        id,
        rects: [{ x: rect.x, y: rect.y, width: rect.width, height: rect.height }],
      });
      if (f.nativeTarget) {
        yield* this.retrack();
      } else if (f.locator) {
        yield* this.retrack();
        yield* giveElements(this.page, id, f.locator, f.inset);
      }
      yield* this.waitVideo(opts.wait ?? 300, { quietMs: 0 });
      yield* this.step("callout", `${label} ${JSON.stringify(text)}`);
    },
    (effect, ...[target]) => asStep(effect, `callout ${describe(target)}`),
  );

  /**
   * Point at an element with a label, from now on, until `calloutOff()`. It follows the element as
   * the page scrolls, and goes when the element does. Several can be on at once.
   */
  async callout(target: Target, text: string, opts: CalloutOptions = {}) {
    return this.runtime.runPromise(this.calloutEffect(target, text, opts));
  }

  readonly calloutOffEffect = Effect.fn("Session.calloutOff")(
    { self: this },
    function* (target?: Target) {
      const label = target === undefined ? undefined : describe(target);
      const ended = [...this.followed.values()].filter(
        (f) => f.kind === "callout" && (label === undefined || f.label === label),
      );
      if (!ended.length)
        this.note(
          label
            ? `there was no callout on ${label} to take off.`
            : "there was no callout to take off.",
        );
      for (const f of ended) {
        this.followed.delete(f.id);
        this.log({ type: "calloutOff", t: this.now(), id: f.id });
        if (!this.mode.native) yield* dropRule(this.page, f.id);
      }
      if (this.mode.native) yield* this.retrack();
      yield* this.step("calloutOff", label);
    },
  );

  /** Take a callout away: the one on `target`, or every one. */
  async calloutOff(target?: Target) {
    return this.runtime.runPromise(this.calloutOffEffect(target));
  }

  readonly captionEffect = Effect.fn("Session.caption")(
    { self: this },
    function* (text: string | null, opts: { hold?: number } = {}) {
      this.log({ type: "caption", t: this.now(), text, hold: opts.hold });
      yield* this.step("caption", text ?? "(clear)");
    },
  );

  /**
   * Show a caption over the video. It stays until the next caption, or until it has been up long
   * enough to read (900 ms plus 320 ms a word, 1.8 to 8 s), or for `hold` ms. `null` clears it. The page is not
   * touched and the scenario does not wait: the following steps play under the caption.
   */
  async caption(text: string | null, opts: { hold?: number } = {}) {
    return this.runtime.runPromise(this.captionEffect(text, opts));
  }

  readonly sayEffect = Effect.fn("Session.say")({ self: this }, function* (text: string) {
    this.log({ type: "say", t: this.now(), text });
    yield* this.step("say", text);
  });

  /**
   * A line for the voiceover to speak from here, with no caption on screen. The voiceover speaks
   * captions too, so this is for narration that is not shown. It is silent unless the look turns
   * `voiceover` on, and like a caption it does not wait: the video holds still at render time if
   * the line needs longer than the steps after it leave.
   */
  async say(text: string) {
    return this.runtime.runPromise(this.sayEffect(text));
  }

  readonly soundEffect = Effect.fn("Session.sound")(
    { self: this },
    function* (file: string, opts: { volume?: number } = {}) {
      this.log({ type: "sound", t: this.now(), file: resolvePath(file), volume: opts.volume });
      yield* this.step("sound", file);
    },
  );

  /** Play a sound file (a click, a chime, a voiceover line) from this moment in the video. */
  async sound(file: string, opts: { volume?: number } = {}) {
    return this.runtime.runPromise(this.soundEffect(file, opts));
  }

  readonly markEffect = Effect.fn("Session.mark")({ self: this }, function* (name: string) {
    yield* this.step("mark", name);
  });

  /** Add a named marker; shows up in dry-run sheets and the event log. */
  async mark(name: string) {
    return this.runtime.runPromise(this.markEffect(name));
  }

  readonly checkpointEffect = Effect.fn("Session.checkpoint")(
    { self: this },
    function* (name: string, opts?: CheckpointOptions) {
      yield* this.step("checkpoint", name);
      if (this.hooks.checkpoint) {
        yield* Effect.tryPromise({
          try: () => this.hooks.checkpoint!(name, this.stepCount, opts),
          catch: (cause) =>
            cause instanceof StepError
              ? cause
              : new StepError({
                  step: `checkpoint ${name}`,
                  message: cause instanceof Error ? cause.message : String(cause),
                  cause,
                }),
        });
      }
    },
  );

  /**
   * Mark a reusable checkpoint for `record --from-step <name|index>`. During recording, the
   * runner caches URL, storageState, cursor/overlay state, and prefix hash under
   * `<take>/.capture-cache/`.
   */
  async checkpoint(name: string, opts?: CheckpointOptions) {
    return this.runtime.runPromise(this.checkpointEffect(name, opts));
  }

  // ----------------------------------------------------------------------
  // Discovery
  // ----------------------------------------------------------------------

  readonly findEffect = (target: RoleTarget): Effect.Effect<Match[], BrowserError> =>
    this.mode.native
      ? findNativeRoleTargets(this.mode.native, target)
      : findAllRoleTargetsEffect(this.page, target);

  /**
   * List every element matching a role+name target (a RegExp name matches a group).
   * Use this to survey a page and choose an address, instead of guessing selectors.
   */
  async find(target: RoleTarget): Promise<Match[]> {
    return this.runtime.runPromise(this.findEffect(target));
  }

  /** Convenience alias for `find({ role, name })`. */
  async findAll(
    role: string,
    name: string | RegExp,
    opts: { within?: string | Locator } = {},
  ): Promise<Match[]> {
    return this.runtime.runPromise(this.findEffect({ role, name, ...opts }));
  }

  readonly inventoryEffect = Effect.fn("Session.inventory")(
    { self: this },
    function* (opts: { scroll?: boolean } = {}) {
      if (this.mode.native) {
        return yield* nativeInventoryPage(this.mode.native, this.config.explore?.max ?? 500);
      }
      const { collectInventory } = yield* Effect.promise(() => import("../inventory.js"));
      return (yield* tryPage(() =>
        this.page.evaluate(collectInventory, {
          max: this.config.explore?.max ?? 250,
          scroll: opts.scroll ?? false,
        }),
      )) as InventoryPage;
    },
  );

  /**
   * Refresh the inventory for the current page and return it. Lets a scenario inspect
   * what is on screen mid-run instead of relying on a stale index.
   */
  async inventory(opts: { scroll?: boolean } = {}): Promise<InventoryPage> {
    return this.runtime.runPromise(this.inventoryEffect(opts));
  }

  /** Handles from the index for the current page, as `handle -> address` pairs. */
  handles(): { handle: string; role: string; name: string; nth: number }[] {
    if (this.mode.native) return [];
    const index = this.loadIndex();
    if (!index) return [];
    const page = index.pages.find((p) => samePage(p.url, this.page.url()));
    return (page?.elements ?? []).map((e) => ({
      handle: e.handle,
      role: e.role,
      name: e.name,
      nth: e.nth,
    }));
  }
}

/**
 * Resolve a named target, waiting for it to appear the way Playwright's own actions do.
 * A page that is still rendering (skeletons, a filter bar that hydrates late) gets until
 * `timeout`, looking again every 250 ms; only a target that never shows up is an error.
 * Ambiguity is not waited on: more matches will not make it less ambiguous.
 */
export const untilPresent = <A, E extends { readonly _tag: string }>(
  resolve: Effect.Effect<A, E>,
  timeout: number,
): Effect.Effect<A, E> =>
  Effect.flatMap(Clock.currentTimeMillis, (start) => {
    const deadline = start + timeout;
    return Effect.retry(resolve, {
      schedule: Schedule.spaced(250).pipe(Schedule.while(({ now }) => now < deadline)),
      while: (e) => e._tag === "TargetNotFound",
    });
  });

/** Runs inside the page. How many interactive elements and headings are drawn. */
const countInteractive = () => {
  let n = 0;
  for (const el of document.querySelectorAll(
    "a[href], button, input, select, textarea, [role], summary, h1, h2, h3",
  )) {
    const r = el.getBoundingClientRect();
    if (r.width >= 1 && r.height >= 1) n++;
  }
  return n;
};

function isLocator(v: unknown): v is Locator {
  return Predicate.isObject(v) && Predicate.isFunction(v.boundingBox);
}

const isCoord = (v: unknown) => typeof v === "number" || (typeof v === "string" && v.trim() !== "");

/**
 * Why an object that is neither an element nor a point can't be aimed at, or undefined when it
 * is a point or a rect. A role target without its name lands here: with no name it isn't one.
 */
function notAPlace(t: object): string | undefined {
  const o = t as Record<string, unknown>;
  const rect = !("width" in o) || (typeof o.width === "number" && typeof o.height === "number");
  if (isCoord(o.x) && isCoord(o.y) && rect) return undefined;
  if (typeof o.role === "string")
    return `{ role: "${o.role}" } has no name, so there is nothing to find it by. Add the name the view shows ({ role: "${o.role}", name: "…" }), or use a CSS selector for an element without one.`;
  return `Cannot aim at ${JSON.stringify(t)}: pass a selector, { role, name }, { text }, a point { x, y } or a rect { x, y, width, height }.`;
}

function resolveCoord(v: number | string, size: number): number {
  if (typeof v === "number") return v;
  const s = v.trim();
  if (s.endsWith("%")) return (parseFloat(s) / 100) * size;
  return parseFloat(s);
}

/** Runs inside the page. Whether keys typed now land in something editable, and what has focus if not. */
const focusedEditable = () => {
  let el: Element | null = document.activeElement;
  for (;;) {
    if (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    else if (el?.tagName === "IFRAME") {
      // A cross-origin frame (a payment field) cannot be read, so it is not known to be wrong.
      const inner = (el as HTMLIFrameElement).contentDocument;
      if (!inner) return { editable: true, what: "iframe" };
      if (!inner.activeElement || inner.activeElement === inner.body) break;
      el = inner.activeElement;
    } else break;
  }
  if (!el || el === document.body || el === document.documentElement)
    return { editable: false, what: "nothing" };
  const tag = el.tagName.toLowerCase();
  const type = (el as HTMLInputElement).type;
  const editable =
    tag === "textarea" ||
    tag === "select" ||
    (tag === "input" &&
      !/^(button|submit|reset|checkbox|radio|file|image|range|color)$/.test(type)) ||
    (el as HTMLElement).isContentEditable ||
    /^(textbox|searchbox|combobox|spinbutton)$/.test(el.getAttribute("role") ?? "");
  const label = (el.getAttribute("aria-label") ?? (el.textContent ?? "").trim()).slice(0, 40);
  return { editable, what: `${tag}${label ? ` "${label}"` : ""}` };
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A zoom below this scale reads as a wobble, not a zoom. */
const MIN_USEFUL_ZOOM = 1.15;

/**
 * Runs inside the page. The part of an element that is actually drawn: its text, images, controls
 * and painted boxes, clipped to the element. Falls back to the element's own box when it holds none.
 */
export const inkRect = (el: Element) => {
  const box = el.getBoundingClientRect();
  // A box is seen whole, padding included, when it paints a background, a shadow or a border all
  // the way round, as a card or a badge does. A row's divider or an accent bar is a line by the
  // text, and a wrapper that paints nothing is as wide as its column: neither reads as a box.
  // Chromium writes a fully transparent colour as rgba(…, 0), or in the newer spaces as oklch(… / 0).
  const clear = (color: string) => color === "transparent" || /^rgba\(.*, 0\)$|\/ 0\)$/.test(color);
  const painted = (e: Element) => {
    const cs = getComputedStyle(e);
    if (cs.backgroundImage !== "none" || !clear(cs.backgroundColor) || cs.boxShadow !== "none")
      return true;
    return ["top", "right", "bottom", "left"].every(
      (side) =>
        parseFloat(cs.getPropertyValue(`border-${side}-width`)) > 0 &&
        !/^(none|hidden)$/.test(cs.getPropertyValue(`border-${side}-style`)) &&
        !clear(cs.getPropertyValue(`border-${side}-color`)),
    );
  };
  const control =
    /^(A|BUTTON|INPUT|SELECT|TEXTAREA|SUMMARY|IMG|VIDEO|CANVAS)$/.test(el.tagName) ||
    /^(button|link|tab|menuitem|switch|checkbox|radio|option|textbox|searchbox|combobox|slider)$/.test(
      el.getAttribute("role") ?? "",
    );
  if (control || painted(el)) return { x: box.x, y: box.y, width: box.width, height: box.height };
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  const add = (r: DOMRect) => {
    if (r.width < 1 || r.height < 1) return;
    const a = Math.max(r.left, box.left),
      b = Math.max(r.top, box.top);
    const c = Math.min(r.right, box.right),
      d = Math.min(r.bottom, box.bottom);
    if (c <= a || d <= b) return;
    x0 = Math.min(x0, a);
    y0 = Math.min(y0, b);
    x1 = Math.max(x1, c);
    y1 = Math.max(y1, d);
  };
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  const range = document.createRange();
  let n = 0;
  for (
    let node: Node | null = walker.currentNode;
    node && n < 3000;
    node = walker.nextNode(), n++
  ) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (!node.textContent?.trim()) continue;
      range.selectNodeContents(node);
      for (const r of Array.from(range.getClientRects())) add(r);
    } else if (node !== el) {
      const child = node as Element;
      // A card inside a group is drawn edge to edge, not only where its text is. One faded out or
      // hidden, such as a spinner that is not spinning, is not seen.
      const seen =
        painted(child) &&
        child.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      if (
        seen ||
        /^(IMG|SVG|VIDEO|CANVAS|INPUT|SELECT|TEXTAREA|BUTTON|PICTURE)$/i.test(child.tagName)
      ) {
        add(child.getBoundingClientRect());
      }
    }
  }
  if (!Number.isFinite(x0)) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
};

/**
 * A redaction's target as the take's log, sheets and timeline name it: a text or name it hides is
 * not written out, since that is the private data itself. A selector names a kind of element.
 */
function unsaid(t: Target): string {
  if (isTextTarget(t)) return "text=•••";
  if (isRoleTarget(t)) return `role=${t.role} name=•••`;
  return describe(t);
}

export function describe(t: Target | null): string {
  if (t === null) return "focused";
  if (typeof t === "string") return t;
  if (isLocator(t)) return t.toString();
  if (isIdTarget(t)) return `id=${JSON.stringify(t.id)}`;
  if (isRoleTarget(t))
    return `role=${t.role} name="${t.name}"${t.nth ? ` nth=${t.nth}` : ""}${t.near ? ` near="${t.near}"` : ""}`;
  if (isTextTarget(t))
    return `text=${t.text instanceof RegExp ? t.text : JSON.stringify(t.text)}${t.nth ? ` nth=${t.nth}` : ""}`;
  if (notAPlace(t)) return JSON.stringify(t);
  if ("width" in t) return `rect(${t.x},${t.y},${t.width}x${t.height})`;
  return `point(${t.x},${t.y})`;
}

/** Sample an easing into 64 points so it can be shipped into the page. */
function easingTable(ease: (t: number) => number): number[] {
  return Array.from({ length: 65 }, (_, i) => ease(i / 64));
}

// Runs inside the page. Animates scrollTop/Left of a container with an eased curve.
const animateScroll = ({
  el,
  dx,
  dy,
  duration,
  table,
}: {
  el: Element | null;
  dx: number;
  dy: number;
  duration: number;
  table: number[];
}) =>
  new Promise<void>((resolve) => {
    const target: any = el ?? document.scrollingElement ?? document.documentElement;
    const x0 = target.scrollLeft,
      y0 = target.scrollTop;
    const ease = (t: number) => {
      const i = Math.min(63, Math.floor(t * 64));
      const f = t * 64 - i;
      return table[i] + (table[i + 1] - table[i]) * f;
    };
    if (duration <= 0) {
      target.scrollTo({ left: x0 + dx, top: y0 + dy, behavior: "instant" });
      return resolve();
    }
    const start = performance.now();
    const tick = (now: number) => {
      const t = Math.max(0, Math.min(1, (now - start) / duration));
      const e = ease(t);
      target.scrollTo({ left: x0 + dx * e, top: y0 + dy * e, behavior: "instant" });
      if (t < 1) requestAnimationFrame(tick);
      else resolve();
    };
    requestAnimationFrame(tick);
  });

// Runs inside the page. Finds the element's scroll container and eases it so the element lands at `block`.
const scrollElementIntoView = (
  el: Element,
  {
    block,
    margin,
    duration,
    table,
  }: { block: "start" | "center" | "end"; margin: number; duration: number; table: number[] },
) =>
  new Promise<number>((resolve) => {
    let container: any = el.parentElement;
    while (container && container !== document.body) {
      const cs = getComputedStyle(container);
      if (/(auto|scroll)/.test(cs.overflowY) && container.scrollHeight > container.clientHeight + 1)
        break;
      container = container.parentElement;
    }
    const isDoc = !container || container === document.body;
    const scroller: any = isDoc
      ? (document.scrollingElement ?? document.documentElement)
      : container;
    const r = el.getBoundingClientRect();
    const cr = isDoc ? { top: 0, height: window.innerHeight } : container.getBoundingClientRect();
    let desiredTop: number;
    if (block === "start") desiredTop = cr.top + margin;
    else if (block === "end") desiredTop = cr.top + cr.height - r.height - margin;
    else desiredTop = cr.top + (cr.height - r.height) / 2;
    const maxTop = scroller.scrollHeight - scroller.clientHeight;
    const y0 = scroller.scrollTop;
    const dy = Math.round(Math.max(-y0, Math.min(maxTop - y0, r.top - desiredTop)));
    const ease = (t: number) => {
      const i = Math.min(63, Math.floor(t * 64));
      const f = t * 64 - i;
      return table[i] + (table[i + 1] - table[i]) * f;
    };
    if (duration <= 0 || dy === 0) {
      scroller.scrollTo({ top: y0 + dy, behavior: "instant" });
      return resolve(dy);
    }
    const start = performance.now();
    const tick = (now: number) => {
      const t = Math.max(0, Math.min(1, (now - start) / duration));
      scroller.scrollTo({ top: y0 + dy * ease(t), behavior: "instant" });
      if (t < 1) requestAnimationFrame(tick);
      else resolve(dy);
    };
    requestAnimationFrame(tick);
  });

const rows = ["qwertyuiop", "asdfghjkl", "zxcvbnm"];
function neighbour(ch: string, rng: () => number): string {
  const lower = ch.toLowerCase();
  for (const row of rows) {
    const i = row.indexOf(lower);
    if (i >= 0) {
      const opts = [row[i - 1], row[i + 1]].filter(Boolean) as string[];
      const pick = opts[Math.floor(rng() * opts.length)];
      return ch === lower ? pick : pick.toUpperCase();
    }
  }
  return ch;
}
