import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The overlay typeface, shipped with the package so captions, key pills, title cards and the
 * window bar look the same on every machine and in both renderers. Inter, under the SIL Open
 * Font License (assets/fonts/Inter-LICENSE.txt).
 */
export const OVERLAY_FAMILY = "Screenplay Inter";

/** The weights the overlays draw with. */
export const OVERLAY_FACES: { weight: number; file: string }[] = [
  { weight: 500, file: "Inter-Medium.woff2" },
  { weight: 600, file: "Inter-SemiBold.woff2" },
  { weight: 700, file: "Inter-Bold.woff2" },
];

/** assets/fonts, from src/compositor or dist/compositor alike. */
export function fontsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "assets", "fonts");
}

/** Font files that exist, with their weights. Empty when the package was installed without them. */
export function overlayFontFiles(): { weight: number; path: string }[] {
  return OVERLAY_FACES.map((f) => ({ weight: f.weight, path: join(fontsDir(), f.file) })).filter((f) => existsSync(f.path));
}
