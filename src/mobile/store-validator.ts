/**
 * App Store and Google Play preflight validator for frameless preview videos and feature graphics.
 */
import type { PresetName, Rect, ScenarioConfig } from "../types.js";

export type StorePresetName = Extract<
  PresetName,
  | "appstore-iphone-69"
  | "appstore-iphone-55"
  | "appstore-iphone-47"
  | "appstore-ipad-13"
  | "play-promo"
  | "play-feature-graphic"
>;

export interface StoreSpec {
  readonly preset: StorePresetName;
  readonly store: "apple" | "google";
  readonly kind: "video" | "graphic";
  readonly width: number;
  readonly height: number;
  readonly maxFps?: number;
  readonly minDurationMs?: number;
  readonly maxDurationMs?: number;
  readonly maxBytes?: number;
  readonly forbidDeviceFrame: boolean;
  readonly forbidAlpha?: boolean;
  readonly allowedAudioCodecs?: readonly string[];
  readonly allowedAudioSampleRates?: readonly number[];
  readonly maxAudioBitrateKbps?: number;
}

export const APP_STORE_MIN_MS = 15_000;
export const APP_STORE_MAX_MS = 30_000;
export const APP_STORE_MAX_FPS = 30;
export const APP_STORE_MAX_BYTES = 500_000_000;
export const APP_STORE_MAX_AUDIO_KBPS = 256;

const appleSpec = (preset: StorePresetName, width: number, height: number): StoreSpec => ({
  preset,
  store: "apple",
  kind: "video",
  width,
  height,
  maxFps: APP_STORE_MAX_FPS,
  minDurationMs: APP_STORE_MIN_MS,
  maxDurationMs: APP_STORE_MAX_MS,
  maxBytes: APP_STORE_MAX_BYTES,
  forbidDeviceFrame: true,
  allowedAudioCodecs: ["aac"],
  allowedAudioSampleRates: [44_100, 48_000],
  maxAudioBitrateKbps: APP_STORE_MAX_AUDIO_KBPS,
});

export const STORE_SPECS: Record<StorePresetName, StoreSpec> = {
  "appstore-iphone-69": appleSpec("appstore-iphone-69", 886, 1920),
  "appstore-iphone-55": appleSpec("appstore-iphone-55", 1080, 1920),
  "appstore-iphone-47": appleSpec("appstore-iphone-47", 750, 1334),
  "appstore-ipad-13": appleSpec("appstore-ipad-13", 1200, 1600),
  "play-promo": {
    preset: "play-promo",
    store: "google",
    kind: "video",
    width: 1920,
    height: 1080,
    maxFps: 30,
    forbidDeviceFrame: false,
  },
  "play-feature-graphic": {
    preset: "play-feature-graphic",
    store: "google",
    kind: "graphic",
    width: 1024,
    height: 500,
    forbidDeviceFrame: false,
    forbidAlpha: true,
  },
};

export interface StoreAudioMetadata {
  readonly codec?: string;
  readonly sampleRate?: number;
  readonly bitrateKbps?: number;
}

export interface StoreDeliverablePlan {
  readonly width: number;
  readonly height: number;
  readonly fps?: number;
  readonly durationMs?: number;
  readonly bytes?: number;
  readonly hasDeviceFrame?: boolean;
  readonly hasWindowFrame?: boolean;
  readonly hasAlpha?: boolean;
  readonly audio?: StoreAudioMetadata;
  /** Optional bounding boxes of focal artwork/text to check against the Play play-button overlay. */
  readonly focalBoxes?: readonly Rect[];
}

export interface StoreCheckResult {
  readonly id: string;
  readonly ok: boolean;
  readonly severity: "error" | "warning";
  readonly message: string;
}

export interface StoreValidationResult {
  readonly ok: boolean;
  readonly preset: StorePresetName;
  readonly store: "apple" | "google";
  readonly checks: StoreCheckResult[];
  readonly errors: string[];
  readonly warnings: string[];
}

/**
 * Central rectangle where Google Play overlays its play button on the 1024x500 feature graphic.
 * Key headlines, logos, and calls to action should stay outside this zone.
 */
export function playFeatureSafeZone(width = 1024, height = 500): Rect {
  const size = Math.round(Math.min(width, height) * 0.36);
  return {
    x: Math.round((width - size) / 2),
    y: Math.round((height - size) / 2),
    width: size,
    height: size,
  };
}

const rectsOverlap = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

/** Check whether a preset name is an App Store or Google Play deliverable preset. */
export const isStorePreset = (name: string): name is StorePresetName =>
  Object.hasOwn(STORE_SPECS, name);

/** Convert a resolved `ScenarioConfig` plus duration/bytes into a {@link StoreDeliverablePlan}. */
export const storePlanFromConfig = (
  cfg: ScenarioConfig,
  opts: {
    durationMs?: number;
    bytes?: number;
    hasAlpha?: boolean;
    audio?: StoreAudioMetadata;
    focalBoxes?: readonly Rect[];
  } = {},
): StoreDeliverablePlan => ({
  width: cfg.output.width,
  height: cfg.output.height,
  fps: cfg.output.fps,
  hasDeviceFrame: !!cfg.frame.device && cfg.frame.fit !== "fill",
  hasWindowFrame: !!cfg.frame.window && cfg.frame.fit !== "fill",
  ...opts,
});

/** Validate a render plan or deliverable metadata against Apple App Store or Google Play rules. */
export function validateStoreDeliverable(
  plan: StoreDeliverablePlan,
  preset: StorePresetName,
): StoreValidationResult {
  const spec = STORE_SPECS[preset];
  const checks: StoreCheckResult[] = [];
  const push = (
    id: string,
    ok: boolean,
    message: string,
    severity: "error" | "warning" = "error",
  ) => {
    checks.push({ id, ok, severity, message });
  };

  // Exact dimensions
  const dimOk = plan.width === spec.width && plan.height === spec.height;
  push(
    "dimensions",
    dimOk,
    dimOk
      ? `Dimensions match ${spec.width}x${spec.height}.`
      : `Dimensions are ${plan.width}x${plan.height}, but ${preset} requires exactly ${spec.width}x${spec.height}.`,
  );

  // Device frame prohibition for Apple App Store previews
  if (spec.forbidDeviceFrame) {
    const clean = !plan.hasDeviceFrame;
    push(
      "no-device-frame",
      clean,
      clean
        ? "No physical device frame chrome detected."
        : `${preset} forbids physical device frame chrome. Set frame.device to false (or use the frameless "${preset}" preset).`,
    );
  }

  // Frame rate check
  if (spec.maxFps !== undefined && plan.fps !== undefined) {
    const fpsOk = plan.fps > 0 && plan.fps <= spec.maxFps;
    push(
      "fps",
      fpsOk,
      fpsOk
        ? `Frame rate ${plan.fps} fps is within ${spec.maxFps} fps limit.`
        : `Frame rate is ${plan.fps} fps, but ${preset} allows at most ${spec.maxFps} fps.`,
    );
  }

  // Duration window for Apple App Store previews (15-30 s)
  if (
    spec.minDurationMs !== undefined &&
    spec.maxDurationMs !== undefined &&
    plan.durationMs !== undefined
  ) {
    const durOk = plan.durationMs >= spec.minDurationMs && plan.durationMs <= spec.maxDurationMs;
    const sec = (plan.durationMs / 1000).toFixed(1);
    push(
      "duration",
      durOk,
      durOk
        ? `Duration ${sec}s is within ${spec.minDurationMs / 1000}–${spec.maxDurationMs / 1000}s.`
        : `Duration is ${sec}s, but ${preset} requires ${spec.minDurationMs / 1000}–${spec.maxDurationMs / 1000}s.`,
    );
  }

  // Max file size (500 MB for App Store)
  if (spec.maxBytes !== undefined && plan.bytes !== undefined) {
    const sizeOk = plan.bytes <= spec.maxBytes;
    const mb = (plan.bytes / 1_000_000).toFixed(1);
    push(
      "max-bytes",
      sizeOk,
      sizeOk
        ? `File size ${mb} MB is within ${spec.maxBytes / 1_000_000} MB limit.`
        : `File size is ${mb} MB, exceeding ${preset}'s ${spec.maxBytes / 1_000_000} MB limit.`,
    );
  }

  // Audio rules for App Store (AAC, 44.1/48 kHz, <= 256 kbps)
  if (plan.audio && spec.store === "apple") {
    if (plan.audio.codec !== undefined && spec.allowedAudioCodecs) {
      const codecOk = spec.allowedAudioCodecs.includes(plan.audio.codec.toLowerCase());
      push(
        "audio-codec",
        codecOk,
        codecOk
          ? `Audio codec ${plan.audio.codec} is supported.`
          : `Audio codec "${plan.audio.codec}" is not allowed for ${preset}; use AAC.`,
      );
    }
    if (plan.audio.sampleRate !== undefined && spec.allowedAudioSampleRates) {
      const rateOk = spec.allowedAudioSampleRates.includes(plan.audio.sampleRate);
      push(
        "audio-sample-rate",
        rateOk,
        rateOk
          ? `Audio sample rate ${plan.audio.sampleRate} Hz is supported.`
          : `Audio sample rate ${plan.audio.sampleRate} Hz is not allowed for ${preset}; use 44100 or 48000 Hz.`,
      );
    }
    if (plan.audio.bitrateKbps !== undefined && spec.maxAudioBitrateKbps !== undefined) {
      const brOk = plan.audio.bitrateKbps <= spec.maxAudioBitrateKbps;
      push(
        "audio-bitrate",
        brOk,
        brOk
          ? `Audio bitrate ${plan.audio.bitrateKbps} kbps is within ${spec.maxAudioBitrateKbps} kbps limit.`
          : `Audio bitrate ${plan.audio.bitrateKbps} kbps exceeds ${preset}'s ${spec.maxAudioBitrateKbps} kbps limit.`,
      );
    }
  }

  // Alpha channel prohibition for Google Play feature graphic
  if (spec.forbidAlpha && plan.hasAlpha !== undefined) {
    push(
      "no-alpha",
      !plan.hasAlpha,
      !plan.hasAlpha
        ? "Feature graphic has no alpha channel."
        : "Google Play feature graphic must be opaque (no alpha channel). Export as RGB PNG or JPEG.",
    );
  }

  // Play-button safe-zone check for Google Play feature graphic
  if (preset === "play-feature-graphic" && plan.focalBoxes?.length) {
    const zone = playFeatureSafeZone(spec.width, spec.height);
    const hits = plan.focalBoxes.filter((b) => rectsOverlap(b, zone));
    push(
      "play-button-safe-zone",
      hits.length === 0,
      hits.length === 0
        ? "Focal content clears the Google Play play-button overlay zone."
        : `${hits.length} focal element(s) overlap Google Play's central play-button safe zone (${zone.x},${zone.y} ${zone.width}x${zone.height}).`,
      "warning",
    );
  }

  const errors = checks.filter((c) => !c.ok && c.severity === "error").map((c) => c.message);
  const warnings = checks.filter((c) => !c.ok && c.severity === "warning").map((c) => c.message);
  return {
    ok: errors.length === 0,
    preset,
    store: spec.store,
    checks,
    errors,
    warnings,
  };
}
