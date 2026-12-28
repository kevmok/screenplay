/**
 * Built-in output presets: the size, shape and format a video needs for where it is going. A
 * preset sets only what it names, on top of the render's own settings, and is never saved as the
 * take's look.
 */
import type { PresetName, UserScenarioConfig } from "./types.js";
import { defaultPluginRegistry, type PluginRegistry } from "./plugins/registry.js";

export interface Preset {
  /** What it makes and where it is for, as `--help` and the docs say it. */
  readonly description: string;
  readonly config: UserScenarioConfig;
}

/** A cut that crops the 16:9 page to its own shape, following the action, with a cursor big enough for a phone. */
const cropped = (width: number, height: number): UserScenarioConfig => ({
  output: { width, height },
  frame: { fit: "fill" },
  cursor: { size: "large" },
});

/** A full-bleed frameless store preview/graphic preset with no device or window chrome. */
const frameless = (width: number, height: number, fps = 30): UserScenarioConfig => ({
  output: { format: "mp4", width, height, fps },
  frame: {
    padding: 0,
    borderRadius: 0,
    shadow: false,
    window: false,
    device: false,
    fit: "fill",
  },
});

export const presets: Record<PresetName, Preset> = {
  readme: {
    description:
      "a GIF for a README, issue or pull request: 960 px at 20 fps, under GitHub's 10 MB image limit",
    config: { output: { format: "gif", maxBytes: "10MB" } },
  },
  webp: {
    description:
      "an animated WebP for a README, issue or pull request: 960 px at 20 fps, under 10 MB, about a third of the GIF's size at sharper quality; Safari before 16 shows only its first frame",
    config: { output: { format: "webp", maxBytes: "10MB" } },
  },
  github: {
    description:
      "an MP4 to attach to a GitHub issue or pull request: 1920x1080 at 30 fps, under the 10 MB a free plan takes",
    config: { output: { format: "mp4", width: 1920, height: 1080, fps: 30, maxBytes: "10MB" } },
  },
  landscape: {
    description: "16:9 at 1920x1080, the whole page in the frame: YouTube, X, a website, a slide",
    config: { output: { width: 1920, height: 1080 }, frame: { fit: "contain" } },
  },
  vertical: {
    description:
      "9:16 at 1080x1920, cropped to follow the action, large cursor: Shorts, Reels, TikTok, Stories",
    config: cropped(1080, 1920),
  },
  square: {
    description:
      "1:1 at 1080x1080, cropped to follow the action, large cursor: feeds that show squares",
    config: cropped(1080, 1080),
  },
  portrait: {
    description:
      "4:5 at 1080x1350, cropped to follow the action, large cursor: Instagram and LinkedIn feeds",
    config: cropped(1080, 1350),
  },
  phone: {
    description:
      "9:16 at 1080x1920 with the page on a phone's screen, for a take recorded with a phone viewport: Shorts, Reels, TikTok, Stories",
    // An object, so it merges into a device the look already tunes (a light body) instead of replacing it.
    config: {
      output: { width: 1080, height: 1920 },
      frame: { fit: "contain", device: { kind: "phone" } },
    },
  },
  "appstore-iphone-69": {
    description:
      'Apple App Store preview for 6.9" iPhone: 886x1920 at 30 fps, frameless (no device chrome), 15–30 s',
    config: frameless(886, 1920, 30),
  },
  "appstore-iphone-55": {
    description:
      'Apple App Store preview for 5.5" iPhone: 1080x1920 at 30 fps, frameless (no device chrome), 15–30 s',
    config: frameless(1080, 1920, 30),
  },
  "appstore-iphone-47": {
    description:
      'Apple App Store preview for 4.7" iPhone: 750x1334 at 30 fps, frameless (no device chrome), 15–30 s',
    config: frameless(750, 1334, 30),
  },
  "appstore-ipad-13": {
    description:
      'Apple App Store preview for 13" iPad: 1200x1600 at 30 fps, frameless (no device chrome), 15–30 s',
    config: frameless(1200, 1600, 30),
  },
  "play-promo": {
    description: "Google Play promo video: 1920x1080 at 30 fps, frameless full-bleed landscape",
    config: frameless(1920, 1080, 30),
  },
  "play-feature-graphic": {
    description:
      "Google Play feature graphic: 1024x500 frameless still target (export as alpha-free PNG/JPEG, keeping key art clear of the center play button)",
    config: frameless(1024, 500, 30),
  },
};

export const presetNames = Object.keys(presets) as PresetName[];

export const isPresetName = (name: string): name is PresetName => Object.hasOwn(presets, name);

/** Resolve a preset name across built-ins and registered plugins. */
export function resolvePreset(
  name: string,
  registry: PluginRegistry = defaultPluginRegistry,
): Preset | undefined {
  if (isPresetName(name)) return presets[name];
  const pluginPreset = registry.getPreset(name);
  if (!pluginPreset) return undefined;
  return { description: pluginPreset.description, config: pluginPreset.config };
}
