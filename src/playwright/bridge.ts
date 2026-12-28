/**
 * Playwright E2E bridge: `withScreenplay(page, opts?)`.
 *
 * Wraps an externally owned Playwright `Page` (from `@playwright/test` or Vitest Browser Mode) so
 * standard Playwright calls (`click`, `dblclick`, `fill`, `type`, `press`, `hover`, `check`,
 * `uncheck`, `selectOption`, `goto`) synthesize smooth Bezier cursor paths (`src/motion.ts`),
 * realistic typing cadence, settle pauses, and native `RecordingManifest` events while writing a
 * complete, render-ready take directory (`manifest.json`, `frames/`, `layout.jsonl`).
 *
 * Opt-in via `SCREENPLAY_RECORD=1` (or `opts.enabled: true` / `opts.record: true`) so normal
 * Playwright CI runs stay full-speed with zero proxy overhead.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Locator, Page } from "playwright";
import { Effect, Exit, Scope } from "effect";
import { resolveConfig, resolveCursorSpeed, withLogoFrom, withThemeFontFrom } from "../config.js";
import { renderRecording, type RenderOptions, type RenderResult } from "../compositor/render.js";
import { recordingSegments } from "../compositor/plan.js";
import { LAYOUT_FILE } from "../layout-log.js";
import { clamp, curvedPath, mulberry32, resolveEasing } from "../motion.js";
import { applyClean } from "../runner/clean.js";
import { screencast } from "../runner/capture.js";
import { layoutWriter, leavesPageAsItWas } from "../runner/layout-writer.js";
import { watchLoading, type LoadingLog } from "../runner/loading.js";
import { Session, type SessionHooks, type Target } from "../runner/session.js";
import type {
  CleanConfig,
  Easing,
  Point,
  RecordedEvent,
  RecordingManifest,
  ScenarioConfig,
  UserScenarioConfig,
} from "../types.js";
import {
  attachDemoToPage,
  demo,
  detachDemoFromPage,
  restoreActiveDemo,
  runWithDemo,
  setActiveDemo,
  type DemoController,
  type DemoHelper,
} from "./demo.js";

/** MIME type used when attaching take metadata to Playwright `TestInfo`. */
export const SCREENPLAY_TAKE_CONTENT_TYPE = "application/vnd.screenplay.take+json";
export const SCREENPLAY_TAKE_ATTACHMENT = "screenplay-take";

/** Minimal structural subset of Playwright's `TestInfo` so `@playwright/test` stays optional. */
export interface TestInfoLike {
  title?: string;
  titlePath?: ReadonlyArray<string>;
  attach?: (
    name: string,
    options: { body: Buffer | string; contentType?: string },
  ) => Promise<void>;
}

/** Recorded take summary registered for `ScreenplayReporter`. */
export interface BridgeTakeRecord {
  name: string;
  title?: string;
  outDir: string;
  manifestPath: string;
  durationMs: number;
  frames: number;
  createdAt: string;
}

const recordedTakes: BridgeTakeRecord[] = [];

/** Takes recorded by `withScreenplay` in the current Node process. */
export function getRecordedTakes(): ReadonlyArray<BridgeTakeRecord> {
  return [...recordedTakes];
}

/** Clear the in-process recorded take registry. */
export function clearRecordedTakes(): void {
  recordedTakes.length = 0;
}

/** Check whether screenplay recording is opted in via options or `SCREENPLAY_RECORD`. */
export function isScreenplayRecordEnabled(
  opts?: Pick<WithScreenplayOptions, "enabled" | "record">,
): boolean {
  if (opts?.enabled !== undefined) return opts.enabled;
  if (opts?.record !== undefined) return opts.record;
  const env = process.env.SCREENPLAY_RECORD;
  return env === "1" || env === "true";
}

export interface WithScreenplayOptions {
  /** Take name used for the default output directory and reporter summary. */
  name?: string;
  /** Output directory for `manifest.json`, `frames/`, and `layout.jsonl`. */
  outDir?: string;
  /** Explicit override for `SCREENPLAY_RECORD=1` gating. */
  enabled?: boolean;
  /** Alias for `enabled`. */
  record?: boolean;
  /** Start recording immediately. Default true; set false to wait for `demo.recordFromHere()`. */
  autoStart?: boolean;
  /** Scenario configuration overrides (output size, cursor, zoom, motion, capture, etc.). */
  config?: UserScenarioConfig;
  /** Apply `applyClean` hygiene (hide dev tools/cookie banners, stop caret blink, optional clock). */
  clean?: boolean | CleanConfig;
  /** Render the take inside `stop()` using `renderRecording()`. */
  render?: boolean | Partial<RenderOptions>;
  /** Optional Playwright `TestInfo` for automatic attachment to `ScreenplayReporter`. */
  testInfo?: TestInfoLike;
  /** Register completed take metadata for `ScreenplayReporter`. Default true. */
  register?: boolean;
  /** Logger callback. */
  log?: (msg: string) => void;
}

export interface ScreenplayStopResult {
  recorded: boolean;
  outDir?: string;
  manifestPath?: string;
  manifest?: RecordingManifest;
  renderResult?: RenderResult;
}

export interface ScreenplayHandle extends AsyncDisposable {
  /** True when recording is active; false when gated off by `SCREENPLAY_RECORD`. */
  readonly recording: boolean;
  /** Wrapped Playwright `Page` (identical unwrapped `page` when recording is off). */
  readonly page: Page;
  /** Active `Session` instance when recording is on. */
  readonly session?: Session;
  /** Scoped `@demo` helpers (same surface as the module-level `demo` export). */
  readonly demo: DemoHelper;
  /** Output directory when recording is on. */
  readonly outDir?: string;
  /** Run `fn` with this take's `@demo` helpers isolated via `AsyncLocalStorage`. */
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Start recording (useful when `autoStart: false`). */
  start(): Promise<void>;
  /** Finalize capture, write `manifest.json` (and optionally render). Idempotent. */
  stop(): Promise<ScreenplayStopResult>;
}

const RAW_TARGET = Symbol("screenplay.rawTarget");

function unwrapTarget<T>(value: T): T {
  if (value && typeof value === "object" && RAW_TARGET in value) {
    return (value as Record<symbol, T>)[RAW_TARGET]!;
  }
  return value;
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "playwright-take"
  );
}

// ---------------------------------------------------------------------------
// Pure event synthesis helpers (shared logic & directly unit-testable)
// ---------------------------------------------------------------------------

/** Synthesize smooth quadratic Bezier `mouse` events from `from` to `to` using `src/motion.ts`. */
export function synthesizeCursorEvents(
  from: Point,
  to: Point,
  opts: {
    startT?: number;
    duration?: number;
    easing?: Easing;
    speed?: ScenarioConfig["motion"]["cursorSpeed"];
    minDuration?: number;
    maxDuration?: number;
    fps?: number;
  } = {},
): Array<Extract<RecordedEvent, { type: "mouse" }>> {
  const startT = opts.startT ?? 0;
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  if (dist < 0.5) return [{ type: "mouse", t: startT, x: to.x, y: to.y }];

  const duration =
    opts.duration ??
    clamp(
      dist / resolveCursorSpeed(opts.speed ?? "normal"),
      opts.minDuration ?? 250,
      opts.maxDuration ?? 1200,
    );
  const ease = resolveEasing(opts.easing ?? "smooth");
  const path = curvedPath(from, to);
  const interval = 1000 / (opts.fps ?? 60);
  const events: Array<Extract<RecordedEvent, { type: "mouse" }>> = [];
  for (let elapsed = 0; elapsed < duration; elapsed += interval) {
    const p = path(ease(elapsed / duration));
    events.push({ type: "mouse", t: Math.round(startT + elapsed), x: p.x, y: p.y });
  }
  events.push({ type: "mouse", t: Math.round(startT + duration), x: to.x, y: to.y });
  return events;
}

/** Synthesize `key` events for `text` with deterministic human typing cadence. */
export function synthesizeTypingEvents(
  text: string,
  opts: {
    startT?: number;
    x?: number;
    y?: number;
    wpm?: number;
    jitter?: number;
    seed?: number;
    hidden?: boolean;
  } = {},
): Array<Extract<RecordedEvent, { type: "key" }>> {
  const wpm = opts.wpm ?? 220;
  const jitter = opts.jitter ?? 0.35;
  const base = 60_000 / (wpm * 5);
  const rng = mulberry32(opts.seed ?? 1337);
  const hidden = opts.hidden ?? false;
  let t = opts.startT ?? 0;
  const events: Array<Extract<RecordedEvent, { type: "key" }>> = [];

  for (const ch of Array.from(text)) {
    events.push({
      type: "key",
      t: Math.round(t),
      key: hidden ? "•" : ch,
      x: opts.x ?? 0,
      y: opts.y ?? 0,
      source: "type",
      ...(hidden ? { show: false } : {}),
    });
    let delay = base * (1 + (rng() * 2 - 1) * jitter);
    if (ch === " " || ch === "." || ch === ",") delay *= 1.6;
    t += delay;
  }
  return events;
}

// ---------------------------------------------------------------------------
// Proxy event recorder (pure abstraction for both real Session & unit tests)
// ---------------------------------------------------------------------------

/** Target actions a recording proxy intercepts on `Page` and `Locator`. */
export interface ProxyRecorder {
  goto(
    url: string,
    opts?: Record<string, unknown>,
    rawGoto?: () => Promise<unknown>,
  ): Promise<unknown>;
  click(
    target: Target,
    opts?: Record<string, unknown>,
    rawClick?: () => Promise<unknown>,
  ): Promise<void>;
  dblclick(
    target: Target,
    opts?: Record<string, unknown>,
    rawDblClick?: () => Promise<unknown>,
  ): Promise<void>;
  hover(
    target: Target,
    opts?: Record<string, unknown>,
    rawHover?: () => Promise<unknown>,
  ): Promise<void>;
  fill(
    target: Target,
    value: string,
    opts?: Record<string, unknown>,
    rawFill?: () => Promise<unknown>,
  ): Promise<void>;
  type(
    target: Target,
    text: string,
    opts?: Record<string, unknown>,
    rawType?: () => Promise<unknown>,
  ): Promise<void>;
  press(
    target: Target | null,
    key: string,
    opts?: Record<string, unknown>,
    rawPress?: () => Promise<unknown>,
  ): Promise<void>;
  check(
    target: Target,
    opts?: Record<string, unknown>,
    rawCheck?: () => Promise<unknown>,
  ): Promise<void>;
  uncheck(
    target: Target,
    opts?: Record<string, unknown>,
    rawUncheck?: () => Promise<unknown>,
  ): Promise<void>;
  selectOption(
    target: Target,
    values: unknown,
    opts?: Record<string, unknown>,
    rawSelect?: () => Promise<string[]>,
  ): Promise<string[]>;
}

const LOCATOR_CHAIN_METHODS = new Set([
  "locator",
  "getByRole",
  "getByText",
  "getByLabel",
  "getByPlaceholder",
  "getByTestId",
  "getByTitle",
  "getByAltText",
  "first",
  "last",
  "nth",
  "filter",
  "and",
  "or",
]);

function wrapLocator<L extends object>(raw: L, recorder: ProxyRecorder): L {
  return new Proxy(raw, {
    get(target, prop, receiver) {
      if (prop === RAW_TARGET) return raw;
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;

      if (prop === "click") {
        return (opts?: Record<string, unknown>) =>
          recorder.click(raw as unknown as Target, opts, () => value.call(raw, opts));
      }
      if (prop === "dblclick") {
        return (opts?: Record<string, unknown>) =>
          recorder.dblclick(raw as unknown as Target, opts, () => value.call(raw, opts));
      }
      if (prop === "hover") {
        return (opts?: Record<string, unknown>) =>
          recorder.hover(raw as unknown as Target, opts, () => value.call(raw, opts));
      }
      if (prop === "fill") {
        return (val: string, opts?: Record<string, unknown>) =>
          recorder.fill(raw as unknown as Target, val, opts, () => value.call(raw, val, opts));
      }
      if (prop === "type") {
        return (text: string, opts?: Record<string, unknown>) =>
          recorder.type(raw as unknown as Target, text, opts, () => value.call(raw, text, opts));
      }
      if (prop === "press") {
        return (key: string, opts?: Record<string, unknown>) =>
          recorder.press(raw as unknown as Target, key, opts, () => value.call(raw, key, opts));
      }
      if (prop === "check") {
        return (opts?: Record<string, unknown>) =>
          recorder.check(raw as unknown as Target, opts, () => value.call(raw, opts));
      }
      if (prop === "uncheck") {
        return (opts?: Record<string, unknown>) =>
          recorder.uncheck(raw as unknown as Target, opts, () => value.call(raw, opts));
      }
      if (prop === "selectOption") {
        return (values: unknown, opts?: Record<string, unknown>) =>
          recorder.selectOption(raw as unknown as Target, values, opts, () =>
            value.call(raw, values, opts),
          );
      }
      if (typeof prop === "string" && LOCATOR_CHAIN_METHODS.has(prop)) {
        return (...args: unknown[]) => {
          const next = value.apply(
            raw,
            args.map((a) => unwrapTarget(a)),
          );
          return next && typeof next === "object" ? wrapLocator(next, recorder) : next;
        };
      }
      return value.bind(raw);
    },
  });
}

/** Create a recording `Proxy` around a Playwright `Page` (or compatible test double). */
export function createRecordingProxy<P extends object>(raw: P, recorder: ProxyRecorder): P {
  return new Proxy(raw, {
    get(target, prop, receiver) {
      if (prop === RAW_TARGET) return raw;
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;

      if (prop === "goto") {
        return (url: string, opts?: Record<string, unknown>) =>
          recorder.goto(url, opts, () => value.call(raw, url, opts));
      }
      if (prop === "click") {
        return (selector: string, opts?: Record<string, unknown>) =>
          recorder.click(selector, opts, () => value.call(raw, selector, opts));
      }
      if (prop === "dblclick") {
        return (selector: string, opts?: Record<string, unknown>) =>
          recorder.dblclick(selector, opts, () => value.call(raw, selector, opts));
      }
      if (prop === "hover") {
        return (selector: string, opts?: Record<string, unknown>) =>
          recorder.hover(selector, opts, () => value.call(raw, selector, opts));
      }
      if (prop === "fill") {
        return (selector: string, val: string, opts?: Record<string, unknown>) =>
          recorder.fill(selector, val, opts, () => value.call(raw, selector, val, opts));
      }
      if (prop === "type") {
        return (selector: string, text: string, opts?: Record<string, unknown>) =>
          recorder.type(selector, text, opts, () => value.call(raw, selector, text, opts));
      }
      if (prop === "press") {
        return (selector: string, key: string, opts?: Record<string, unknown>) =>
          recorder.press(selector, key, opts, () => value.call(raw, selector, key, opts));
      }
      if (prop === "check") {
        return (selector: string, opts?: Record<string, unknown>) =>
          recorder.check(selector, opts, () => value.call(raw, selector, opts));
      }
      if (prop === "uncheck") {
        return (selector: string, opts?: Record<string, unknown>) =>
          recorder.uncheck(selector, opts, () => value.call(raw, selector, opts));
      }
      if (prop === "selectOption") {
        return (selector: string, values: unknown, opts?: Record<string, unknown>) =>
          recorder.selectOption(selector, values, opts, () =>
            value.call(raw, selector, values, opts),
          );
      }
      if (typeof prop === "string" && LOCATOR_CHAIN_METHODS.has(prop)) {
        return (...args: unknown[]) => {
          const next = value.apply(
            raw,
            args.map((a) => unwrapTarget(a)),
          );
          return next && typeof next === "object" ? wrapLocator(next, recorder) : next;
        };
      }
      return value.bind(raw);
    },
  });
}

// ---------------------------------------------------------------------------
// Real Session-backed recorder
// ---------------------------------------------------------------------------

function buttonOf(opts?: Record<string, unknown>): "left" | "right" | "middle" {
  const b = opts?.button;
  if (b === "right" || b === "middle") return b;
  return "left";
}

function asLocator(page: Page, target: Target): Locator | null {
  if (typeof target === "string") return page.locator(target);
  if (target && typeof target === "object" && "boundingBox" in target) {
    return target as Locator;
  }
  return null;
}

function asSelectOption(
  values: unknown,
): string | { label: string } | { value: string } | { index: number } | undefined {
  if (typeof values === "string") return values;
  if (values && typeof values === "object" && !Array.isArray(values)) {
    const obj = values as Record<string, unknown>;
    if (typeof obj.label === "string") return { label: obj.label };
    if (typeof obj.value === "string") return { value: obj.value };
    if (typeof obj.index === "number") return { index: obj.index };
  }
  return undefined;
}

function createSessionRecorder(
  page: Page,
  session: Session,
  now: () => number,
  logStep: (name: string, detail?: string) => void,
): ProxyRecorder {
  const pushUrl = (url: string) => {
    if (!url || url === "about:blank") return;
    session.events.push({ type: "url", t: now(), url });
  };

  return {
    async goto(url, opts, rawGoto) {
      const waitUntil =
        opts?.waitUntil === "load" ||
        opts?.waitUntil === "domcontentloaded" ||
        opts?.waitUntil === "networkidle" ||
        opts?.waitUntil === "commit"
          ? opts.waitUntil
          : undefined;
      if (rawGoto && opts && ("timeout" in opts || "referer" in opts)) {
        const res = await rawGoto();
        pushUrl(page.url() || url);
        session.events.push({ type: "step", t: now(), name: "goto", detail: url });
        logStep("goto", url);
        return res;
      }
      await session.goto(url, { waitUntil });
      return null;
    },

    async click(target, opts, rawClick) {
      if (opts?.force && rawClick) {
        await rawClick();
        const button = buttonOf(opts);
        const pos = session.cursorPosition;
        session.events.push({ type: "mousedown", t: now(), x: pos.x, y: pos.y, button });
        session.events.push({ type: "mouseup", t: now(), x: pos.x, y: pos.y, button });
        session.events.push({ type: "step", t: now(), name: "click", detail: String(target) });
        logStep("click", String(target));
        return;
      }
      await session.click(unwrapTarget(target), {
        button: buttonOf(opts),
        clickCount: typeof opts?.clickCount === "number" ? opts.clickCount : 1,
      });
    },

    async dblclick(target, opts) {
      await session.dblclick(unwrapTarget(target), { button: buttonOf(opts) });
    },

    async hover(target) {
      await session.hover(unwrapTarget(target));
    },

    async fill(target, value) {
      const cleanTarget = unwrapTarget(target);
      const loc = asLocator(page, cleanTarget);
      if (value === "") {
        await session.click(cleanTarget, { settle: 60 });
        if (loc) await loc.fill("");
        session.events.push({ type: "step", t: now(), name: "fill", detail: "" });
        logStep("fill", "");
        return;
      }
      await session.click(cleanTarget, { settle: 60 });
      if (loc) {
        const current = await loc.inputValue().catch(() => "");
        if (current) await loc.fill("");
      }
      await session.type(cleanTarget, value, { click: false, settle: 150 });
    },

    async type(target, text) {
      await session.type(unwrapTarget(target), text);
    },

    async press(target, key) {
      if (target) {
        const loc = asLocator(page, unwrapTarget(target));
        if (loc) {
          await session.click(unwrapTarget(target), { settle: 40 });
        }
      }
      await session.press(key);
    },

    async check(target, opts, rawCheck) {
      const cleanTarget = unwrapTarget(target);
      const loc = asLocator(page, cleanTarget);
      if (loc && !opts?.force) {
        const already = await loc.isChecked().catch(() => false);
        if (already) {
          await session.hover(cleanTarget);
          return;
        }
        await session.click(cleanTarget, { settle: 120 });
        return;
      }
      if (rawCheck) await rawCheck();
      await session.hover(cleanTarget);
      const pos = session.cursorPosition;
      session.events.push({ type: "mousedown", t: now(), x: pos.x, y: pos.y, button: "left" });
      session.events.push({ type: "mouseup", t: now(), x: pos.x, y: pos.y, button: "left" });
      session.events.push({ type: "step", t: now(), name: "check" });
      logStep("check");
    },

    async uncheck(target, opts, rawUncheck) {
      const cleanTarget = unwrapTarget(target);
      const loc = asLocator(page, cleanTarget);
      if (loc && !opts?.force) {
        const already = await loc.isChecked().catch(() => true);
        if (!already) {
          await session.hover(cleanTarget);
          return;
        }
        await session.click(cleanTarget, { settle: 120 });
        return;
      }
      if (rawUncheck) await rawUncheck();
      await session.hover(cleanTarget);
      const pos = session.cursorPosition;
      session.events.push({ type: "mousedown", t: now(), x: pos.x, y: pos.y, button: "left" });
      session.events.push({ type: "mouseup", t: now(), x: pos.x, y: pos.y, button: "left" });
      session.events.push({ type: "step", t: now(), name: "uncheck" });
      logStep("uncheck");
    },

    async selectOption(target, values, opts, rawSelect) {
      const cleanTarget = unwrapTarget(target);
      const single = asSelectOption(values);
      if (single !== undefined && !opts?.force) {
        await session.select(cleanTarget, single);
        return typeof values === "string" ? [values] : [];
      }
      await session.hover(cleanTarget);
      const pos = session.cursorPosition;
      session.events.push({ type: "mousedown", t: now(), x: pos.x, y: pos.y, button: "left" });
      const selected = rawSelect ? await rawSelect() : [];
      session.events.push({ type: "mouseup", t: now(), x: pos.x, y: pos.y, button: "left" });
      session.events.push({
        type: "step",
        t: now(),
        name: "selectOption",
        detail: selected.join(", "),
      });
      logStep("selectOption", selected.join(", "));
      return selected;
    },
  };
}

// ---------------------------------------------------------------------------
// Public entry point: withScreenplay(page, opts?)
// ---------------------------------------------------------------------------

/**
 * Wrap an externally owned Playwright `Page` so standard Playwright calls drive a Screenplay take.
 *
 * When `SCREENPLAY_RECORD` is not set to `"1"` / `"true"` (and `opts.enabled` / `opts.record` are
 * not `true`), returns a zero-overhead pass-through handle with the unwrapped `page`.
 */
export async function withScreenplay(
  page: Page,
  opts: WithScreenplayOptions = {},
): Promise<ScreenplayHandle> {
  if (!isScreenplayRecordEnabled(opts)) {
    const noopStop: ScreenplayStopResult = { recorded: false };
    return {
      recording: false,
      page,
      demo,
      run: (fn) => fn(),
      start: async () => {},
      stop: async () => noopStop,
      [Symbol.asyncDispose]: async () => {},
    };
  }

  const log = opts.log ?? (() => {});
  const name = opts.name ?? opts.testInfo?.title ?? "playwright-take";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = resolve(opts.outDir ?? join("recordings", `${slugify(name)}-${stamp}`));
  const framesDir = join(outDir, "frames");
  if (existsSync(framesDir)) rmSync(framesDir, { recursive: true, force: true });
  mkdirSync(framesDir, { recursive: true });

  const vpSize = page.viewportSize();
  const baseOverrides: UserScenarioConfig = {
    ...opts.config,
    name,
    ...(opts.clean !== undefined ? { clean: opts.clean } : {}),
    ...(vpSize && !opts.config?.viewport
      ? {
          viewport: {
            width: vpSize.width,
            height: vpSize.height,
            deviceScaleFactor: 1,
          },
        }
      : {}),
  };
  const config = withLogoFrom(withThemeFontFrom(resolveConfig(baseOverrides)));

  if (opts.clean ?? config.clean) {
    await Effect.runPromise(applyClean(page, config));
  }

  const scope = Scope.makeUnsafe();
  const autoStart = opts.autoStart ?? true;

  const { capture, layout, loading } = await Effect.runPromise(
    Effect.gen(function* () {
      const cap = yield* screencast(page, framesDir, config.capture, { writing: autoStart });
      const lay = yield* layoutWriter(
        page,
        join(outDir, LAYOUT_FILE),
        () => cap.now(),
        config.viewport,
      );
      const load: LoadingLog = yield* watchLoading(
        page,
        (wall) => cap.timeline?.toTake(wall) ?? wall - cap.origin,
      ).pipe(
        // Loading spans are an optional render optimization; continue without them if unsupported.
        Effect.catchTag("BrowserError", (e) =>
          Effect.sync((): LoadingLog => {
            log(`Not watching for loading indicators: ${e.message}`);
            return { spans: () => [], active: () => false };
          }),
        ),
      );
      return { capture: cap, layout: lay, loading: load };
    }).pipe(
      Scope.provide(scope),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    ),
  );

  const hooks: SessionHooks = {
    onStep: async (stepName) => {
      if (!leavesPageAsItWas(stepName)) layout.snapshot(stepName);
    },
    onWaited: () => layout.snapshot("wait"),
  };

  const session = new Session(
    page,
    config,
    () => capture.now(),
    {
      dry: false,
      timeline: capture.timeline,
      isLoading: () => loading.active(),
    },
    hooks,
    async (state) => {
      if (state === "start" || state === "resume") layout.snapshot(state);
      capture.setWriting(state === "start" || state === "resume");
      log(`Recording ${state}`);
    },
  );

  if (autoStart) {
    await session.startRecording();
  }

  const controller: DemoController = {
    caption: (text, o) => session.caption(text, o),
    spotlight: (target, o) => session.spotlight(unwrapTarget(target), o),
    spotlightOff: () => session.spotlightOff(),
    callout: (target, text, o) => session.callout(unwrapTarget(target), text, o),
    calloutOff: (target) =>
      session.calloutOff(target === undefined ? undefined : unwrapTarget(target)),
    say: (text) => session.say(text),
    zoom: (target, o) => session.zoom(unwrapTarget(target), o),
    zoomOut: (o) => session.zoomOut(o),
    recordFromHere: async () => {
      if (session.isRecording) return;
      if (session.events.some((e) => e.type === "recording" && e.state === "pause")) {
        await session.resumeRecording();
      } else {
        await session.startRecording();
      }
    },
    cut: async (fn) => {
      const wasRecording = session.isRecording;
      if (wasRecording) await session.pauseRecording();
      if (!fn) return;
      try {
        await fn();
      } finally {
        if (wasRecording) await session.resumeRecording();
      }
    },
    redact: (target, o) => session.redact(unwrapTarget(target), o),
    seed: async (fn) => {
      const wasRecording = session.isRecording;
      if (wasRecording) await session.pauseRecording();
      try {
        return await fn();
      } finally {
        if (wasRecording) await session.resumeRecording();
      }
    },
  };

  const recorder = createSessionRecorder(
    page,
    session,
    () => capture.now(),
    (n) => {
      if (!leavesPageAsItWas(n)) layout.snapshot(n);
    },
  );
  const proxiedPage = createRecordingProxy(page, recorder);

  const previousAmbient = setActiveDemo(controller);
  attachDemoToPage(page, controller);
  attachDemoToPage(proxiedPage, controller);

  let stopPromise: Promise<ScreenplayStopResult> | undefined;

  const stop = (): Promise<ScreenplayStopResult> => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      try {
        if (session.isRecording) await session.stopRecording();
      } finally {
        restoreActiveDemo(controller, previousAmbient);
        detachDemoFromPage(page);
        detachDemoFromPage(proxiedPage);
      }

      const duration = capture.now();
      const events: RecordedEvent[] = [...session.events, ...loading.spans(duration)];

      const stopExit = await Effect.runPromiseExit(capture.stop);
      const frames = Exit.isSuccess(stopExit)
        ? stopExit.value
        : await Effect.runPromise(capture.written);

      await Effect.runPromise(Scope.close(scope, Exit.void));

      const segments = recordingSegments(events, duration);
      const opening = segments.map(([a]) => frames.filter((f) => f.t <= a).pop());
      const kept = frames.filter(
        (f) => opening.includes(f) || segments.some(([a, b]) => f.t >= a - 100 && f.t <= b + 100),
      );
      for (const f of frames) {
        if (!kept.includes(f)) rmSync(join(framesDir, f.file), { force: true });
      }

      const manifest: RecordingManifest = {
        version: 1,
        createdAt: new Date().toISOString(),
        config: { ...config, terminal: undefined },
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
      log(
        `Captured ${kept.length} frames over ${(duration / 1000).toFixed(1)}s -> ${manifestPath}`,
      );

      const takeRecord: BridgeTakeRecord = {
        name,
        title: opts.testInfo?.titlePath?.join(" › ") || opts.testInfo?.title,
        outDir,
        manifestPath,
        durationMs: Math.round(duration),
        frames: kept.length,
        createdAt: manifest.createdAt,
      };
      if (opts.register !== false) recordedTakes.push(takeRecord);
      if (opts.testInfo?.attach) {
        await opts.testInfo.attach(SCREENPLAY_TAKE_ATTACHMENT, {
          body: Buffer.from(JSON.stringify(takeRecord)),
          contentType: SCREENPLAY_TAKE_CONTENT_TYPE,
        });
      }

      let renderResult: RenderResult | undefined;
      if (opts.render) {
        const renderOpts = typeof opts.render === "object" ? opts.render : {};
        renderResult = await renderRecording({
          ...renderOpts,
          recordingDir: outDir,
          log: renderOpts.log ?? log,
        });
      }

      return {
        recorded: true,
        outDir,
        manifestPath,
        manifest,
        ...(renderResult ? { renderResult } : {}),
      };
    })();
    return stopPromise;
  };

  return {
    recording: true,
    page: proxiedPage,
    session,
    demo,
    outDir,
    run: (fn) => runWithDemo(controller, fn),
    start: () => controller.recordFromHere(),
    stop,
    [Symbol.asyncDispose]: async () => {
      await stop();
    },
  };
}
