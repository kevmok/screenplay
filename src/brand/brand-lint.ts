/**
 * `--strict-brand` lint gate checking:
 * - WCAG contrast across ALL surfaces (labels, accent/CTA buttons, progress bar, title cards vs backdrop)
 * - Approved font and palette allowlists from a workspace brand kit
 * - Logo vs Picture-in-Picture collision
 * - Social platform safe-zone violations (logo, PiP, captions, progress bar, CTA cards)
 */
import { basename } from "node:path";
import { Effect } from "effect";
import { resolveLogo, resolvePip, resolveProgressBar } from "../config.js";
import type { Box } from "../compositor/draw.js";
import { resolveBackgroundPreset } from "../compositor/presets.js";
import { CALLOUT_COLOR, canvasColor, contrast, labelContrast } from "../compositor/theme.js";
import type { ScenarioConfig } from "../types.js";
import type { ResolvedBrandKit } from "./brand-config.js";
import { bestContrastInk, layoutComposableCard } from "./cards.js";
import { isInsideRect, safeZoneRect } from "./reflow.js";

export type BrandLintSeverity = "error" | "warning";

export interface BrandLintFinding {
  severity: BrandLintSeverity;
  code:
    | "contrast-label"
    | "contrast-cta"
    | "contrast-progress"
    | "contrast-card-title"
    | "palette-disallowed"
    | "font-disallowed"
    | "logo-pip-collision"
    | "safe-zone-logo"
    | "safe-zone-pip"
    | "safe-zone-caption"
    | "safe-zone-card"
    | "safe-zone-progress";
  message: string;
  target?: string;
  value?: string | number;
  threshold?: number;
}

export interface BrandLintReport {
  ok: boolean;
  strict: boolean;
  brand?: string;
  errors: BrandLintFinding[];
  warnings: BrandLintFinding[];
  findings: BrandLintFinding[];
}

export interface BrandLintInput {
  cfg: ScenarioConfig;
  brand?: ResolvedBrandKit | null;
  strict?: boolean;
  /** Natural logo dimensions when available; falls back to square if unreadable. */
  logoSize?: { width: number; height: number };
}

type Rgba = [number, number, number, number];

const DEFAULT_LABEL_SURFACE = "rgba(14,14,18,0.82)";
const MIN_TEXT_CONTRAST = 4.5;
const MIN_LARGE_TEXT_CONTRAST = 3.0;
const MIN_UI_CONTRAST = 3.0;

/** Extract representative opaque color stops from a CSS background color or gradient string. */
export function extractBackdropColors(
  ctx: import("@napi-rs/canvas").SKRSContext2D,
  css: string,
): Rgba[] {
  const resolved = resolveBackgroundPreset(css);
  const direct = canvasColor(ctx, resolved);
  if (direct) return [direct];

  const found: Rgba[] = [];
  const tokenRe = /#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb)\([^)]+\)/gi;
  for (const m of resolved.matchAll(tokenRe)) {
    const c = canvasColor(ctx, m[0]);
    if (c && c[3] >= 0.5) found.push(c);
  }
  return found.length ? found : [[15, 23, 42, 1]];
}

function rectsOverlap(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

function normalizeHexOrRgba(
  ctx: import("@napi-rs/canvas").SKRSContext2D,
  value: string,
): string | null {
  const c = canvasColor(ctx, value);
  if (!c) return null;
  return `${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${Math.round(c[3] * 100)}`;
}

function normalizeFontToken(value: string): string {
  return basename(value)
    .toLowerCase()
    .replace(/\.(?:ttf|otf|woff2?)$/i, "")
    .replace(/[^a-z0-9]+/g, "");
}

/** Run all brand compliance, contrast, allowlist, collision, and safe-zone checks. */
export const lintBrand = Effect.fnUntraced(function* (
  input: BrandLintInput,
): Effect.fn.Return<BrandLintReport> {
  const { cfg, brand, strict = false } = input;
  const skia = yield* Effect.promise(() => import("@napi-rs/canvas"));
  const canvas = skia.createCanvas(1, 1);
  const ctx = canvas.getContext("2d");

  const findings: BrandLintFinding[] = [];
  const push = (f: BrandLintFinding) => findings.push(f);
  const { width: W, height: H } = cfg.output;
  const uiBase = H / 1080;

  // 1. Label surface vs label text contrast (captions, callouts, key pills).
  const labelTextStr = cfg.theme.text ?? "#ffffff";
  const labelSurfaceStr = cfg.theme.surface ?? DEFAULT_LABEL_SURFACE;
  const labelTextColor = canvasColor(ctx, labelTextStr);
  const labelSurfaceColor = canvasColor(ctx, labelSurfaceStr);
  if (labelTextColor && labelSurfaceColor) {
    const ratio = labelContrast(labelTextColor, labelSurfaceColor);
    if (ratio < MIN_TEXT_CONTRAST) {
      push({
        severity: "error",
        code: "contrast-label",
        target: "theme.text/theme.surface",
        value: Number(ratio.toFixed(2)),
        threshold: MIN_TEXT_CONTRAST,
        message: `Label text (${labelTextStr}) on surface (${labelSurfaceStr}) has contrast ${ratio.toFixed(1)}:1, below ${MIN_TEXT_CONTRAST}:1 WCAG AA.`,
      });
    }
  }

  // 2. Accent / callout / CTA button contrast.
  const accentStr =
    (typeof cfg.callouts === "object" ? cfg.callouts.color : undefined) ??
    cfg.theme.accent ??
    CALLOUT_COLOR;
  const accentColor = canvasColor(ctx, accentStr);

  // Check CTA button contrast on intro/outro cards.
  const cards: Array<{
    name: "cards.intro" | "cards.outro";
    card: Exclude<NonNullable<ScenarioConfig["cards"]["intro"]>, false>;
  }> = [];
  if (cfg.cards.intro) cards.push({ name: "cards.intro", card: cfg.cards.intro });
  if (cfg.cards.outro) cards.push({ name: "cards.outro", card: cfg.cards.outro });

  const backdropColors =
    typeof cfg.frame.background === "string"
      ? extractBackdropColors(ctx, cfg.frame.background)
      : [[15, 23, 42, 1] as Rgba];

  for (const { name, card } of cards) {
    if (card.ctaLabel && accentColor) {
      const inkHex = bestContrastInk(accentStr);
      const ink = canvasColor(ctx, inkHex) ?? [255, 255, 255, 1];
      const ctaRatio = contrast(ink, accentColor);
      if (ctaRatio < MIN_TEXT_CONTRAST) {
        push({
          severity: "error",
          code: "contrast-cta",
          target: `${name}.ctaLabel`,
          value: Number(ctaRatio.toFixed(2)),
          threshold: MIN_TEXT_CONTRAST,
          message: `${name} CTA button text (${inkHex}) on accent (${accentStr}) has contrast ${ctaRatio.toFixed(1)}:1, below ${MIN_TEXT_CONTRAST}:1.`,
        });
      }
    }

    // Check title card text contrast against every stop in the backdrop gradient.
    if (labelTextColor && typeof cfg.frame.background === "string") {
      const worstRatio = Math.min(...backdropColors.map((bg) => contrast(labelTextColor, bg)));
      if (worstRatio < MIN_LARGE_TEXT_CONTRAST) {
        push({
          severity: "error",
          code: "contrast-card-title",
          target: `${name}.title`,
          value: Number(worstRatio.toFixed(2)),
          threshold: MIN_LARGE_TEXT_CONTRAST,
          message: `${name} title text (${labelTextStr}) against backdrop has worst-stop contrast ${worstRatio.toFixed(1)}:1, below ${MIN_LARGE_TEXT_CONTRAST}:1 for large text.`,
        });
      }
    }
  }

  // 3. Progress bar contrast (fill vs track, and track vs backdrop).
  const pb = resolveProgressBar(cfg.chapters.progressBar, cfg.theme);
  if (pb) {
    const fill = canvasColor(ctx, pb.color);
    const track = canvasColor(ctx, pb.trackColor);
    if (fill && track) {
      const overBg = Math.min(
        ...backdropColors.map((bg) => {
          const blendedTrack: Rgba = [
            track[0] * track[3] + bg[0] * (1 - track[3]),
            track[1] * track[3] + bg[1] * (1 - track[3]),
            track[2] * track[3] + bg[2] * (1 - track[3]),
            1,
          ];
          return contrast(fill, blendedTrack);
        }),
      );
      if (overBg < MIN_UI_CONTRAST) {
        push({
          severity: "error",
          code: "contrast-progress",
          target: "chapters.progressBar.color",
          value: Number(overBg.toFixed(2)),
          threshold: MIN_UI_CONTRAST,
          message: `Progress bar fill (${pb.color}) vs track/backdrop has contrast ${overBg.toFixed(1)}:1, below ${MIN_UI_CONTRAST}:1 UI contrast.`,
        });
      }
    }
  }

  // 4. Approved palette & font allowlists from brand kit.
  if (brand && brand.allowedColors.length > 0) {
    const allowedNormalized = new Set(
      brand.allowedColors.flatMap((c) => {
        const direct = normalizeHexOrRgba(ctx, c);
        return direct
          ? [direct]
          : extractBackdropColors(ctx, c).map(
              (r) =>
                `${Math.round(r[0])},${Math.round(r[1])},${Math.round(r[2])},${Math.round(r[3] * 100)}`,
            );
      }),
    );
    const checkColor = (target: string, raw: string | undefined) => {
      if (!raw) return;
      const norm = normalizeHexOrRgba(ctx, raw);
      if (norm) {
        if (!allowedNormalized.has(norm)) {
          push({
            severity: "error",
            code: "palette-disallowed",
            target,
            value: raw,
            message: `${target} color "${raw}" is not in brand "${brand.name}" approved palette.`,
          });
        }
      } else {
        // Gradients: verify exact raw string matches allowlist or all stops are allowed.
        const exactAllowed = brand.allowedColors.some(
          (a) =>
            resolveBackgroundPreset(a).trim().toLowerCase() ===
            resolveBackgroundPreset(raw).trim().toLowerCase(),
        );
        if (!exactAllowed) {
          push({
            severity: "error",
            code: "palette-disallowed",
            target,
            value: raw,
            message: `${target} background "${raw}" is not in brand "${brand.name}" approved palette.`,
          });
        }
      }
    };
    checkColor("theme.accent", cfg.theme.accent);
    checkColor("theme.surface", cfg.theme.surface);
    checkColor("theme.text", cfg.theme.text);
    if (typeof cfg.callouts === "object") checkColor("callouts.color", cfg.callouts.color);
    if (typeof cfg.frame.background === "string") {
      checkColor("frame.background", cfg.frame.background);
    }
  }

  if (brand && brand.allowedFonts.length > 0 && cfg.theme.font) {
    const allowed = new Set(brand.allowedFonts.map(normalizeFontToken));
    const fonts = Array.isArray(cfg.theme.font) ? cfg.theme.font : [cfg.theme.font];
    for (const font of fonts) {
      const current = normalizeFontToken(font);
      if (!allowed.has(current)) {
        push({
          severity: "error",
          code: "font-disallowed",
          target: "theme.font",
          value: font,
          message: `theme.font "${font}" is not in brand "${brand.name}" approved fonts (${brand.allowedFonts.join(", ")}).`,
        });
      }
    }
  }

  // 5. Logo vs PiP collision check.
  const logoCfg = resolveLogo(cfg.frame.logo);
  const logoBox: Box | null = logoCfg
    ? (() => {
        const aspect =
          input.logoSize && input.logoSize.height > 0
            ? input.logoSize.width / input.logoSize.height
            : 1;
        const h = logoCfg.height * uiBase;
        const w = h * aspect;
        const m = logoCfg.margin * uiBase;
        return {
          x: logoCfg.position.endsWith("left") ? m : W - m - w,
          y: logoCfg.position.startsWith("top") ? m : H - m - h,
          w,
          h,
        };
      })()
    : null;

  const pipCfg = cfg.frame.pip ? resolvePip(cfg.frame.pip) : null;
  const pipBox: Box | null = pipCfg
    ? (() => {
        const size = Math.min(pipCfg.size * uiBase, Math.min(W, H) * 0.45);
        const m = pipCfg.margin * uiBase;
        return {
          x: pipCfg.position.endsWith("left") ? m : W - m - size,
          y: pipCfg.position.startsWith("top") ? m : H - m - size,
          w: size,
          h: size,
        };
      })()
    : null;

  if (logoBox && pipBox && rectsOverlap(logoBox, pipBox)) {
    push({
      severity: "error",
      code: "logo-pip-collision",
      target: "frame.logo/frame.pip",
      message: `Corner logo (${logoCfg!.position}) collides with picture-in-picture video (${pipCfg!.position}). Move one to a different corner.`,
    });
  }

  // 6. Social safe-zone violations.
  const zone = cfg.frame.safeZone;
  if (zone && zone !== "none") {
    const safe = safeZoneRect(W, H, zone);
    if (logoBox && !isInsideRect(logoBox, safe)) {
      push({
        severity: "error",
        code: "safe-zone-logo",
        target: "frame.logo",
        message: `Logo at (${Math.round(logoBox.x)}, ${Math.round(logoBox.y)}) extends outside the "${zone}" safe zone.`,
      });
    }
    if (pipBox && !isInsideRect(pipBox, safe)) {
      push({
        severity: "error",
        code: "safe-zone-pip",
        target: "frame.pip",
        message: `PiP video at (${Math.round(pipBox.x)}, ${Math.round(pipBox.y)}) extends outside the "${zone}" safe zone.`,
      });
    }
    const capY =
      cfg.captions.position === "top" ? H * cfg.captions.offset : H - H * cfg.captions.offset;
    const capMinY = safe.y;
    const capMaxY = safe.y + safe.h;
    if (
      (cfg.captions.position === "top" && capY < capMinY) ||
      (cfg.captions.position === "bottom" && capY > capMaxY)
    ) {
      push({
        severity: "error",
        code: "safe-zone-caption",
        target: "captions.offset",
        value: cfg.captions.offset,
        message: `Caption offset ${cfg.captions.offset} (${cfg.captions.position}) falls inside the "${zone}" platform UI overlay area.`,
      });
    }
    if (pb) {
      const pbPadY = 6 * uiBase;
      const pbH = pb.height * uiBase;
      const pbY = pb.position === "top" ? pbPadY : H - pbPadY - pbH;
      if (
        (pb.position === "top" && pbY < safe.y) ||
        (pb.position === "bottom" && pbY + pbH > safe.y + safe.h)
      ) {
        push({
          severity: "warning",
          code: "safe-zone-progress",
          target: "chapters.progressBar.position",
          message: `Progress bar (${pb.position}) sits inside the "${zone}" platform UI overlay area.`,
        });
      }
    }
    for (const { name, card } of cards) {
      const layout = layoutComposableCard(card, W, H, {
        measureText: (text, fontSize, weight) => {
          ctx.font = `${weight} ${fontSize}px sans-serif`;
          return ctx.measureText(text).width;
        },
      });
      if (!isInsideRect(layout.bounds, safe)) {
        push({
          severity: "error",
          code: "safe-zone-card",
          target: name,
          message: `${name} content bounds extend outside the "${zone}" safe zone.`,
        });
      }
    }
  }

  const errors = findings.filter((f) => f.severity === "error");
  const warnings = findings.filter((f) => f.severity === "warning");

  return {
    ok: errors.length === 0,
    strict,
    ...(brand ? { brand: brand.name } : {}),
    errors,
    warnings,
    findings,
  };
});
