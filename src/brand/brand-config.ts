/**
 * Workspace brand kit discovery, `extends` inheritance, path resolution, and theme projection.
 * Auto-discovers `screenplay.config.ts` / `screenplay.brand.json` walking up from a scenario
 * file or CWD.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Predicate, Schema } from "effect";
import { ConfigError, messageOf } from "../errors.js";
import { describeIssue } from "../schema/issue.js";
import type { UserScenarioConfig } from "../types.js";
import { importDesignTokensFile, type BrandLogoPair, type BrandThemeSlot } from "./tokens.js";

export const BRAND_CONFIG_FILES = [
  "screenplay.config.ts",
  "screenplay.config.mjs",
  "screenplay.config.js",
  "screenplay.brand.json",
] as const;

export const BrandLogoSpec = Schema.Union([
  Schema.String,
  Schema.Struct({
    light: Schema.optional(Schema.String),
    dark: Schema.optional(Schema.String),
  }),
]);
export type BrandLogoSpec = typeof BrandLogoSpec.Type;

export const BrandBackgroundSpec = Schema.Union([
  Schema.String,
  Schema.Struct({
    image: Schema.String,
    fit: Schema.optional(Schema.Literals(["cover", "contain"])),
  }),
]);
export type BrandBackgroundSpec = typeof BrandBackgroundSpec.Type;

export const BrandThemeOverride = Schema.Struct({
  accent: Schema.optional(Schema.String),
  surface: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  radius: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  font: Schema.optional(Schema.String),
  background: Schema.optional(BrandBackgroundSpec),
  logo: Schema.optional(Schema.String),
  window: Schema.optional(Schema.Struct({ dark: Schema.optional(Schema.Boolean) })),
});
export type BrandThemeOverride = typeof BrandThemeOverride.Type;

export const BrandKit = Schema.Struct({
  /** Parent brand name in the same workspace config to inherit from. */
  extends: Schema.optional(Schema.String),
  accent: Schema.optional(Schema.String),
  surface: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  radius: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  font: Schema.optional(Schema.String),
  background: Schema.optional(BrandBackgroundSpec),
  logo: Schema.optional(BrandLogoSpec),
  window: Schema.optional(Schema.Struct({ dark: Schema.optional(Schema.Boolean) })),
  /** Optional light-mode overrides. */
  light: Schema.optional(BrandThemeOverride),
  /** Optional dark-mode overrides. */
  dark: Schema.optional(BrandThemeOverride),
  /** Optional path to a W3C DTCG JSON, CSS custom-properties, or Tailwind v4 `@theme` file. */
  tokens: Schema.optional(Schema.String),
  /** Approved color allowlist for `--strict-brand` lint. */
  allowedColors: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  /** Approved font family/file allowlist for `--strict-brand` lint. */
  allowedFonts: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
});
export type BrandKit = typeof BrandKit.Type;

export const BrandWorkspaceConfig = Schema.Struct({
  defaultBrand: Schema.optional(Schema.String),
  brands: Schema.Record(Schema.String, BrandKit),
});
export type BrandWorkspaceConfig = typeof BrandWorkspaceConfig.Type;

const decodeWorkspace = Schema.decodeUnknownEffect(BrandWorkspaceConfig);
const decodeWorkspaceJson = Schema.decodeUnknownEffect(Schema.fromJsonString(BrandWorkspaceConfig));

export interface ResolvedBrandTheme {
  accent?: string;
  surface?: string;
  text?: string;
  radius?: number;
  font?: string;
  background?: BrandBackgroundSpec;
  logo?: string;
  window?: { dark?: boolean };
}

export interface ResolvedBrandKit {
  name: string;
  sourcePath: string;
  light: ResolvedBrandTheme;
  dark: ResolvedBrandTheme;
  logo: BrandLogoPair;
  allowedColors: string[];
  allowedFonts: string[];
}

/** Walk upward from `startDir` looking for `screenplay.config.ts` or `screenplay.brand.json`. */
export function discoverBrandConfig(startDir = process.cwd()): string | null {
  let dir = resolve(startDir);
  while (true) {
    for (const file of BRAND_CONFIG_FILES) {
      const candidate = join(dir, file);
      if (existsSync(candidate)) return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

let tsxRegistered = false;
async function ensureTsxLoader() {
  if (tsxRegistered) return;
  const [esm, cjs] = await Promise.all([import("tsx/esm/api"), import("tsx/cjs/api")]);
  esm.register();
  cjs.register();
  tsxRegistered = true;
}

let brandLoads = 0;

/** Load and Schema-validate a workspace brand config file (JSON or TS/JS module). */
export const loadBrandWorkspace = Effect.fnUntraced(function* (
  configPath: string,
): Effect.fn.Return<BrandWorkspaceConfig, ConfigError> {
  const abs = resolve(configPath);
  if (!existsSync(abs)) {
    return yield* new ConfigError({ message: `Brand config file not found: ${abs}.` });
  }
  const mapDecodeError = (e: { issue: Parameters<typeof describeIssue>[0] }) => {
    const { text, path } = describeIssue(e.issue);
    return new ConfigError({ message: `Brand config ${abs} is not valid: ${text}.`, path });
  };
  if (abs.toLowerCase().endsWith(".json")) {
    const raw = yield* Effect.try({
      try: () => readFileSync(abs, "utf8"),
      catch: (cause) =>
        new ConfigError({ message: `Could not read brand config ${abs}: ${messageOf(cause)}.` }),
    });
    return yield* decodeWorkspaceJson(raw).pipe(Effect.mapError(mapDecodeError));
  }

  const mod: unknown = yield* Effect.tryPromise({
    try: async () => {
      if (abs.endsWith(".ts") || abs.endsWith(".mts") || abs.endsWith(".cts")) {
        await ensureTsxLoader();
      }
      return import(`${pathToFileURL(abs).href}?brand-load=${++brandLoads}`);
    },
    catch: (cause) =>
      new ConfigError({ message: `Could not load brand config ${abs}: ${messageOf(cause)}.` }),
  });

  const exports = Predicate.isObject(mod) ? mod : {};
  const candidate =
    "default" in exports
      ? exports.default
      : "brandConfig" in exports
        ? exports.brandConfig
        : exports;
  return yield* decodeWorkspace(candidate).pipe(Effect.mapError(mapDecodeError));
});

const absFrom = (baseDir: string, p: string | undefined): string | undefined =>
  p && !isAbsolute(p) ? resolve(baseDir, p) : p;

function resolveBgFrom(
  bg: BrandBackgroundSpec | undefined,
  baseDir: string,
): BrandBackgroundSpec | undefined {
  if (!bg) return undefined;
  if (typeof bg === "string") return bg;
  return { ...bg, image: absFrom(baseDir, bg.image)! };
}

function mergeThemeSlot(
  base: ResolvedBrandTheme,
  patch: Partial<ResolvedBrandTheme> | undefined,
): ResolvedBrandTheme {
  if (!patch) return { ...base };
  return {
    ...base,
    ...(patch.accent !== undefined ? { accent: patch.accent } : {}),
    ...(patch.surface !== undefined ? { surface: patch.surface } : {}),
    ...(patch.text !== undefined ? { text: patch.text } : {}),
    ...(patch.radius !== undefined ? { radius: patch.radius } : {}),
    ...(patch.font !== undefined ? { font: patch.font } : {}),
    ...(patch.background !== undefined ? { background: patch.background } : {}),
    ...(patch.logo !== undefined ? { logo: patch.logo } : {}),
    ...(patch.window !== undefined ? { window: { ...base.window, ...patch.window } } : {}),
  };
}

function slotToResolved(slot: BrandThemeSlot | undefined): ResolvedBrandTheme {
  if (!slot) return {};
  return {
    ...(slot.accent !== undefined ? { accent: slot.accent } : {}),
    ...(slot.surface !== undefined ? { surface: slot.surface } : {}),
    ...(slot.text !== undefined ? { text: slot.text } : {}),
    ...(slot.radius !== undefined ? { radius: slot.radius } : {}),
    ...(slot.font !== undefined ? { font: slot.font } : {}),
    ...(slot.background !== undefined ? { background: slot.background } : {}),
    ...(slot.window !== undefined ? { window: { ...slot.window } } : {}),
  };
}

/**
 * Resolve a named brand kit (or `defaultBrand`) from a workspace config, applying `extends`
 * inheritance, optional token imports, and resolving relative font/logo/background paths.
 */
export const resolveBrandKit = Effect.fnUntraced(function* (
  workspace: BrandWorkspaceConfig,
  brandName: string | undefined,
  sourcePath: string,
): Effect.fn.Return<ResolvedBrandKit, ConfigError> {
  const name = brandName ?? workspace.defaultBrand;
  if (!name) {
    const names = Object.keys(workspace.brands);
    return yield* new ConfigError({
      message: `No brand selected and ${sourcePath} has no defaultBrand. Available brands: ${names.join(", ") || "none"}.`,
    });
  }
  if (!Object.hasOwn(workspace.brands, name)) {
    const names = Object.keys(workspace.brands);
    return yield* new ConfigError({
      message: `Brand "${name}" not found in ${sourcePath}. Available brands: ${names.join(", ") || "none"}.`,
    });
  }

  const baseDir = dirname(resolve(sourcePath));
  const chain: BrandKit[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined = name;
  while (cursor) {
    if (seen.has(cursor)) {
      return yield* new ConfigError({
        message: `Brand inheritance cycle detected involving "${cursor}" in ${sourcePath}.`,
      });
    }
    const kit: BrandKit | undefined = workspace.brands[cursor];
    if (!kit) {
      return yield* new ConfigError({
        message: `Brand "${name}" extends unknown brand "${cursor}" in ${sourcePath}.`,
      });
    }
    seen.add(cursor);
    chain.unshift(kit);
    cursor = kit.extends;
  }

  let light: ResolvedBrandTheme = { window: { dark: false } };
  let dark: ResolvedBrandTheme = { window: { dark: true } };
  const logo: BrandLogoPair = {};
  const allowedColors = new Set<string>();
  const allowedFonts = new Set<string>();

  for (const kit of chain) {
    if (kit.tokens) {
      const tokenPath = absFrom(baseDir, kit.tokens)!;
      const imported = yield* importDesignTokensFile(tokenPath);
      light = mergeThemeSlot(light, slotToResolved(imported.light));
      dark = mergeThemeSlot(dark, slotToResolved(imported.dark));
      for (const c of imported.palette) allowedColors.add(c);
      for (const f of imported.fonts) allowedFonts.add(f);
    }

    const baseLogoLight =
      typeof kit.logo === "string" ? absFrom(baseDir, kit.logo) : absFrom(baseDir, kit.logo?.light);
    const baseLogoDark =
      typeof kit.logo === "string" ? absFrom(baseDir, kit.logo) : absFrom(baseDir, kit.logo?.dark);

    if (baseLogoLight) logo.light = baseLogoLight;
    if (baseLogoDark) logo.dark = baseLogoDark;

    const shared: Partial<ResolvedBrandTheme> = {
      ...(kit.accent !== undefined ? { accent: kit.accent } : {}),
      ...(kit.surface !== undefined ? { surface: kit.surface } : {}),
      ...(kit.text !== undefined ? { text: kit.text } : {}),
      ...(kit.radius !== undefined ? { radius: kit.radius } : {}),
      ...(kit.font !== undefined ? { font: absFrom(baseDir, kit.font) } : {}),
      ...(kit.background !== undefined
        ? { background: resolveBgFrom(kit.background, baseDir) }
        : {}),
      ...(kit.window !== undefined ? { window: { ...kit.window } } : {}),
    };

    light = mergeThemeSlot(light, {
      ...shared,
      ...(baseLogoLight ? { logo: baseLogoLight } : {}),
    });
    dark = mergeThemeSlot(dark, {
      ...shared,
      ...(baseLogoDark ? { logo: baseLogoDark } : {}),
    });

    if (kit.light) {
      const l = kit.light;
      if (l.logo) logo.light = absFrom(baseDir, l.logo);
      light = mergeThemeSlot(light, {
        ...l,
        ...(l.font !== undefined ? { font: absFrom(baseDir, l.font) } : {}),
        ...(l.background !== undefined ? { background: resolveBgFrom(l.background, baseDir) } : {}),
        ...(l.logo !== undefined ? { logo: absFrom(baseDir, l.logo) } : {}),
      });
    }
    if (kit.dark) {
      const d = kit.dark;
      if (d.logo) logo.dark = absFrom(baseDir, d.logo);
      dark = mergeThemeSlot(dark, {
        ...d,
        ...(d.font !== undefined ? { font: absFrom(baseDir, d.font) } : {}),
        ...(d.background !== undefined ? { background: resolveBgFrom(d.background, baseDir) } : {}),
        ...(d.logo !== undefined ? { logo: absFrom(baseDir, d.logo) } : {}),
      });
    }

    for (const c of kit.allowedColors ?? []) allowedColors.add(c);
    for (const f of kit.allowedFonts ?? []) allowedFonts.add(f);
  }

  // Ensure derived brand theme colors/fonts are always part of the allowlist.
  for (const mode of [light, dark]) {
    if (mode.accent) allowedColors.add(mode.accent);
    if (mode.surface) allowedColors.add(mode.surface);
    if (mode.text) allowedColors.add(mode.text);
    if (typeof mode.background === "string") allowedColors.add(mode.background);
    if (mode.font) allowedFonts.add(mode.font);
  }

  return {
    name,
    sourcePath: resolve(sourcePath),
    light,
    dark,
    logo,
    allowedColors: [...allowedColors],
    allowedFonts: [...allowedFonts],
  };
});

/** Project a resolved brand kit for a given color scheme into a `UserScenarioConfig` patch. */
export function brandKitToConfig(
  brand: ResolvedBrandKit,
  scheme: "light" | "dark" = "dark",
): UserScenarioConfig {
  const mode = scheme === "dark" ? brand.dark : brand.light;
  const theme: NonNullable<UserScenarioConfig["theme"]> = {};
  if (mode.font !== undefined) theme.font = mode.font;
  if (mode.accent !== undefined) theme.accent = mode.accent;
  if (mode.surface !== undefined) theme.surface = mode.surface;
  if (mode.text !== undefined) theme.text = mode.text;
  if (mode.radius !== undefined) theme.radius = mode.radius;

  const frame: NonNullable<UserScenarioConfig["frame"]> = {};
  if (mode.background !== undefined) frame.background = mode.background;
  const logoPath = mode.logo ?? (scheme === "dark" ? brand.logo.dark : brand.logo.light);
  if (logoPath) frame.logo = logoPath;
  if (mode.window?.dark !== undefined) frame.window = { dark: mode.window.dark };

  return {
    brand: brand.name,
    ...(Object.keys(theme).length ? { theme } : {}),
    ...(Object.keys(frame).length ? { frame } : {}),
  };
}

/** Auto-discover and resolve a brand kit starting from `startDir`. Returns null if no brand file exists and no explicit `brandName` was asked for. */
export const loadBrandFor = Effect.fnUntraced(function* (
  startDir: string,
  brandName?: string,
): Effect.fn.Return<ResolvedBrandKit | null, ConfigError> {
  const file = discoverBrandConfig(startDir);
  if (!file) {
    if (brandName) {
      return yield* new ConfigError({
        message: `Brand "${brandName}" was requested, but no screenplay.config.ts or screenplay.brand.json was found walking up from ${resolve(startDir)}.`,
      });
    }
    return null;
  }
  const workspace = yield* loadBrandWorkspace(file);
  if (!brandName && !workspace.defaultBrand) return null;
  return yield* resolveBrandKit(workspace, brandName, file);
});
