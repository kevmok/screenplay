/**
 * Dual light + dark capture bundling, paired theme projection, and `prefers-color-scheme`
 * HTML embed snippet generation.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Effect, Schema } from "effect";
import { ConfigError } from "../errors.js";
import type { UserScenarioConfig } from "../types.js";
import { brandKitToConfig, type ResolvedBrandKit } from "./brand-config.js";

export type ColorSchemeMode = "light" | "dark";

export const DualThemeList = Schema.mutable(Schema.Array(Schema.Literals(["light", "dark"])));

/** Parse a `--themes light,dark` CLI flag into a deduplicated list of color schemes. */
export const parseThemesFlag = Effect.fnUntraced(function* (
  raw: string,
): Effect.fn.Return<ColorSchemeMode[], ConfigError> {
  const parts = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!parts.length) {
    return yield* new ConfigError({
      message: `--themes requires at least one theme ("light", "dark", or "light,dark").`,
    });
  }
  const seen = new Set<ColorSchemeMode>();
  for (const p of parts) {
    if (p !== "light" && p !== "dark") {
      return yield* new ConfigError({
        message: `Invalid theme "${p}" in --themes. Expected "light", "dark", or "light,dark".`,
      });
    }
    seen.add(p);
  }
  return [...seen];
});

export interface PairedThemeOptions {
  /** Base overrides applied to both variants. */
  base?: UserScenarioConfig;
  /** Optional resolved workspace brand kit whose light/dark variants auto-swap logo, palette, and `window.dark`. */
  brand?: ResolvedBrandKit | null;
  /** Optional scenario name used for paired output filenames (`<name>-light.mp4`). */
  name?: string;
}

/**
 * Build the config override for a single color-scheme variant (`light` or `dark`).
 * Swaps `browser.colorScheme`, `window.dark`, logo variant, and paired `theme` colors.
 */
export function buildSchemeVariantConfig(
  scheme: ColorSchemeMode,
  opts: PairedThemeOptions = {},
): UserScenarioConfig {
  const brandPatch = opts.brand ? brandKitToConfig(opts.brand, scheme) : {};
  const base = opts.base ?? {};
  const baseFrame = base.frame ?? {};
  const brandFrame = brandPatch.frame ?? {};

  const windowBase =
    baseFrame.window === false || baseFrame.window === "native"
      ? baseFrame.window
      : {
          ...(typeof baseFrame.window === "string"
            ? { style: baseFrame.window }
            : (baseFrame.window ?? {})),
          ...(typeof brandFrame.window === "object" ? brandFrame.window : {}),
        };

  // Auto-swap window.dark to match the captured scheme when using a synthetic browser bar.
  const window =
    windowBase === false || windowBase === "native"
      ? windowBase
      : {
          ...windowBase,
          dark:
            typeof brandFrame.window === "object" && brandFrame.window.dark !== undefined
              ? brandFrame.window.dark
              : scheme === "dark",
        };

  return {
    ...base,
    ...brandPatch,
    browser: {
      ...base.browser,
      colorScheme: scheme,
    },
    frame: {
      ...baseFrame,
      ...brandFrame,
      ...(window !== undefined ? { window } : {}),
    },
    theme: {
      ...base.theme,
      ...brandPatch.theme,
    },
  };
}

export const DualThemeBundleEntry = Schema.Struct({
  scheme: Schema.Literals(["light", "dark"]),
  dir: Schema.String,
  manifest: Schema.String,
  video: Schema.optional(Schema.String),
  contactSheet: Schema.optional(Schema.String),
  logo: Schema.optional(Schema.String),
  windowDark: Schema.Boolean,
});
export type DualThemeBundleEntry = typeof DualThemeBundleEntry.Type;

export const DualThemeBundle = Schema.Struct({
  version: Schema.Literal(1),
  name: Schema.String,
  brand: Schema.optional(Schema.String),
  createdAt: Schema.String,
  htmlSnippet: Schema.String,
  variants: Schema.mutable(Schema.Array(DualThemeBundleEntry)),
});
export type DualThemeBundle = typeof DualThemeBundle.Type;

export interface EmbedHtmlOptions {
  name: string;
  lightVideo: string;
  darkVideo: string;
  width?: number;
  height?: number;
  posterLight?: string;
  posterDark?: string;
  ariaLabel?: string;
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Emit a ready-to-paste HTML snippet that switches automatically between the light and dark
 * videos based on the viewer's `prefers-color-scheme` preference.
 */
export function buildPrefersColorSchemeHtml(opts: EmbedHtmlOptions): string {
  const light = escapeAttr(opts.lightVideo);
  const dark = escapeAttr(opts.darkVideo);
  const label = escapeAttr(opts.ariaLabel ?? opts.name);
  const dims =
    opts.width && opts.height
      ? ` width="${Math.round(opts.width)}" height="${Math.round(opts.height)}"`
      : "";
  const posterL = opts.posterLight ? ` poster="${escapeAttr(opts.posterLight)}"` : "";
  const posterD = opts.posterDark ? ` poster="${escapeAttr(opts.posterDark)}"` : "";

  return [
    `<!-- Screenplay dual-theme embed for ${escapeAttr(opts.name)} -->`,
    `<div class="screenplay-dual-theme" data-screenplay="${escapeAttr(opts.name)}">`,
    `  <style>`,
    `    .screenplay-dual-theme video { display: block; width: 100%; height: auto; border-radius: 12px; }`,
    `    .screenplay-dual-theme .sp-dark { display: none; }`,
    `    @media (prefers-color-scheme: dark) {`,
    `      .screenplay-dual-theme .sp-light { display: none; }`,
    `      .screenplay-dual-theme .sp-dark { display: block; }`,
    `    }`,
    `  </style>`,
    `  <video class="sp-light" aria-label="${label}"${dims}${posterL} autoplay loop muted playsinline>`,
    `    <source src="${light}" type="video/mp4" />`,
    `  </video>`,
    `  <video class="sp-dark" aria-label="${label}"${dims}${posterD} autoplay loop muted playsinline>`,
    `    <source src="${dark}" type="video/mp4" />`,
    `  </video>`,
    `</div>`,
    "",
  ].join("\n");
}

/** Compute paired output video paths inside `bundleDir`: `<name>-light.mp4` and `<name>-dark.mp4`. */
export function dualThemeVideoPath(
  bundleDir: string,
  name: string,
  scheme: ColorSchemeMode,
): string {
  const safeName = name.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "demo";
  return join(resolve(bundleDir), `${safeName}-${scheme}.mp4`);
}

/** Write `bundle.json` and `embed.html` for a dual-theme recording bundle. */
export function writeDualThemeBundle(
  bundleDir: string,
  meta: {
    name: string;
    brand?: string;
    variants: DualThemeBundleEntry[];
    width?: number;
    height?: number;
  },
): { bundlePath: string; htmlPath: string; bundle: DualThemeBundle } {
  const absDir = resolve(bundleDir);
  mkdirSync(absDir, { recursive: true });
  const lightEntry = meta.variants.find((v) => v.scheme === "light");
  const darkEntry = meta.variants.find((v) => v.scheme === "dark");
  const lightFile = lightEntry?.video ? basename(lightEntry.video) : `${meta.name}-light.mp4`;
  const darkFile = darkEntry?.video ? basename(darkEntry.video) : `${meta.name}-dark.mp4`;

  const html = buildPrefersColorSchemeHtml({
    name: meta.name,
    lightVideo: lightFile,
    darkVideo: darkFile,
    width: meta.width,
    height: meta.height,
    posterLight: lightEntry?.contactSheet ? basename(lightEntry.contactSheet) : undefined,
    posterDark: darkEntry?.contactSheet ? basename(darkEntry.contactSheet) : undefined,
  });

  const htmlPath = join(absDir, "embed.html");
  const bundlePath = join(absDir, "bundle.json");
  const bundle: DualThemeBundle = {
    version: 1,
    name: meta.name,
    ...(meta.brand ? { brand: meta.brand } : {}),
    createdAt: new Date().toISOString(),
    htmlSnippet: htmlPath,
    variants: meta.variants,
  };
  writeFileSync(htmlPath, html, "utf8");
  writeFileSync(bundlePath, JSON.stringify(bundle, null, 2), "utf8");
  return { bundlePath, htmlPath, bundle };
}
