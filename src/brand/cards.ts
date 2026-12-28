/**
 * Composable brand intro/outro CTA cards with optional logo, eyebrow badge pill,
 * CTA button + URL, and center/left alignment. Rendered cleanly on Skia canvas.
 */
import type { Box } from "../compositor/draw.js";
import type { TitleCard, TitleCardAlign } from "../types.js";

export interface CardDrawPayload {
  title: string;
  subtitle?: string;
  alpha: number;
  logo?: string;
  ctaLabel?: string;
  ctaUrl?: string;
  badge?: string;
  align?: TitleCardAlign;
}

/** True when a card uses any composable field beyond basic centered title + subtitle. */
export function hasComposableCardFields(
  card: Pick<TitleCard, "logo" | "ctaLabel" | "ctaUrl" | "badge" | "align"> | null | undefined,
): boolean {
  if (!card) return false;
  return Boolean(
    card.logo ||
    card.ctaLabel ||
    card.ctaUrl ||
    card.badge ||
    (card.align && card.align !== "center"),
  );
}

/** Pick white or dark slate text with higher WCAG luminance contrast on an RGB fill. */
export function bestContrastInk(hexOrCss: string): "#ffffff" | "#0f172a" {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hexOrCss.trim());
  if (!m) return "#ffffff";
  const raw = m[1];
  const full = raw.length === 3 ? raw[0] + raw[0] + raw[1] + raw[1] + raw[2] + raw[2] : raw;
  const r = parseInt(full.slice(0, 2), 16) / 255;
  const g = parseInt(full.slice(2, 4), 16) / 255;
  const b = parseInt(full.slice(4, 6), 16) / 255;
  const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const L = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  const whiteContrast = 1.05 / (L + 0.05);
  const darkContrast = (L + 0.05) / 0.05;
  return darkContrast > whiteContrast ? "#0f172a" : "#ffffff";
}

export interface ComposableCardLayout {
  align: TitleCardAlign;
  anchorX: number;
  maxWidth: number;
  badge?: { text: string; box: Box; fontSize: number };
  logo?: { box: Box };
  title: { lines: string[]; y: number; fontSize: number; lineHeight: number };
  subtitle?: { lines: string[]; y: number; fontSize: number; lineHeight: number };
  ctaButton?: { text: string; box: Box; fontSize: number };
  ctaUrl?: { text: string; y: number; fontSize: number };
  bounds: Box;
}

export interface LayoutCardOptions {
  /** Natural image dimensions of `card.logo`, when present. */
  logoSize?: { width: number; height: number };
  /** Measure text width at a given font size and weight. */
  measureText: (text: string, fontSize: number, weight: number) => number;
  /** Safe margin fraction when left-aligned. Default 0.1. */
  leftMarginFraction?: number;
}

function wrapLines(
  text: string,
  maxW: number,
  fontSize: number,
  weight: number,
  measure: LayoutCardOptions["measureText"],
): string[] {
  const lines: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/)) {
      const next = line ? `${line} ${word}` : word;
      if (line && measure(next, fontSize, weight) > maxW) {
        lines.push(line);
        line = word;
      } else {
        line = next;
      }
    }
    if (line || lines.length === 0) lines.push(line);
  }
  return lines;
}

/**
 * Pure geometry solver for composable brand intro/outro CTA cards.
 * Shared by the Skia renderer and the `--strict-brand` safe-zone linter.
 */
export function layoutComposableCard(
  card: Pick<
    CardDrawPayload,
    "title" | "subtitle" | "logo" | "ctaLabel" | "ctaUrl" | "badge" | "align"
  >,
  W: number,
  H: number,
  opts: LayoutCardOptions,
): ComposableCardLayout {
  const align: TitleCardAlign = card.align ?? "center";
  const isLeft = align === "left";
  const marginX = Math.round(W * (opts.leftMarginFraction ?? 0.1));
  const maxWidth = isLeft ? Math.round(W * 0.78) : Math.round(W * 0.8);
  const anchorX = isLeft ? marginX : W / 2;

  const badgeFs = Math.max(12, Math.round(H * 0.022));
  const titleFs = Math.max(20, Math.round(H * 0.068));
  const subFs = Math.max(14, Math.round(H * 0.03));
  const ctaFs = Math.max(14, Math.round(H * 0.028));
  const urlFs = Math.max(12, Math.round(H * 0.022));

  const titleLh = titleFs * 1.15;
  const subLh = subFs * 1.35;

  const gap = Math.round(H * 0.026);
  const logoH = Math.round(H * 0.065);
  const logoAspect =
    opts.logoSize && opts.logoSize.height > 0 ? opts.logoSize.width / opts.logoSize.height : 1;
  const logoW = Math.min(maxWidth * 0.45, Math.round(logoH * logoAspect));

  const badgeText = card.badge?.trim().toUpperCase();
  const badgePadX = badgeFs * 0.9;
  const badgePadY = badgeFs * 0.42;
  const badgeW = badgeText ? opts.measureText(badgeText, badgeFs, 700) + badgePadX * 2 : 0;
  const badgeH = badgeText ? badgeFs * 1.2 + badgePadY * 2 : 0;

  const titleLines = wrapLines(card.title, maxWidth, titleFs, 700, opts.measureText);
  const subLines = card.subtitle
    ? wrapLines(card.subtitle, isLeft ? maxWidth : W * 0.7, subFs, 500, opts.measureText)
    : [];

  const ctaLabel = card.ctaLabel?.trim();
  const ctaPadX = ctaFs * 1.15;
  const ctaPadY = ctaFs * 0.58;
  const ctaW = ctaLabel ? opts.measureText(ctaLabel, ctaFs, 700) + ctaPadX * 2 : 0;
  const ctaH = ctaLabel ? ctaFs * 1.2 + ctaPadY * 2 : 0;

  const ctaUrl = card.ctaUrl?.trim();
  const urlH = ctaUrl ? urlFs * 1.3 : 0;

  // Compute total stacked height to vertically center the whole lockup.
  const pieces: number[] = [];
  if (card.logo) pieces.push(logoH);
  if (badgeText) pieces.push(badgeH);
  pieces.push(titleLines.length * titleLh);
  if (subLines.length) pieces.push(subLines.length * subLh);
  if (ctaLabel) pieces.push(ctaH);
  if (ctaUrl) pieces.push(urlH);
  const totalH = pieces.reduce((a, b) => a + b, 0) + Math.max(0, pieces.length - 1) * gap;

  let y = Math.round((H - totalH) / 2);
  let minX = isLeft ? anchorX : W / 2;
  let maxX = isLeft ? anchorX : W / 2;
  const topY = y;

  const expandX = (x0: number, w: number) => {
    minX = Math.min(minX, x0);
    maxX = Math.max(maxX, x0 + w);
  };

  let logo: ComposableCardLayout["logo"];
  if (card.logo) {
    const lx = isLeft ? anchorX : (W - logoW) / 2;
    logo = { box: { x: lx, y, w: logoW, h: logoH } };
    expandX(lx, logoW);
    y += logoH + gap;
  }

  let badge: ComposableCardLayout["badge"];
  if (badgeText) {
    const bx = isLeft ? anchorX : (W - badgeW) / 2;
    badge = { text: badgeText, box: { x: bx, y, w: badgeW, h: badgeH }, fontSize: badgeFs };
    expandX(bx, badgeW);
    y += badgeH + gap;
  }

  const titleStartY = y;
  const titleW = Math.max(...titleLines.map((l) => opts.measureText(l, titleFs, 700)), 0);
  expandX(isLeft ? anchorX : (W - titleW) / 2, titleW);
  y += titleLines.length * titleLh;

  let subtitle: ComposableCardLayout["subtitle"];
  if (subLines.length) {
    y += gap;
    subtitle = { lines: subLines, y, fontSize: subFs, lineHeight: subLh };
    const subW = Math.max(...subLines.map((l) => opts.measureText(l, subFs, 500)), 0);
    expandX(isLeft ? anchorX : (W - subW) / 2, subW);
    y += subLines.length * subLh;
  }

  let ctaButton: ComposableCardLayout["ctaButton"];
  if (ctaLabel) {
    y += gap * 1.15;
    const cx = isLeft ? anchorX : (W - ctaW) / 2;
    ctaButton = { text: ctaLabel, box: { x: cx, y, w: ctaW, h: ctaH }, fontSize: ctaFs };
    expandX(cx, ctaW);
    y += ctaH;
  }

  let urlEntry: ComposableCardLayout["ctaUrl"];
  if (ctaUrl) {
    y += ctaLabel ? Math.round(gap * 0.55) : gap;
    const uw = opts.measureText(ctaUrl, urlFs, 500);
    expandX(isLeft ? anchorX : (W - uw) / 2, uw);
    urlEntry = { text: ctaUrl, y, fontSize: urlFs };
    y += urlH;
  }

  return {
    align,
    anchorX,
    maxWidth,
    logo,
    badge,
    title: { lines: titleLines, y: titleStartY, fontSize: titleFs, lineHeight: titleLh },
    subtitle,
    ctaButton,
    ctaUrl: urlEntry,
    bounds: { x: minX, y: topY, w: Math.max(0, maxX - minX), h: Math.max(0, y - topY) },
  };
}

/** Render a composable brand intro/outro CTA card onto a Skia 2D context. */
export function drawComposableCard(
  ctx: import("@napi-rs/canvas").SKRSContext2D,
  env: {
    bg?: unknown;
    width: number;
    height: number;
    font: string;
    accent: string;
    text?: string;
    radius?: number;
    cardLogo?: { width: number; height: number } & Record<string, unknown>;
  },
  card: CardDrawPayload,
): void {
  const { width: W, height: H } = env;
  ctx.save();
  ctx.globalAlpha = Math.min(1, Math.max(0, card.alpha));

  if (env.bg) {
    ctx.drawImage(env.bg as Parameters<typeof ctx.drawImage>[0], 0, 0, W, H);
  } else {
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, W, H);
  }

  const measureText = (text: string, fontSize: number, weight: number) => {
    ctx.font = `${weight} ${fontSize}px ${env.font}`;
    return ctx.measureText(text).width;
  };

  const layout = layoutComposableCard(card, W, H, {
    logoSize: env.cardLogo ? { width: env.cardLogo.width, height: env.cardLogo.height } : undefined,
    measureText,
  });

  const textColor = env.text ?? "#ffffff";
  const ctaInk = bestContrastInk(env.accent);
  const pillRadius = env.radius !== undefined ? Math.min(env.radius * (H / 1080), 999) : 999;

  ctx.textBaseline = "middle";
  ctx.textAlign = layout.align === "left" ? "left" : "center";

  // Optional logo image.
  if (layout.logo && env.cardLogo) {
    const { x, y, w, h } = layout.logo.box;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(env.cardLogo as unknown as Parameters<typeof ctx.drawImage>[0], x, y, w, h);
  }

  // Optional eyebrow badge pill.
  if (layout.badge) {
    const { x, y, w, h } = layout.badge.box;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, Math.min(h / 2, pillRadius));
    ctx.fillStyle = env.accent;
    ctx.globalAlpha = Math.min(1, Math.max(0, card.alpha)) * 0.2;
    ctx.fill();
    ctx.strokeStyle = env.accent;
    ctx.lineWidth = Math.max(1, H * 0.002);
    ctx.globalAlpha = Math.min(1, Math.max(0, card.alpha)) * 0.72;
    ctx.stroke();
    ctx.globalAlpha = Math.min(1, Math.max(0, card.alpha));
    ctx.fillStyle = env.accent;
    ctx.font = `700 ${layout.badge.fontSize}px ${env.font}`;
    ctx.textAlign = "center";
    ctx.fillText(layout.badge.text, x + w / 2, y + h / 2 + 1);
    ctx.textAlign = layout.align === "left" ? "left" : "center";
  }

  // Title.
  ctx.fillStyle = textColor;
  ctx.font = `700 ${layout.title.fontSize}px ${env.font}`;
  let ty = layout.title.y;
  for (const line of layout.title.lines) {
    ctx.fillText(line, layout.anchorX, ty + layout.title.lineHeight / 2);
    ty += layout.title.lineHeight;
  }

  // Subtitle.
  if (layout.subtitle) {
    ctx.fillStyle = textColor;
    ctx.globalAlpha = Math.min(1, Math.max(0, card.alpha)) * 0.78;
    ctx.font = `500 ${layout.subtitle.fontSize}px ${env.font}`;
    let sy = layout.subtitle.y;
    for (const line of layout.subtitle.lines) {
      ctx.fillText(line, layout.anchorX, sy + layout.subtitle.lineHeight / 2);
      sy += layout.subtitle.lineHeight;
    }
    ctx.globalAlpha = Math.min(1, Math.max(0, card.alpha));
  }

  // CTA button pill.
  if (layout.ctaButton) {
    const { x, y, w, h } = layout.ctaButton.box;
    const br = Math.min(h / 2, env.radius !== undefined ? env.radius * (H / 1080) : h / 2);
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, br);
    ctx.fillStyle = env.accent;
    ctx.fill();
    ctx.fillStyle = ctaInk;
    ctx.font = `700 ${layout.ctaButton.fontSize}px ${env.font}`;
    ctx.textAlign = "center";
    ctx.fillText(layout.ctaButton.text, x + w / 2, y + h / 2 + 1);
    ctx.textAlign = layout.align === "left" ? "left" : "center";
  }

  // CTA URL line.
  if (layout.ctaUrl) {
    ctx.fillStyle = textColor;
    ctx.globalAlpha = Math.min(1, Math.max(0, card.alpha)) * 0.7;
    ctx.font = `500 ${layout.ctaUrl.fontSize}px ${env.font}`;
    ctx.fillText(
      layout.ctaUrl.text,
      layout.anchorX,
      layout.ctaUrl.y + layout.ctaUrl.fontSize * 0.65,
    );
  }

  ctx.restore();
}
