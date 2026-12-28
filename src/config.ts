import { isAbsolute, resolve } from "node:path";
import type {
  AppConfig,
  CalloutsConfig,
  DeviceConfig,
  LoadingConfig,
  LogoPosition,
  RedactConfig,
  ScenarioConfig,
  ThemeConfig,
  UserScenarioConfig,
  ViewportConfig,
  VoiceoverConfig,
  WindowConfig,
} from "./types.js";

export const defaultConfig: ScenarioConfig = {
  viewport: { width: 1920, height: 1080, deviceScaleFactor: 2 },
  output: {
    width: 1920,
    height: 1080,
    fps: 60,
    format: "mp4",
    codec: "h264",
    crf: 18,
    encoder: "auto",
    lossless: false,
    gif: { size: 960, fps: 20, colors: 256, loop: true, encoder: "ffmpeg" },
    webp: { size: 960, fps: 20, quality: 85, lossless: false, loop: true },
    motionBlur: { enabled: true, samples: 16, shutter: 0.35 },
  },
  frame: {
    padding: 96,
    background: "linear-gradient(135deg, #1e1b4b 0%, #4c1d95 50%, #be185d 100%)",
    borderRadius: 16,
    shadow: { blur: 60, offsetY: 24, color: "rgba(0,0,0,0.45)" },
    window: false,
    device: false,
    tilt: false,
    fit: "contain",
  },
  cursor: {
    enabled: true,
    size: "default",
    style: "auto",
    clickRipple: true,
    clickScale: true,
    color: "#ffffff",
  },
  zoom: {
    auto: false,
    autoScale: 1.55,
    autoHold: 1400,
    autoLead: 600,
    duration: 700,
    easing: "smooth",
    maxScale: 3,
    margin: 0.12,
    followCursor: true,
  },
  motion: {
    cursorSpeed: "normal",
    minMoveDuration: 350,
    maxMoveDuration: 1600,
    easing: "smooth",
    clickHold: 90,
    wpm: 220,
    typingJitter: 0.35,
    scrollDuration: 600,
  },
  idleTrim: { enabled: true, threshold: 1500, keep: 600, protectCamera: true },
  loading: { speed: 4, minDuration: 1000, ramp: 250 },
  browser: { headless: true, timeout: 15000, sameTabLinks: true },
  capture: { format: "jpeg", quality: 92, mode: "screencast", fps: 60, pacing: "fast" },
  keys: {
    mode: "shortcuts",
    hold: 1200,
    gap: 900,
    platform: "mac",
    position: "bottom",
    offset: 0.1,
    fontSize: 34,
  },
  captions: { fontSize: 36, position: "bottom", offset: 0.06, maxWidth: 0.72 },
  cards: {},
  chapters: { transition: "cut", parallel: true },
  audio: { musicVolume: 0.35, fadeIn: 600, fadeOut: 1800 },
  dryRun: { scale: 0.5, contactSheet: true, columns: 3 },
  explore: { index: ".screenplay/inventory.json", max: 250, scroll: true },
  callouts: { style: "arrow", fontSize: 28 },
  theme: {},
  voiceover: false,
};

/** How long an app has to open its window when `app.timeout` does not say: VS Code takes 2 to 5 s. */
export const APP_TIMEOUT = 30_000;

/** An `app` setting for this OS, filled out. */
export interface ResolvedApp {
  path: string;
  args: string[];
  env: Record<string, string>;
  profile?: string;
  window?: string;
  timeout: number;
}

/**
 * The `app` setting filled out for `platform`, or why it can't be: a `{ mac, windows }` path with
 * no entry for this OS, or an OS screenplay records apps on only through a browser.
 */
export function resolveApp(
  app: AppConfig,
  platform: NodeJS.Platform = process.platform,
): ResolvedApp | { error: string } {
  if (platform !== "darwin" && platform !== "win32")
    return {
      error: `app records Electron apps on macOS and Windows; this machine runs ${platform}.`,
    };
  const os = platform === "darwin" ? "mac" : "windows";
  const path =
    app.path === undefined ? undefined : typeof app.path === "string" ? app.path : app.path[os];
  if (!path)
    return {
      error: `app.path has no ${os} entry, so this scenario can't record on ${os === "mac" ? "macOS" : "Windows"}. Add app.path.${os}.`,
    };
  return {
    path,
    args: app.args ?? [],
    env: app.env ?? {},
    profile: app.profile,
    window: app.window,
    timeout: app.timeout ?? APP_TIMEOUT,
  };
}

/**
 * The browser settings a scenario sets that do nothing for an app, which runs its own Chromium:
 * the take says so instead of ignoring them without a word.
 */
export function browserSettingsIgnoredByApp(browser: ScenarioConfig["browser"]): string[] {
  return [
    browser.executablePath !== undefined && "browser.executablePath",
    browser.headless === false && "browser.headless",
    browser.userDataDir !== undefined && "browser.userDataDir",
    browser.storageState !== undefined && "browser.storageState",
    browser.args?.length && "browser.args",
  ].filter((k): k is string => typeof k === "string");
}

/** A window frame setting, filled out. `"native"` keeps the app's own title bar without a browser bar. */
export function resolveWindow(w: ScenarioConfig["frame"]["window"]): WindowConfig | null {
  if (!w || w === "native") return null;
  const base: WindowConfig = { style: "macos", dark: false, url: true };
  return typeof w === "string" ? { ...base, style: w } : { ...base, ...w };
}

/** Maximum rotation in degrees and distance from the view plane in output pixels. */
export function resolveTilt(tilt: ScenarioConfig["frame"]["tilt"]) {
  if (!tilt) return null;
  const options = tilt === true ? {} : tilt;
  return {
    maxDeg: Math.min(20, Math.max(0, options.maxDeg ?? 5)),
    perspective: Math.max(200, options.perspective ?? 1400),
  };
}

type Pip = NonNullable<ScenarioConfig["frame"]["pip"]>;
export type ResolvedPip = Required<Exclude<Pip, string>>;

/** The same clip settings for a bare path and an object with only a path. */
export function resolvePip(pip: Pip): ResolvedPip {
  const p = typeof pip === "string" ? { path: pip } : pip;
  return {
    path: p.path,
    position: p.position ?? "bottom-right",
    size: p.size ?? 200,
    shape: p.shape ?? "circle",
    margin: p.margin ?? 28,
    border: p.border ?? 3,
    borderColor: p.borderColor ?? "rgba(255,255,255,0.88)",
    shadow: p.shadow ?? true,
    startAt: p.startAt ?? 0,
    volume: p.volume ?? 1,
  };
}

/** Resolve a clip path while preserving the settings the user actually supplied. */
export function mapPipPath(pip: Pip, path: (file: string) => string): Pip {
  return typeof pip === "string" ? path(pip) : { ...pip, path: path(pip.path) };
}
/** A voiceover setting, filled out, or null when it is off. */
export function resolveVoiceover(
  v: ScenarioConfig["voiceover"],
): (VoiceoverConfig & { volume: number; captions: boolean }) | null {
  if (!v) return null;
  return { volume: 1, captions: true, ...(v === true ? {} : v) };
}

export interface ResolvedClickSfx {
  volume: number;
  style: "subtle" | "crisp";
}

export interface ResolvedKeySfx {
  volume: number;
  style: "soft" | "mechanical";
}

/** Synthesized click SFX settings, filled out, or null when off. */
export function resolveClickSfx(c: ScenarioConfig["audio"]["clicks"]): ResolvedClickSfx | null {
  if (!c) return null;
  const obj = c === true ? {} : c;
  const style = obj.style ?? "subtle";
  return { style, volume: obj.volume ?? (style === "crisp" ? 0.45 : 0.35) };
}

/** Synthesized keystroke SFX settings, filled out, or null when off. */
export function resolveKeySfx(k: ScenarioConfig["audio"]["keys"]): ResolvedKeySfx | null {
  if (!k) return null;
  const obj = k === true ? {} : k;
  const style = obj.style ?? "soft";
  return { style, volume: obj.volume ?? (style === "mechanical" ? 0.32 : 0.22) };
}

/** A device frame setting, filled out. `fit: "fill"` draws none, as it draws no window. */
export function resolveDevice(frame: ScenarioConfig["frame"]): DeviceConfig | null {
  const d = frame.device;
  if (!d || frame.fit === "fill") return null;
  const base: DeviceConfig = {
    kind: "phone",
    color: "dark",
    statusBar: true,
    time: "9:30",
    camera: "hole",
    homeIndicator: true,
  };
  return typeof d === "string" ? { ...base, kind: d } : { ...base, ...d };
}

export interface ResolvedLogo {
  path: string;
  position: LogoPosition;
  height: number;
  opacity: number;
  margin: number;
}

/** A corner logo/watermark setting, filled out, or null when unset. */
export function resolveLogo(logo: ScenarioConfig["frame"]["logo"]): ResolvedLogo | null {
  if (!logo) return null;
  const obj = typeof logo === "string" ? { path: logo } : logo;
  return {
    path: obj.path,
    position: obj.position ?? "bottom-right",
    height: obj.height ?? 36,
    opacity: obj.opacity ?? 0.85,
    margin: obj.margin ?? 28,
  };
}

export interface ResolvedProgressBar {
  position: "top" | "bottom";
  height: number;
  color: string;
  trackColor: string;
  labels: boolean;
}

/** A chapter progress bar setting, filled out, or null when disabled. */
export function resolveProgressBar(
  progressBar: ScenarioConfig["chapters"]["progressBar"],
  theme?: Pick<ThemeConfig, "accent">,
): ResolvedProgressBar | null {
  if (!progressBar) return null;
  const obj = progressBar === true ? {} : progressBar;
  return {
    position: obj.position ?? "bottom",
    height: obj.height ?? 4,
    color: obj.color ?? theme?.accent ?? "#ffffff",
    trackColor: obj.trackColor ?? "rgba(255,255,255,0.22)",
    labels: obj.labels ?? false,
  };
}

/**
 * Viewports for a mobile take, sized like the common phones and tablets of their kind in CSS
 * pixels, laid out and touched as those are. A phone captures at 3x, as phones draw, so a zoom
 * on its screen stays sharp; a tablet's larger page at 2x keeps the frames the size of a 1080p
 * desktop take's.
 */
export const viewports = {
  phone: { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
  tablet: { width: 820, height: 1180, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
} as const satisfies Record<string, ViewportConfig>;

/** The cursor a take is drawn with: `auto` is a touch indicator for a touch take and an arrow otherwise. */
export function resolveCursorStyle(
  style: ScenarioConfig["cursor"]["style"],
  viewport: Pick<ViewportConfig, "hasTouch">,
): "arrow" | "dot" | "touch" {
  return style === "auto" ? (viewport.hasTouch ? "touch" : "arrow") : style;
}

export const cursorSizePresets = { small: 24, default: 36, large: 48, xl: 64 } as const;
export const cursorSpeedPresets = { slow: 0.6, normal: 0.9, fast: 1.6 } as const;

/** Cursor height in output pixels for a given output height. */
export function resolveCursorSize(
  size: ScenarioConfig["cursor"]["size"],
  outputHeight: number,
): number {
  const base =
    typeof size === "number" ? size : (cursorSizePresets[size] ?? cursorSizePresets.default);
  return base * (outputHeight / 1080);
}

export function resolveCursorSpeed(speed: ScenarioConfig["motion"]["cursorSpeed"]): number {
  return typeof speed === "number"
    ? speed
    : (cursorSpeedPresets[speed] ?? cursorSpeedPresets.normal);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(patch)) return patch === undefined ? base : (patch as T);
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    const cur = out[k];
    out[k] = isPlainObject(cur) && isPlainObject(v) ? deepMerge(cur, v) : v;
  }
  return out as T;
}

/**
 * Two layers' redactions as one. Targets add up: a `--config` that sets the style must not drop
 * what the scenario hides. `false` turns redaction off, and a later object turns it on again.
 */
function mergeRedact(
  below: ScenarioConfig["redact"],
  above: ScenarioConfig["redact"] | undefined,
): ScenarioConfig["redact"] {
  if (above === undefined) return below;
  if (above === false) return false;
  const base: RedactConfig =
    below && !Array.isArray(below) ? below : { targets: Array.isArray(below) ? below : undefined };
  const next: RedactConfig = Array.isArray(above) ? { targets: above } : above;
  const targets = [...(base.targets ?? []), ...(next.targets ?? [])];
  return { ...base, ...next, targets: targets.length ? targets : undefined };
}

export function resolveConfig(...patches: (UserScenarioConfig | undefined)[]): ScenarioConfig {
  // A copy, because deepMerge shares every branch a patch leaves alone, and a caller that edits
  // the result would otherwise edit the defaults.
  const cfg = patches.reduce<ScenarioConfig>((acc, p) => {
    const merged = deepMerge(acc, p);
    if (p && "redact" in p)
      merged.redact = mergeRedact(acc.redact, p.redact as ScenarioConfig["redact"]);
    // `true` turns a voiceover on, and keeps the voice and rate a layer below set.
    if (p?.voiceover === true && typeof acc.voiceover === "object")
      merged.voiceover = acc.voiceover;
    return merged;
  }, structuredClone(defaultConfig));
  // A shadow given in part over `shadow: false` has nothing below it to merge into.
  if (cfg.frame.shadow) cfg.frame.shadow = { ...defaultConfig.frame.shadow, ...cfg.frame.shadow };
  // Likewise a loading setting given in part over `loading: false`, and callouts over `callouts: false`.
  if (cfg.loading) cfg.loading = { ...(defaultConfig.loading as LoadingConfig), ...cfg.loading };
  if (cfg.callouts)
    cfg.callouts = { ...(defaultConfig.callouts as CalloutsConfig), ...cfg.callouts };
  return cfg;
}

/**
 * A config with its theme's font file made absolute from `base`, so a later render finds it from
 * any folder. For a scenario's config `base` is the scenario's folder; for any other config, the
 * folder screenplay runs in.
 */
export function withThemeFontFrom<T extends { theme?: { font?: string | string[] } }>(
  cfg: T,
  base = process.cwd(),
): T {
  const font = cfg.theme?.font;
  if (!font) return cfg;
  if (Array.isArray(font)) {
    const resolved = font.map((f) => (isAbsolute(f) ? f : resolve(base, f)));
    return resolved.every((f, i) => f === font[i])
      ? cfg
      : { ...cfg, theme: { ...cfg.theme, font: resolved } };
  }
  return isAbsolute(font) ? cfg : { ...cfg, theme: { ...cfg.theme, font: resolve(base, font) } };
}

/**
 * A config with its corner logo file made absolute from `base`, so a later render finds it from
 * any folder. Mirrors {@link withThemeFontFrom}.
 */
export function withLogoFrom<
  T extends { frame?: { logo?: string | { path: string; [k: string]: unknown } } },
>(cfg: T, base = process.cwd()): T {
  const logo = cfg.frame?.logo;
  if (!logo) return cfg;
  if (typeof logo === "string") {
    return isAbsolute(logo) ? cfg : { ...cfg, frame: { ...cfg.frame, logo: resolve(base, logo) } };
  }
  return isAbsolute(logo.path)
    ? cfg
    : { ...cfg, frame: { ...cfg.frame, logo: { ...logo, path: resolve(base, logo.path) } } };
}

/**
 * A config with intro/outro title card logo files made absolute from `base`.
 * Mirrors {@link withLogoFrom}.
 */
export function withCardLogosFrom<
  T extends {
    cards?: {
      intro?: false | { logo?: string; [k: string]: unknown };
      outro?: false | { logo?: string; [k: string]: unknown };
    };
  },
>(cfg: T, base = process.cwd()): T {
  const cards = cfg.cards;
  if (!cards) return cfg;
  let changed = false;
  const resolveCard = <C extends false | { logo?: string; [k: string]: unknown } | undefined>(
    card: C,
  ): C => {
    if (!card || !card.logo || isAbsolute(card.logo)) return card;
    changed = true;
    return { ...card, logo: resolve(base, card.logo) };
  };
  const intro = resolveCard(cards.intro);
  const outro = resolveCard(cards.outro);
  return changed ? { ...cfg, cards: { ...cards, intro, outro } } : cfg;
}
