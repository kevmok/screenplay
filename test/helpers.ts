import { resolveConfig } from "../src/config.js";
import type { RecordedEvent, RecordingManifest, UserScenarioConfig } from "../src/types.js";

/** A manifest with one source frame every 33 ms and whatever events the test needs. */
export function manifest(
  events: RecordedEvent[],
  opts: { duration?: number; config?: UserScenarioConfig } = {},
): RecordingManifest {
  const duration = opts.duration ?? 4000;
  const config = resolveConfig(opts.config);
  const frames = Array.from({ length: Math.ceil(duration / 33) }, (_, i) => ({
    t: i * 33,
    file: `f${String(i).padStart(6, "0")}.jpg`,
  }));
  return {
    version: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    config,
    viewport: config.viewport,
    frameSize: { width: 3840, height: 2160 },
    frames,
    events: [
      { type: "recording", t: 0, state: "start" },
      ...events,
      { type: "recording", t: duration, state: "stop" },
    ],
    duration,
  };
}

/**
 * The frames of a plan made from `manifest()` that get a box from `from` to `until` ms of the take
 * wrong: those left showing between its times, and those hidden outside them. A frame stays on
 * screen until the next one, 33 ms later, so the frame on screen as the box starts or ends may
 * go either way, and is not counted.
 */
export function boxMisses(
  frames: { file: string; redact?: unknown[] }[],
  from: number,
  until: number,
) {
  const shown = frames.map((f) => ({
    t: 33 * Number(/f(\d+)\.jpg$/.exec(f.file)![1]),
    hidden: Boolean(f.redact?.length),
  }));
  const inside = shown.filter((f) => f.t >= from && f.t + 33 <= until);
  return {
    inside: inside.length,
    showing: inside.filter((f) => !f.hidden).map((f) => f.t),
    hidden: shown.filter((f) => (f.t + 33 <= from || f.t > until) && f.hidden).map((f) => f.t),
  };
}
