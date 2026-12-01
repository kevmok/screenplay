import { resolveConfig } from "../src/config.js";
import type { RecordedEvent, RecordingManifest, UserScenarioConfig } from "../src/types.js";

/** A manifest with one source frame every 33 ms and whatever events the test needs. */
export function manifest(events: RecordedEvent[], opts: { duration?: number; config?: UserScenarioConfig } = {}): RecordingManifest {
  const duration = opts.duration ?? 4000;
  const config = resolveConfig(opts.config);
  const frames = Array.from({ length: Math.ceil(duration / 33) }, (_, i) => ({ t: i * 33, file: `f${String(i).padStart(6, "0")}.jpg` }));
  return {
    version: 1, createdAt: "2026-01-01T00:00:00.000Z", config, viewport: config.viewport,
    frameSize: { width: 3840, height: 2160 }, frames,
    events: [{ type: "recording", t: 0, state: "start" }, ...events, { type: "recording", t: duration, state: "stop" }],
    duration,
  };
}
