/**
 * Shared virtual-timeline clock for fast-capture recording (`capture.pacing: "fast"`).
 *
 * A recording's frames and events live on one monotonic timeline in ms from `origin`. In
 * `"realtime"` mode, every pause sleeps in wall time and `offset` stays 0. In `"fast"` mode,
 * synthetic beats (pure camera/overlay transitions, cursor glides, quiet stretches of `s.wait`,
 * and typing cadence stretch) advance `virtualOffsetMs` directly without sleeping in wall time.
 *
 * Because CDP screencast frames, in-page `loading`/`track` watchers, session-daemon captures, and
 * native ScreenCaptureKit captures can report wall timestamps slightly out-of-order relative to
 * JS execution, every virtual advance is recorded in a monotonic `(wallMs, offsetMs)` ledger.
 * Mapping any historical wall timestamp `w` through `toTake(w)` looks up the offset active at `w`,
 * keeping frames, events, redactions, loading spans, and layout snapshots aligned even across
 * process boundaries.
 */
import { Effect } from "effect";
import type { CapturePacing } from "../types.js";

/** Default visual quiet window (ms without a new captured frame) before fast-forwarding a wait. */
export const DEFAULT_QUIET_MS = 120;
/** Poll interval (ms) while waiting for live page animations to settle during a fast wait. */
const QUIET_POLL_MS = 25;

interface OffsetMark {
  readonly wallMs: number;
  readonly offsetMs: number;
}

export interface WaitQuietOptions {
  /**
   * How long (wall ms) with zero new frames before the page is considered settled and the rest of
   * the wait is synthesized into virtual time. Default {@link DEFAULT_QUIET_MS} (120 ms).
   * Pass `0` for pure compositor steps (`zoom`, `spotlight`, `callout`) to synthesize immediately
   * when no frame arrived in the last 100 ms.
   */
  quietMs?: number;
  /** Optional wall-clock cap so an endlessly animating page (e.g. CSS spinner) still bounds wait. */
  maxRealMs?: number;
  /** Allow an input whose paint is still pending to produce its first frame. */
  minRealMs?: number;
  /** Optional async probe for out-of-process captures (e.g. session daemon CaptureActivity RPC). */
  probeLastFrame?: () => Promise<number>;
  /** Measure tracked elements on the frame about to be held. */
  beforeAdvance?: Effect.Effect<void>;
  /** Keep advancing in real wall time while this returns true (e.g. active loading indicator). */
  keepRealWhile?: () => boolean;
}

export interface TimelineClock {
  readonly origin: number;
  readonly pacing: CapturePacing;
  /** Current timeline position in ms since `origin` (wall elapsed + accumulated virtual offset). */
  now(): number;
  /** Current accumulated virtual offset in ms. Always 0 in `"realtime"` mode. */
  offset(): number;
  /** Map any wall-clock epoch timestamp (`Date.now()` domain) onto the recording timeline. */
  toTake(wallMs: number): number;
  /** Map a wall-clock timestamp already relative to `origin` onto the recording timeline. */
  mapRelative(relWallMs: number): number;
  /**
   * Advance virtual time by `ms` (> 0) without sleeping. No-op in `"realtime"` mode.
   * Returns the updated `now()`.
   */
  advanceVirtual(ms: number): number;
  /**
   * Record that an action took `actualElapsedMs` in wall time but should occupy `targetDurationMs`
   * on the video timeline (e.g. fast typing stretched to human WPM, or synthetic cursor glide).
   * Advances virtual time by `Math.max(0, targetDurationMs - actualElapsedMs)` in `"fast"` mode.
   */
  stretch(actualElapsedMs: number, targetDurationMs: number): number;
  /** Note that a frame was painted/captured at `wallMs` (defaults to high-resolution epoch time). */
  noteFrame(wallMs?: number): void;
  /** Most recent wall-clock ms a frame was observed (0 if none yet). */
  lastFrameWallMs(): number;
  /**
   * Wait `totalMs` of video time. In `"realtime"` mode, sleeps `totalMs` in wall time. In `"fast"`
   * mode, waits only until the page is visually quiet (no new frames for `quietMs`) or `totalMs`
   * elapses in real time, then synthesizes the remaining `(totalMs - realElapsed)` into virtual
   * time.
   */
  waitQuiet(totalMs: number, opts?: WaitQuietOptions): Effect.Effect<void>;
}

/**
 * Create a {@link TimelineClock} anchored at epoch `origin` (ms).
 * `nowWall` is injectable for deterministic unit tests.
 */
export function createTimelineClock(
  origin: number,
  pacing: CapturePacing = "fast",
  nowWall: () => number = () => performance.timeOrigin + performance.now(),
): TimelineClock {
  let virtualOffset = 0;
  let lastFrame = 0;
  // Wall time when the current uninterrupted burst of <=100ms-spaced frames began.
  let burstStart = 0;
  // Seeded with the origin mark so binary search always has a valid floor entry.
  const ledger: OffsetMark[] = [{ wallMs: origin, offsetMs: 0 }];

  const offsetAt = (wallMs: number): number => {
    // Fast path: almost all lookups are at or after the latest advance.
    const top = ledger[ledger.length - 1]!;
    if (wallMs >= top.wallMs) return top.offsetMs;
    if (wallMs < ledger[0]!.wallMs) return 0;
    let lo = 0;
    let hi = ledger.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ledger[mid]!.wallMs <= wallMs) lo = mid;
      else hi = mid - 1;
    }
    return ledger[lo]!.offsetMs;
  };

  const advanceVirtual = (ms: number): number => {
    if (pacing !== "fast" || !Number.isFinite(ms) || ms <= 0) {
      return nowWall() - origin + virtualOffset;
    }
    virtualOffset += ms;
    // A CDP stamp can be fractionally ahead of the local clock. An observed
    // frame must keep its original mapping even when both clocks round alike.
    const wall = nowWall();
    const w = Math.max(wall, lastFrame + 0.001);
    const prev = ledger[ledger.length - 1]!;
    if (w <= prev.wallMs) {
      ledger[ledger.length - 1] = { wallMs: prev.wallMs, offsetMs: virtualOffset };
    } else {
      ledger.push({ wallMs: w, offsetMs: virtualOffset });
    }
    return wall - origin + virtualOffset;
  };

  const now = () => nowWall() - origin + virtualOffset;
  const toTake = (wallMs: number) => wallMs - origin + offsetAt(wallMs);
  const mapRelative = (relWallMs: number) => toTake(origin + relWallMs);

  const noteFrame = (wallMs = nowWall()) => {
    if (wallMs <= lastFrame) return;
    if (lastFrame === 0 || wallMs - lastFrame > 100) burstStart = wallMs;
    lastFrame = wallMs;
  };
  // An ambient infinite CSS animation (e.g. a pulsing status badge) repaints steadily past
  // 450 ms without pausing, whereas finite UI transitions finish and go quiet.
  const isAmbient = (cur: number) =>
    lastFrame > 0 && cur - lastFrame <= 100 && lastFrame - burstStart >= 450;

  const stretch = (actualElapsedMs: number, targetDurationMs: number) => {
    const gap = targetDurationMs - Math.max(0, actualElapsedMs);
    return gap > 0 ? advanceVirtual(gap) : now();
  };

  const waitQuiet = (totalMs: number, opts: WaitQuietOptions = {}): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!Number.isFinite(totalMs) || totalMs <= 0) return;
      if (pacing !== "fast") {
        yield* Effect.sleep(totalMs);
        return;
      }

      const quietMs = opts.quietMs ?? DEFAULT_QUIET_MS;
      const minimum = Math.min(totalMs, opts.minRealMs ?? 0);
      const maxReal = Math.min(totalMs, Math.max(minimum, opts.maxRealMs ?? totalMs));
      const startWall = nowWall();

      const readLastFrame = (): Effect.Effect<number> =>
        opts.probeLastFrame
          ? Effect.tryPromise({
              try: () => opts.probeLastFrame!(),
              catch: () => lastFrame,
            }).pipe(
              Effect.orElseSucceed(() => lastFrame),
              Effect.map((probed) => {
                if (probed > lastFrame) lastFrame = probed;
                return lastFrame;
              }),
            )
          : Effect.sync(() => lastFrame);

      const settleWindow = quietMs === 0 ? 100 : quietMs;
      while (true) {
        const latest = yield* readLastFrame();
        const cur = nowWall();
        const elapsed = cur - startWall;
        if (elapsed >= totalMs) break;
        const keepReal = opts.keepRealWhile?.() ?? false;
        if (!keepReal && elapsed >= maxReal) break;
        // Pure compositor / reading beats (`quietMs === 0`) should not stall on an infinite
        // ambient CSS pulse once no loading indicator is active.
        if (!keepReal && quietMs === 0 && elapsed >= minimum && isAmbient(cur)) break;
        // A quiet page before a click says nothing about the reaction to it.
        const since = quietMs === 0 ? latest || -Infinity : Math.max(startWall, latest);
        if (!keepReal && elapsed >= minimum && cur - since >= settleWindow) break;
        const cap = keepReal ? totalMs : maxReal;
        yield* Effect.sleep(Math.min(QUIET_POLL_MS, Math.max(1, cap - elapsed)));
      }

      if (opts.beforeAdvance && nowWall() - startWall < totalMs) yield* opts.beforeAdvance;
      const realElapsed = nowWall() - startWall;
      const remaining = totalMs - realElapsed;
      if (remaining > 0) advanceVirtual(remaining);
    });

  return {
    origin,
    pacing,
    now,
    offset: () => virtualOffset,
    toTake,
    mapRelative,
    advanceVirtual,
    stretch,
    noteFrame,
    lastFrameWallMs: () => lastFrame,
    waitQuiet,
  };
}
