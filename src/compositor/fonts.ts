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

/**
 * The CSS font list every overlay draws with: the theme's font, then the bundled Inter, then the
 * system UI face if Inter is missing. A character the theme's font lacks comes from the next.
 */
export function overlayFont(themeFont?: string): string {
  const inter = `"${OVERLAY_FAMILY}", "Inter", "SF Pro Text", "SF Pro Display", -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", "Noto Sans", "DejaVu Sans", Arial, sans-serif`;
  return themeFont ? `"${themeFamily(themeFont)}", ${inter}` : inter;
}
