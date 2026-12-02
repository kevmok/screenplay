/**
 * Built-in output presets: the size, shape and format a video needs for where it is going. A
 * preset sets only what it names, on top of the render's own settings, and is never saved as the
 * take's look.
 */
import type { PresetName, UserScenarioConfig } from "./types.js";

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
};

export const presetNames = Object.keys(presets) as PresetName[];

export const isPresetName = (name: string): name is PresetName => Object.hasOwn(presets, name);
