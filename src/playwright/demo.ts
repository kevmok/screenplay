/**
 * Zero-cost `@demo` annotation helpers for Playwright E2E tests.
 *
 * Outside an active `withScreenplay` recording, every helper returns immediately without touching
 * the page or allocating work. Inside an active recording (via `runWithDemo` or the imperative
 * `withScreenplay(page)` handle), calls emit native screenplay `Session` / `RecordingManifest`
 * events (`caption`, `spotlight`, `callout`, `say`, `zoom`, `zoomOut`, `redact`, `recording`).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { CalloutOptions, RedactOptions, Target, ZoomOptions } from "../runner/session.js";
import type { Easing } from "../types.js";

/** Controls exposed by an active recording to the `demo` helpers. */
export interface DemoController {
  caption(text: string | null, opts?: { hold?: number }): Promise<void>;
  spotlight(target: Target, opts?: { wait?: number }): Promise<void>;
  spotlightOff(): Promise<void>;
  callout(target: Target, text: string, opts?: CalloutOptions): Promise<void>;
  calloutOff(target?: Target): Promise<void>;
  say(text: string): Promise<void>;
  zoom(target: Target, opts?: ZoomOptions): Promise<void>;
  zoomOut(opts?: { duration?: number; easing?: Easing; wait?: boolean }): Promise<void>;
  recordFromHere(): Promise<void>;
  cut(fn?: () => unknown | Promise<unknown>): Promise<void>;
  redact(target: Target, opts?: RedactOptions): Promise<void>;
  seed<T>(fn: () => T | Promise<T>): Promise<T>;
}

const demoStorage = new AsyncLocalStorage<DemoController | undefined>();
const pageDemos = new WeakMap<object, DemoController>();
let ambientDemo: DemoController | undefined;

const NOOP: Promise<void> = Promise.resolve();

/** The active demo controller for the current async context, if any. */
export function getActiveDemo(): DemoController | undefined {
  return demoStorage.getStore() ?? ambientDemo;
}

/** Whether a `withScreenplay` recording controller is currently active. */
export function isDemoActive(): boolean {
  return getActiveDemo() !== undefined;
}

/**
 * Set or clear the ambient demo controller for imperative `withScreenplay(page)` usage.
 * Returns the previous ambient controller so `stop()` can restore it.
 */
export function setActiveDemo(controller: DemoController | undefined): DemoController | undefined {
  const prev = ambientDemo;
  ambientDemo = controller;
  return prev;
}

/** Restore the ambient controller only if `expected` is still installed. */
export function restoreActiveDemo(
  expected: DemoController,
  previous: DemoController | undefined,
): void {
  if (ambientDemo === expected) ambientDemo = previous;
}

/** Associate a demo controller with a Playwright `Page` (or wrapped proxy). */
export function attachDemoToPage(page: object, controller: DemoController): void {
  pageDemos.set(page, controller);
}

/** Look up the demo controller bound to a specific `Page`, if any. */
export function getDemoForPage(page: object): DemoController | undefined {
  return pageDemos.get(page);
}

/** Remove the demo controller association for a `Page`. */
export function detachDemoFromPage(page: object): void {
  pageDemos.delete(page);
}

/** Run `fn` with `controller` bound via AsyncLocalStorage for safe concurrent test isolation. */
export function runWithDemo<T>(
  controller: DemoController | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return demoStorage.run(controller, fn);
}

/**
 * Zero-cost demo annotation helpers for Playwright tests.
 *
 * All methods become no-ops when `SCREENPLAY_RECORD` is off or no `withScreenplay` handle is
 * active, except `demo.seed(fn)` which always executes `fn` (paused off-camera when recording).
 */
export const demo = {
  /** Show a caption over the video, or pass `null` to clear it. */
  caption(text: string | null, opts?: { hold?: number }): Promise<void> {
    const active = getActiveDemo();
    return active ? active.caption(text, opts) : NOOP;
  },

  /** Dim everything except `target`. */
  spotlight(target: Target, opts?: { wait?: number }): Promise<void> {
    const active = getActiveDemo();
    return active ? active.spotlight(target, opts) : NOOP;
  },

  /** Clear any active spotlight. */
  spotlightOff(): Promise<void> {
    const active = getActiveDemo();
    return active ? active.spotlightOff() : NOOP;
  },

  /** Point at `target` with a label until `demo.calloutOff()`. */
  callout(target: Target, text: string, opts?: CalloutOptions): Promise<void> {
    const active = getActiveDemo();
    return active ? active.callout(target, text, opts) : NOOP;
  },

  /** Remove the callout on `target`, or all callouts when omitted. */
  calloutOff(target?: Target): Promise<void> {
    const active = getActiveDemo();
    return active ? active.calloutOff(target) : NOOP;
  },

  /** Add a narration line for voiceover without displaying an on-screen caption. */
  say(text: string): Promise<void> {
    const active = getActiveDemo();
    return active ? active.say(text) : NOOP;
  },

  /** Zoom the camera onto `target`. */
  zoom(target: Target, opts?: ZoomOptions): Promise<void> {
    const active = getActiveDemo();
    return active ? active.zoom(target, opts) : NOOP;
  },

  /** Return the camera to the full viewport frame. */
  zoomOut(opts?: { duration?: number; easing?: Easing; wait?: boolean }): Promise<void> {
    const active = getActiveDemo();
    return active ? active.zoomOut(opts) : NOOP;
  },

  /**
   * Start (or resume) recording from this point forward.
   * Useful when `withScreenplay(page, { autoStart: false })` skips login/setup steps.
   */
  recordFromHere(): Promise<void> {
    const active = getActiveDemo();
    return active ? active.recordFromHere() : NOOP;
  },

  /**
   * Cut out noisy setup or transitions. With a callback `fn`, pauses recording while `fn` runs
   * and resumes afterwards. Without a callback, pauses recording until `demo.recordFromHere()`.
   */
  cut(fn?: () => unknown | Promise<unknown>): Promise<void> {
    const active = getActiveDemo();
    if (!active) {
      if (!fn) return NOOP;
      return Promise.resolve(fn()).then(() => undefined);
    }
    return active.cut(fn);
  },

  /** Hide `target` with a redaction overlay for the rest of the take. */
  redact(target: Target, opts?: RedactOptions): Promise<void> {
    const active = getActiveDemo();
    return active ? active.redact(target, opts) : NOOP;
  },

  /**
   * Run test data seeding or state setup off-camera. Always runs `fn` (even when recording is
   * disabled) and returns its result; pauses recording around `fn` when recording is active.
   */
  async seed<T>(fn: () => T | Promise<T>): Promise<T> {
    const active = getActiveDemo();
    if (!active) return await fn();
    return active.seed(fn);
  },
};

export type DemoHelper = typeof demo;
