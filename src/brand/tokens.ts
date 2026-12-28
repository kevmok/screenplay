/**
 * Design-token importers that turn W3C DTCG JSON, CSS custom properties, or Tailwind v4
 * `@theme` blocks into paired `light` and `dark` screenplay themes.
 */
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { Effect, Predicate, Schema } from "effect";
import { ConfigError, messageOf } from "../errors.js";
import { describeIssue } from "../schema/issue.js";

export type TokenFormat = "dtcg" | "css" | "tailwind";

export interface BrandLogoPair {
  light?: string;
  dark?: string;
}

export interface BrandThemeSlot {
  accent?: string;
  surface?: string;
  text?: string;
  radius?: number;
  font?: string;
  background?: string;
  logo?: BrandLogoPair;
  window?: { dark?: boolean };
}

export interface PairedBrandThemes {
  source: TokenFormat;
  light: BrandThemeSlot;
  dark: BrandThemeSlot;
  /** Unique color values discovered in the token source (for `--strict-brand` allowlists). */
  palette: string[];
  /** Unique font families/paths discovered in the token source (for `--strict-brand` allowlists). */
  fonts: string[];
}

const UnknownRecord = Schema.Record(Schema.String, Schema.Unknown);
const decodeJsonRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(UnknownRecord));

const COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb|color)\([^)]+\))$/;
const VAR_RE = /var\(\s*(--[\w-]+)(?:\s*,\s*([^)]+))?\s*\)/g;
const REF_RE = /^\{([^{}]+)\}$/;

function stripCssComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    if (src[i] === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    out += src[i++];
  }
  return out;
}

/** Parse a CSS length (`8px`, `0.5rem`, `12`) into px at 16px root size. */
export function parseRadiusValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "full" || trimmed === "pill") return 999;
  const m = /^(\d+(?:\.\d+)?)\s*(px|rem|em)?$/.exec(trimmed);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 0) return undefined;
  const unit = m[2] ?? "px";
  return unit === "rem" || unit === "em" ? n * 16 : n;
}

function normalizeFontValue(value: string): string {
  const first = value.split(",")[0]?.trim() ?? "";
  return first.replace(/^["']|["']$/g, "").trim();
}

function isColorLike(value: string): boolean {
  const trimmed = value.trim();
  if (COLOR_RE.test(trimmed)) return true;
  if (/^(?:linear|radial|conic)-gradient\(/i.test(trimmed)) return true;
  return false;
}

function resolveCssVars(
  value: string,
  primary: Map<string, string>,
  fallback?: Map<string, string>,
  seen = new Set<string>(),
): string {
  return value.replace(VAR_RE, (whole, name: string, fb?: string) => {
    if (seen.has(name)) return fb ? fb.trim() : whole;
    const raw = primary.get(name) ?? fallback?.get(name);
    if (raw === undefined) return fb ? fb.trim() : whole;
    const next = new Set(seen);
    next.add(name);
    return resolveCssVars(raw, primary, fallback, next);
  });
}

function matchesAny(key: string, needles: readonly string[]): boolean {
  return needles.some((n) => key === n || key.endsWith(`-${n}`) || key.includes(n));
}

function assignSemanticToken(
  slot: BrandThemeSlot,
  rawName: string,
  value: unknown,
  palette: Set<string>,
  fonts: Set<string>,
): void {
  const name = rawName
    .toLowerCase()
    .replace(/^--/, "")
    .replace(/[._/\s]+/g, "-")
    .replace(/^-+|-+$/g, "");

  if (typeof value === "number") {
    if (matchesAny(name, ["radius", "rounded", "border-radius"])) {
      const r = parseRadiusValue(value);
      if (r !== undefined && slot.radius === undefined) slot.radius = r;
    }
    return;
  }
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (!trimmed) return;

  const isFontKey = name.startsWith("font-") || name === "font" || name.includes("font-family");
  if (isFontKey && !/^(?:weight|size|style|leading|tracking)/.test(name.replace(/^font-/, ""))) {
    const cleaned = normalizeFontValue(trimmed);
    if (cleaned) {
      fonts.add(cleaned);
      if (
        slot.font === undefined &&
        (name === "font" ||
          name === "font-sans" ||
          name === "font-display" ||
          name === "font-brand" ||
          name === "font-body" ||
          name === "font-family" ||
          !name.includes("mono"))
      ) {
        slot.font = cleaned;
      }
    }
    return;
  }

  if (matchesAny(name, ["radius", "rounded", "border-radius"])) {
    const r = parseRadiusValue(trimmed);
    if (r !== undefined) {
      // Prefer base/md/card/lg radius over extremes when multiple radii exist.
      const isPreferred =
        name === "radius" ||
        name === "radius-md" ||
        name === "radius-lg" ||
        name === "radius-card" ||
        name === "border-radius";
      if (slot.radius === undefined || isPreferred) slot.radius = r;
    }
    return;
  }

  if (isColorLike(trimmed)) palette.add(trimmed);

  // Strip common Tailwind v4 / design system prefixes before slot matching.
  const stripped = name
    .replace(/^(?:color|brand|theme|ui|sp|screenplay)-/, "")
    .replace(/^bg-/, "background-");

  const setIfUnset = (key: "accent" | "surface" | "text" | "background", v: string) => {
    if (slot[key] === undefined) slot[key] = v;
  };
  const setPreferred = (
    key: "accent" | "surface" | "text" | "background",
    v: string,
    exact: boolean,
  ) => {
    if (slot[key] === undefined || exact) slot[key] = v;
  };

  if (
    stripped === "accent" ||
    stripped === "primary" ||
    stripped === "brand" ||
    stripped === "accent-500" ||
    stripped === "primary-500" ||
    stripped === "brand-500" ||
    stripped === "color-accent"
  ) {
    setPreferred("accent", trimmed, true);
  } else if (
    matchesAny(stripped, ["accent", "primary", "brand-primary"]) &&
    !stripped.includes("foreground") &&
    !stripped.includes("text") &&
    !stripped.includes("muted") &&
    !stripped.includes("surface")
  ) {
    setIfUnset("accent", trimmed);
  } else if (
    stripped === "surface" ||
    stripped === "card" ||
    stripped === "panel" ||
    stripped === "background-surface" ||
    stripped === "background-card" ||
    stripped === "popover"
  ) {
    setPreferred("surface", trimmed, true);
  } else if (
    matchesAny(stripped, ["surface", "card", "panel", "elevated", "popover"]) &&
    !stripped.includes("text") &&
    !stripped.includes("foreground") &&
    !stripped.includes("on-")
  ) {
    setIfUnset("surface", trimmed);
  } else if (
    stripped === "text" ||
    stripped === "foreground" ||
    stripped === "fg" ||
    stripped === "ink" ||
    stripped === "text-primary" ||
    stripped === "on-surface"
  ) {
    setPreferred("text", trimmed, true);
  } else if (
    matchesAny(stripped, ["foreground", "text-primary", "on-surface", "ink"]) ||
    stripped === "fg"
  ) {
    setIfUnset("text", trimmed);
  } else if (
    stripped === "background" ||
    stripped === "bg" ||
    stripped === "canvas" ||
    stripped === "backdrop" ||
    stripped === "background-default" ||
    stripped === "background-base" ||
    stripped === "background-page"
  ) {
    setPreferred("background", trimmed, true);
  } else if (
    matchesAny(stripped, ["background", "backdrop", "canvas"]) &&
    !stripped.includes("on-")
  ) {
    setIfUnset("background", trimmed);
  }
}

interface Block {
  selector: string;
  body: string;
}

/** Extract top-level CSS blocks, expanding `@media (prefers-color-scheme: dark)` blocks as dark selectors. */
function extractCssBlocks(css: string): Block[] {
  const clean = stripCssComments(css);
  const blocks: Block[] = [];
  let i = 0;

  while (i < clean.length) {
    const open = clean.indexOf("{", i);
    if (open < 0) break;
    const rawHeader = clean.slice(i, open);
    // Drop preceding at-statement lines such as `@import "tailwindcss";` before the block header.
    const lastSemi = rawHeader.lastIndexOf(";");
    const selector = (lastSemi >= 0 ? rawHeader.slice(lastSemi + 1) : rawHeader).trim();
    let depth = 1;
    let j = open + 1;
    while (j < clean.length && depth > 0) {
      if (clean[j] === "{") depth++;
      else if (clean[j] === "}") depth--;
      j++;
    }
    const body = clean.slice(open + 1, j - 1);
    if (/^@media\b[^{]*prefers-color-scheme\s*:\s*dark/i.test(selector)) {
      for (const inner of extractCssBlocks(body)) {
        blocks.push({
          selector: `${inner.selector} [prefers-color-scheme:dark]`,
          body: inner.body,
        });
      }
    } else if (/^@variant\s+dark\b/i.test(selector)) {
      blocks.push({ selector: ".dark", body });
    } else if (selector) {
      blocks.push({ selector, body });
    }
    i = j;
  }
  return blocks;
}

function parseDeclarations(body: string): Map<string, string> {
  const map = new Map<string, string>();
  const re = /(--[\w-]+)\s*:\s*([^;]+);?/g;
  for (const m of body.matchAll(re)) {
    const name = m[1]?.trim();
    const val = m[2]?.trim();
    if (name && val) map.set(name, val);
  }
  return map;
}

function isDarkSelector(selector: string): boolean {
  return /(?:^|[\s,])(?::root)?(?:\.dark|\[data-theme\s*=\s*["']?dark["']?\]|\[data-mode\s*=\s*["']?dark["']?\])|\bprefers-color-scheme\s*:\s*dark\b/i.test(
    selector,
  );
}

function isLightSelector(selector: string): boolean {
  return (
    !isDarkSelector(selector) &&
    /(?:^|[\s,])(?::root|html|:host|\.light|\[data-theme\s*=\s*["']?light["']?\]|\[data-mode\s*=\s*["']?light["']?\])/i.test(
      selector,
    )
  );
}

function isThemeAtRule(selector: string): boolean {
  return /^@theme(?:\s+(?:inline|static))?$/i.test(selector.trim());
}

/** Parse CSS custom properties (`:root`, `[data-theme="dark"]`, `.dark`) into paired light/dark themes. */
export function parseCssTokens(css: string): PairedBrandThemes {
  const blocks = extractCssBlocks(css);
  const lightVars = new Map<string, string>();
  const darkVars = new Map<string, string>();

  for (const b of blocks) {
    if (isDarkSelector(b.selector)) {
      for (const [k, v] of parseDeclarations(b.body)) darkVars.set(k, v);
    } else if (isLightSelector(b.selector) || isThemeAtRule(b.selector)) {
      for (const [k, v] of parseDeclarations(b.body)) lightVars.set(k, v);
    }
  }

  return buildPairedFromMaps("css", lightVars, darkVars);
}

/** Parse Tailwind v4 `@theme { --color-*; --font-*; --radius-*; }` blocks plus optional dark overrides. */
export function parseTailwindThemeTokens(css: string): PairedBrandThemes {
  const blocks = extractCssBlocks(css);
  const lightVars = new Map<string, string>();
  const darkVars = new Map<string, string>();

  for (const b of blocks) {
    if (isThemeAtRule(b.selector)) {
      for (const [k, v] of parseDeclarations(b.body)) lightVars.set(k, v);
    } else if (isDarkSelector(b.selector)) {
      for (const [k, v] of parseDeclarations(b.body)) darkVars.set(k, v);
    } else if (isLightSelector(b.selector)) {
      for (const [k, v] of parseDeclarations(b.body)) lightVars.set(k, v);
    }
  }

  return buildPairedFromMaps("tailwind", lightVars, darkVars);
}

function buildPairedFromMaps(
  source: TokenFormat,
  lightVars: Map<string, string>,
  darkVars: Map<string, string>,
): PairedBrandThemes {
  const palette = new Set<string>();
  const fonts = new Set<string>();
  const light: BrandThemeSlot = { window: { dark: false } };
  const dark: BrandThemeSlot = { window: { dark: true } };

  for (const [name, raw] of lightVars) {
    const val = resolveCssVars(raw, lightVars);
    assignSemanticToken(light, name, val, palette, fonts);
  }
  const mergedDark = new Map<string, string>([...lightVars, ...darkVars]);
  for (const [name, raw] of mergedDark) {
    const val = resolveCssVars(raw, darkVars, lightVars);
    assignSemanticToken(dark, name, val, palette, fonts);
  }

  return {
    source,
    light,
    dark,
    palette: [...palette],
    fonts: [...fonts],
  };
}

interface FlatDtcgToken {
  path: string[];
  value: unknown;
  type?: string;
  mode?: "light" | "dark";
}

function flattenDtcg(
  node: Record<string, unknown>,
  prefix: string[],
  inheritedType: string | undefined,
  inheritedMode: "light" | "dark" | undefined,
  out: FlatDtcgToken[],
  byPath: Map<string, unknown>,
): void {
  const nodeType = typeof node.$type === "string" ? node.$type : inheritedType;
  for (const [key, val] of Object.entries(node)) {
    if (key.startsWith("$")) continue;
    const nextPath = [...prefix, key];
    const dotPath = nextPath.join(".");
    const lower = key.toLowerCase();
    const mode = inheritedMode ?? (lower === "light" || lower === "dark" ? lower : undefined);

    if (Predicate.isObject(val) && !Array.isArray(val)) {
      const obj = val as Record<string, unknown>;
      if ("$value" in obj) {
        const tokenType = typeof obj.$type === "string" ? obj.$type : nodeType;
        const ext = Predicate.isObject(obj.$extensions)
          ? (obj.$extensions as Record<string, unknown>)
          : undefined;
        const modeExt =
          ext && Predicate.isObject(ext.mode)
            ? (ext.mode as Record<string, unknown>)
            : ext && Predicate.isObject(ext.modes)
              ? (ext.modes as Record<string, unknown>)
              : undefined;
        if (modeExt && ("light" in modeExt || "dark" in modeExt)) {
          if ("light" in modeExt) {
            out.push({ path: nextPath, value: modeExt.light, type: tokenType, mode: "light" });
          }
          if ("dark" in modeExt) {
            out.push({ path: nextPath, value: modeExt.dark, type: tokenType, mode: "dark" });
          }
          if (!("light" in modeExt)) {
            out.push({ path: nextPath, value: obj.$value, type: tokenType, mode: "light" });
          }
          byPath.set(dotPath, obj.$value);
        } else {
          out.push({ path: nextPath, value: obj.$value, type: tokenType, mode });
          byPath.set(dotPath, obj.$value);
        }
      } else {
        flattenDtcg(obj, nextPath, nodeType, mode, out, byPath);
      }
    }
  }
}

function resolveDtcgValue(
  value: unknown,
  byPath: Map<string, unknown>,
  seen = new Set<string>(),
): unknown {
  if (typeof value === "string") {
    const m = REF_RE.exec(value.trim());
    if (m) {
      const ref = m[1].trim();
      if (seen.has(ref)) return value;
      const target = byPath.get(ref);
      if (target !== undefined) {
        const next = new Set(seen);
        next.add(ref);
        return resolveDtcgValue(target, byPath, next);
      }
    }
  }
  if (Array.isArray(value)) {
    // DTCG fontFamily tokens may be arrays of family names.
    return value[0];
  }
  return value;
}

/** Parse W3C Design Tokens Community Group (`$value` / `$type`) JSON into paired light/dark themes. */
export const parseDtcgTokens = Effect.fnUntraced(function* (
  jsonText: string,
  sourceName = "DTCG tokens",
): Effect.fn.Return<PairedBrandThemes, ConfigError> {
  const root = yield* decodeJsonRecord(jsonText).pipe(
    Effect.mapError((e) => {
      const { text, path } = describeIssue(e.issue);
      return new ConfigError({ message: `${sourceName} is not valid JSON: ${text}.`, path });
    }),
  );

  const tokens: FlatDtcgToken[] = [];
  const byPath = new Map<string, unknown>();
  flattenDtcg(root, [], undefined, undefined, tokens, byPath);

  const palette = new Set<string>();
  const fonts = new Set<string>();
  const light: BrandThemeSlot = { window: { dark: false } };
  const dark: BrandThemeSlot = { window: { dark: true } };

  for (const tok of tokens) {
    const val = resolveDtcgValue(tok.value, byPath);
    const cleanedPath = tok.path.filter(
      (seg) => seg.toLowerCase() !== "light" && seg.toLowerCase() !== "dark",
    );
    const last = cleanedPath[cleanedPath.length - 1]?.toLowerCase() ?? "";
    const pathMode =
      tok.mode ?? (last.endsWith("-dark") ? "dark" : last.endsWith("-light") ? "light" : undefined);
    const semanticName = cleanedPath.join("-").replace(/-(?:light|dark)$/i, "");
    const effectiveName =
      tok.type === "fontFamily"
        ? `font-${semanticName}`
        : tok.type === "dimension" && /radius|round/i.test(semanticName)
          ? `radius-${semanticName}`
          : semanticName;

    if (pathMode === "dark") {
      assignSemanticToken(dark, effectiveName, val, palette, fonts);
    } else if (pathMode === "light") {
      assignSemanticToken(light, effectiveName, val, palette, fonts);
    } else {
      assignSemanticToken(light, effectiveName, val, palette, fonts);
      assignSemanticToken(dark, effectiveName, val, palette, fonts);
    }
  }

  return {
    source: "dtcg",
    light,
    dark,
    palette: [...palette],
    fonts: [...fonts],
  };
});

/** Auto-detect format (W3C DTCG JSON, Tailwind v4 `@theme`, or CSS custom properties) and parse. */
export const importDesignTokens = Effect.fnUntraced(function* (
  input: string,
  hint?: TokenFormat,
  sourceName?: string,
): Effect.fn.Return<PairedBrandThemes, ConfigError> {
  const trimmed = input.trim();
  const format: TokenFormat =
    hint ??
    (trimmed.startsWith("{")
      ? "dtcg"
      : /@theme(?:\s+(?:inline|static))?\s*\{/i.test(trimmed)
        ? "tailwind"
        : "css");

  if (format === "dtcg") return yield* parseDtcgTokens(input, sourceName);
  if (format === "tailwind") return parseTailwindThemeTokens(input);
  return parseCssTokens(input);
});

/** Read and parse a design-token file (`.json`, `.tokens.json`, `.css`). */
export const importDesignTokensFile = Effect.fnUntraced(function* (
  filePath: string,
  hint?: TokenFormat,
): Effect.fn.Return<PairedBrandThemes, ConfigError> {
  const content = yield* Effect.try({
    try: () => readFileSync(filePath, "utf8"),
    catch: (cause) =>
      new ConfigError({ message: `Could not read token file ${filePath}: ${messageOf(cause)}.` }),
  });
  const ext = extname(filePath).toLowerCase();
  const resolvedHint: TokenFormat | undefined = hint ?? (ext === ".json" ? "dtcg" : undefined);
  return yield* importDesignTokens(content, resolvedHint, filePath);
});
