/**
 * Curated studio background presets for `frame.background`.
 * Every gradient uses standard hex/rgba linear- and radial-gradient layers supported natively by
 * both Skia (`background.ts`) and Metal (`blood_backdrops`).
 */

export const BACKGROUND_PRESETS = {
  midnight:
    "radial-gradient(circle at 20% 20%, rgba(99, 102, 241, 0.35), rgba(99, 102, 241, 0) 60%), radial-gradient(circle at 80% 85%, rgba(56, 189, 248, 0.22), rgba(56, 189, 248, 0) 55%), linear-gradient(135deg, #0b1020 0%, #111834 52%, #1b1640 100%)",
  sunset:
    "radial-gradient(circle at 18% 22%, rgba(251, 191, 36, 0.55), rgba(251, 191, 36, 0) 58%), radial-gradient(circle at 82% 28%, rgba(244, 114, 182, 0.42), rgba(244, 114, 182, 0) 56%), linear-gradient(135deg, #431407 0%, #9a3412 34%, #be185d 72%, #3b0764 100%)",
  ocean:
    "radial-gradient(circle at 22% 18%, rgba(56, 189, 248, 0.45), rgba(56, 189, 248, 0) 58%), radial-gradient(circle at 78% 80%, rgba(20, 184, 166, 0.38), rgba(20, 184, 166, 0) 60%), linear-gradient(135deg, #042f4e 0%, #0369a1 45%, #0f766e 80%, #082f49 100%)",
  emerald:
    "radial-gradient(circle at 24% 22%, rgba(52, 211, 153, 0.36), rgba(52, 211, 153, 0) 56%), radial-gradient(circle at 82% 78%, rgba(16, 185, 129, 0.24), rgba(16, 185, 129, 0) 58%), linear-gradient(135deg, #022c22 0%, #064e3b 48%, #065f46 78%, #04241c 100%)",
  graphite:
    "radial-gradient(circle at 28% 18%, rgba(148, 163, 184, 0.18), rgba(148, 163, 184, 0) 58%), radial-gradient(circle at 78% 84%, rgba(100, 116, 139, 0.16), rgba(100, 116, 139, 0) 55%), linear-gradient(135deg, #111318 0%, #1d2129 50%, #2b303a 100%)",
  aurora:
    "radial-gradient(circle at 18% 24%, rgba(167, 139, 250, 0.52), rgba(167, 139, 250, 0) 56%), radial-gradient(circle at 80% 22%, rgba(34, 211, 238, 0.45), rgba(34, 211, 238, 0) 56%), radial-gradient(circle at 52% 86%, rgba(45, 212, 191, 0.36), rgba(45, 212, 191, 0) 58%), linear-gradient(135deg, #140f2d 0%, #2e1065 36%, #0f4c5c 74%, #062834 100%)",
  paper:
    "radial-gradient(circle at 20% 18%, rgba(255, 255, 255, 0.85), rgba(255, 255, 255, 0) 60%), radial-gradient(circle at 84% 84%, rgba(214, 203, 186, 0.45), rgba(214, 203, 186, 0) 58%), linear-gradient(135deg, #faf7f2 0%, #f3ede3 52%, #e9e0d3 100%)",
  slate:
    "radial-gradient(circle at 22% 16%, rgba(255, 255, 255, 0.9), rgba(255, 255, 255, 0) 58%), radial-gradient(circle at 82% 82%, rgba(148, 163, 184, 0.35), rgba(148, 163, 184, 0) 60%), linear-gradient(135deg, #f8fafc 0%, #e2e8f0 55%, #cbd5e1 100%)",
  cobalt:
    "radial-gradient(circle at 20% 20%, rgba(96, 165, 250, 0.55), rgba(96, 165, 250, 0) 58%), radial-gradient(circle at 82% 78%, rgba(129, 140, 248, 0.45), rgba(129, 140, 248, 0) 58%), linear-gradient(135deg, #172554 0%, #1d4ed8 46%, #4338ca 82%, #1e1b4b 100%)",
  amber:
    "radial-gradient(circle at 22% 20%, rgba(251, 191, 36, 0.46), rgba(251, 191, 36, 0) 58%), radial-gradient(circle at 80% 80%, rgba(217, 119, 6, 0.32), rgba(217, 119, 6, 0) 58%), linear-gradient(135deg, #1c1008 0%, #451a03 44%, #78350f 78%, #291509 100%)",
} as const satisfies Record<string, string>;

export type BackgroundPresetName = keyof typeof BACKGROUND_PRESETS;

/** Resolve a curated preset name (case-insensitive, trimmed) to its CSS gradient, or return `bg` unchanged. */
export function resolveBackgroundPreset(bg: string): string {
  const key = bg.trim().toLowerCase();
  return Object.hasOwn(BACKGROUND_PRESETS, key)
    ? BACKGROUND_PRESETS[key as BackgroundPresetName]
    : bg;
}
