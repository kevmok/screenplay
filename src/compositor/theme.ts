/**
 * The look's `theme`: one brand for every overlay. Its colours and font are checked here, on the
 * main thread, before a frame is drawn, so a wrong file or colour stops the render with the key
 * that names it rather than drawing a video in the wrong font.
 */
import { existsSync, readFileSync } from "node:fs";
import { Effect } from "effect";
import { RenderError } from "../errors.js";
import type { ThemeConfig } from "../types.js";
import type { FrameInstruction } from "./draw.js";
import { readCharacterMap } from "./font-file.js";
import { menuText } from "./menus.js";
import { themeFace, themeFontPaths } from "./fonts.js";

type Canvas = typeof import("@napi-rs/canvas");

/** A callout's arrow or box when neither `callouts.color` nor the theme's accent sets one. */
export const CALLOUT_COLOR = "#ffb020";

/**
 * The theme's look for the labels (callouts, captions, key pills), in output px. Each key it
 * leaves out keeps the overlay's own: its dark glass, white text, round ends.
 */
export interface LabelLook {
  surface?: string;
  text?: string;
  radius?: number;
}

/** The compositor's `label`, scaled to an output `H` px tall, or nothing when the theme sets none of it. */
export function labelLook(theme: ThemeConfig, H: number): { label?: LabelLook } {
  const label: LabelLook = {};
  if (theme.surface) label.surface = theme.surface;
  if (theme.text) label.text = theme.text;
  if (theme.radius !== undefined) label.radius = theme.radius * (H / 1080);
  return Object.keys(label).length ? { label } : {};
}

/** Every character the overlays draw in a plan: captions, callouts, keys, cards and the window bar's URL. */
export function overlayText(instructions: FrameInstruction[], url: boolean): string {
  const seen = new Set<string>();
  const add = (s: string | undefined) => {
    if (s) for (const c of s) seen.add(c);
  };
  const visit = (f: FrameInstruction) => {
    add(f.caption?.text);
    for (const c of f.callouts ?? []) add(c.text);
    for (const g of f.hud?.groups ?? []) for (const k of g) add(k);
    add(f.card?.title);
    add(f.card?.subtitle);
    add(f.card?.badge);
    add(f.card?.ctaLabel);
    add(f.card?.ctaUrl);
    add(menuText(f.menus));
    if (url) add(f.url);
    if (f.fade) visit(f.fade.from);
  };
  for (const f of instructions) visit(f);
  return [...seen].join("");
}

/** The dark glass behind a label when the theme sets no surface, for the contrast check. */
const DEFAULT_SURFACE = "rgba(14,14,18,0.82)";

/** Small text needs 4.5:1 to read (WCAG AA). A label in a 960 px GIF is about 14 px. */
const MIN_CONTRAST = 4.5;

type Rgba = [number, number, number, number];

/** Read the unpremultiplied sRGB colour the compositor actually paints. */
export function canvasColor(
  ctx: import("@napi-rs/canvas").SKRSContext2D,
  value: string,
): Rgba | undefined {
  // The canvas ignores a colour it can't read, so one that leaves both of two others in place is no colour.
  const kept = ["#010203", "#040506"].every((probe) => {
    ctx.fillStyle = probe;
    ctx.fillStyle = value;
    return ctx.fillStyle === probe;
  });
  if (kept) return undefined;
  ctx.clearRect(0, 0, 1, 1);
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
  return [r, g, b, a / 255];
}

/** WCAG's contrast of two opaque colours, 1 to 21. */
export function contrast(a: Rgba, b: Rgba): number {
  const lum = ([r, g, bl]: Rgba) => {
    const ch = (v: number) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(bl);
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const over = (top: Rgba, under: Rgba): Rgba => {
  const a = top[3];
  return [
    top[0] * a + under[0] * (1 - a),
    top[1] * a + under[1] * (1 - a),
    top[2] * a + under[2] * (1 - a),
    1,
  ];
};

/**
 * How well the label text reads on its surface. A surface that lets the page show through is
 * judged over a white page and a black one, and the worse of the two counts.
 */
export function labelContrast(text: Rgba, surface: Rgba): number {
  return Math.min(
    ...(
      [
        [255, 255, 255, 1],
        [0, 0, 0, 1],
      ] as Rgba[]
    ).map((page) => {
      const behind = over(surface, page);
      return contrast(over(text, behind), behind);
    }),
  );
}

/** Families of theme fonts this process has loaded already, so a second render does not load them again. */
const loaded = new Set<string>();

/**
 * Check a look's theme against the take's `text`: every colour parses, and the font file is there,
 * loads, and has the text's letters and digits. Returns the warnings: label text that is hard to
 * read on its surface, and symbols the font lacks, which come from the bundled Inter instead.
 */
export const checkTheme = Effect.fnUntraced(function* (
  theme: ThemeConfig,
  text: string,
  canvas: Canvas,
  recording?: string,
) {
  const fail = (message: string) => new RenderError({ message, recording });
  const warnings: string[] = [];
  const ctx = canvas.createCanvas(1, 1).getContext("2d");
  const parse = (key: "accent" | "surface" | "text", value: string) => {
    const color = canvasColor(ctx, value);
    if (!color)
      return Effect.fail(
        fail(
          `theme.${key} is "${value}", which is not a CSS colour such as "#1f6feb" or "rgb(31 111 235)".`,
        ),
      );
    return Effect.succeed(color);
  };
  if (theme.accent) yield* parse("accent", theme.accent);
  const surface = theme.surface ? yield* parse("surface", theme.surface) : null;
  const fore = theme.text ? yield* parse("text", theme.text) : null;
  if (surface || fore) {
    const ratio = labelContrast(
      fore ?? [255, 255, 255, 1],
      surface ?? (yield* parse("surface", DEFAULT_SURFACE)),
    );
    if (ratio < MIN_CONTRAST) {
      warnings.push(
        `theme: label text ${theme.text ?? "#ffffff"} on ${theme.surface ?? "the dark label surface"} has a contrast of ${ratio.toFixed(1)}:1, under the ${MIN_CONTRAST}:1 small text needs to read. Make one of them darker or lighter.`,
      );
    }
  }

  const paths = themeFontPaths(theme.font);
  if (!paths.length) return warnings;
  const maps: { path: string; map: ReturnType<typeof readCharacterMap> }[] = [];
  for (const path of paths) {
    if (!existsSync(path)) {
      return yield* fail(
        `theme.font is ${path}, which is not there. A relative path in a scenario's config is found from the scenario's folder, and in --config from the folder screenplay runs in.`,
      );
    }
    const notFont = (why: string) =>
      fail(
        `theme.font is ${path}, which screenplay can't draw with: ${why}. Give a .ttf, .otf, .woff or .woff2 file.`,
      );
    const map = readCharacterMap(readFileSync(path));
    if ("error" in map) return yield* notFont(map.error);
    const face = themeFace(path);
    if (!loaded.has(face.family)) {
      if (!canvas.GlobalFonts.registerFromPath(path, face.family, { weight: face.weight }))
        return yield* notFont("Skia could not load it");
      loaded.add(face.family);
    }
    maps.push({ path, map });
  }
  const hasGlyph = (codePoint: number) =>
    maps.some(({ map }) => !("error" in map) && map.has(codePoint));
  const missing = [...text].filter((c) => !/\s/u.test(c) && !hasGlyph(c.codePointAt(0)!));
  const list = (cs: string[]) =>
    cs
      .slice(0, 12)
      .map((c) => `"${c}"`)
      .join(", ") + (cs.length > 12 ? ` and ${cs.length - 12} more` : "");
  const letters = missing.filter((c) => /[\p{L}\p{N}]/u.test(c));
  const fontLabel = paths.length === 1 ? paths[0] : `[${paths.join(", ")}]`;
  // A word with a letter from another font looks broken; a key symbol from Inter does not.
  if (letters.length)
    return yield* fail(
      `theme.font ${fontLabel} has no ${list(letters)}, which the take's overlays show. Give a font that has them, or drop theme.font to draw them in the bundled Inter.`,
    );
  if (missing.length)
    warnings.push(
      `theme.font ${fontLabel} has no ${list(missing)}, so the overlays draw those in the bundled Inter.`,
    );
  return warnings;
});
