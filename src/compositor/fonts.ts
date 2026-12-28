import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { packageRoot } from "../paths.js";

/**
 * The overlay typeface, shipped with the package so captions, key pills, title cards and the
 * window bar look the same on every machine. Inter, under the SIL Open Font License
 * (assets/fonts/Inter-LICENSE.txt).
 */
export const OVERLAY_FAMILY = "Screenplay Inter";

/** The weights the overlays draw with. */
export const OVERLAY_FACES: { weight: number; file: string }[] = [
  { weight: 500, file: "Inter-Medium.woff2" },
  { weight: 600, file: "Inter-SemiBold.woff2" },
  { weight: 700, file: "Inter-Bold.woff2" },
];

export function fontsDir(): string {
  return join(packageRoot, "assets", "fonts");
}

/**
 * A font file a render worker registers: its family, and the weights it answers for, as a CSS
 * `font-weight` value or range.
 */
export interface FontFace {
  family: string;
  weight: string;
  path: string;
}

/** Font files that exist, with their weights. Empty when the package was installed without them. */
export function overlayFontFiles(): FontFace[] {
  return OVERLAY_FACES.map((f) => ({
    family: OVERLAY_FAMILY,
    weight: String(f.weight),
    path: join(fontsDir(), f.file),
  })).filter((f) => existsSync(f.path));
}

/** The family a theme's font file is registered under: one per file, so two looks of a render never share a name. */
export const themeFamily = (path: string) =>
  `Screenplay Theme ${createHash("sha1").update(path).digest("hex").slice(0, 10)}`;

/**
 * A theme's font file as a worker registers it. It answers for every weight, so a file with one
 * weight draws every overlay as it is, never in a bold Skia fakes, and a variable font draws each
 * overlay's weight from its axis.
 */
export const themeFace = (path: string): FontFace => ({
  family: themeFamily(path),
  weight: "1 1000",
  path,
});

/** Normalize `theme.font` (a single path or ordered fallback stack) to a deduplicated path array. */
export function themeFontPaths(themeFont?: string | ReadonlyArray<string>): string[] {
  if (!themeFont) return [];
  const raw = typeof themeFont === "string" ? [themeFont] : themeFont;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of raw) {
    if (!p || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

/** Registerable font faces for a single theme font path or ordered fallback stack. */
export function themeFaces(themeFont?: string | ReadonlyArray<string>): FontFace[] {
  return themeFontPaths(themeFont).map(themeFace);
}

/** System CJK, Arabic, and Hebrew fallback families appended when rendering multi-font stacks or localized plans. */
export const SCRIPT_FALLBACK_FONTS = `"Hiragino Sans", "PingFang SC", "Apple SD Gothic Neo", "Geeza Pro", "Arial Hebrew", "Noto Sans CJK SC", "Noto Sans CJK JP", "Noto Sans Arabic", "Noto Sans Hebrew"`;

/**
 * The CSS font list every overlay draws with: the theme's font(s) in order, then the bundled
 * Inter, then system UI faces (plus CJK, Arabic, and Hebrew fallback families when a fallback
 * stack array or locale is provided). A character a font lacks comes from the next.
 */
export function overlayFont(themeFont?: string | ReadonlyArray<string>, locale?: string): string {
  const includeScripts = Array.isArray(themeFont) || Boolean(locale);
  const base = includeScripts
    ? `"${OVERLAY_FAMILY}", "Inter", "SF Pro Text", "SF Pro Display", -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", "Noto Sans", ${SCRIPT_FALLBACK_FONTS}, "DejaVu Sans", Arial, sans-serif`
    : `"${OVERLAY_FAMILY}", "Inter", "SF Pro Text", "SF Pro Display", -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", "Noto Sans", "DejaVu Sans", Arial, sans-serif`;
  const families = themeFontPaths(themeFont).map((p) => `"${themeFamily(p)}"`);
  return families.length ? `${families.join(", ")}, ${base}` : base;
}
