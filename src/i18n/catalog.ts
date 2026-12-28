/**
 * Locale-keyed targets, translation catalogs, and active-locale context.
 *
 * `t(key, fallback?)` resolves against the active locale context (set via `withLocaleContext` or
 * `setActiveLocale`) and falls back through BCP 47 subtags (`zh-Hant-TW` -> `zh-Hant` -> `zh`),
 * then `defaultLocale`, then `fallback`, then `key`.
 *
 * During post-capture `render --locale <loc>`, `localizeOverlayEdits` and `localizeManifest`
 * translate caption, callout, say, and title card text via direct key lookup or reverse lookup
 * from the source/default locale without re-recording the take.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { Effect, Predicate, Schema } from "effect";
import { ConfigError, messageOf } from "../errors.js";
import { I18nCatalog, type LocaleConfig, type TextDirection } from "../schema/config.js";
import { describeIssue } from "../schema/issue.js";
import type { CardsConfig, Edit, RecordingManifest, ScenarioConfig } from "../types.js";

const RTL_LANGS = new Set(["ar", "he", "iw", "fa", "ur", "yi", "ps", "sd", "ug", "ku", "dv"]);
const CJK_LANGS = new Set(["ja", "zh", "ko", "yue", "wuu", "nan"]);

/** Normalize a locale tag: trim whitespace and convert `_` to `-`. */
export function normalizeLocale(locale: string): string {
  return locale.trim().replace(/_/g, "-");
}

/** Primary BCP 47 language subtag, lowercased (e.g. `"zh-Hant-TW"` -> `"zh"`). */
export function primaryLanguage(locale?: string): string {
  if (!locale) return "";
  return normalizeLocale(locale).split("-")[0]?.toLowerCase() ?? "";
}

/** True when `locale` (or its explicit `LocaleConfig.dir`) is right-to-left. */
export function isRtlLocale(locale?: string, localeConfig?: Pick<LocaleConfig, "dir">): boolean {
  if (localeConfig?.dir) return localeConfig.dir === "rtl";
  return RTL_LANGS.has(primaryLanguage(locale));
}

/** Resolved writing direction (`"ltr"` or `"rtl"`) for a locale. */
export function localeDirection(
  locale?: string,
  localeConfig?: Pick<LocaleConfig, "dir">,
): TextDirection {
  return isRtlLocale(locale, localeConfig) ? "rtl" : "ltr";
}

/** True when `locale` is a CJK locale (`ja`, `zh`, `ko`, etc.). */
export function isCjkLocale(locale?: string): boolean {
  return CJK_LANGS.has(primaryLanguage(locale));
}

/** BCP 47 fallback chain from most-specific to base language (e.g. `["zh-Hant-TW", "zh-Hant", "zh"]`). */
export function localeFallbackChain(locale?: string, defaultLocale?: string): string[] {
  const seen = new Set<string>();
  const add = (tag: string | undefined) => {
    if (!tag) return;
    const norm = normalizeLocale(tag);
    if (!norm) return;
    const parts = norm.split("-");
    for (let i = parts.length; i >= 1; i--) {
      seen.add(parts.slice(0, i).join("-"));
    }
  };
  add(locale);
  add(defaultLocale);
  return [...seen];
}

/** Find a locale's dictionary inside `catalog`, matching case-insensitively on BCP 47 tags. */
export function findLocaleDict(
  catalog: I18nCatalog,
  locale: string,
): Record<string, string> | undefined {
  if (Object.hasOwn(catalog, locale)) return catalog[locale];
  const lower = normalizeLocale(locale).toLowerCase();
  for (const [k, dict] of Object.entries(catalog)) {
    if (normalizeLocale(k).toLowerCase() === lower) return dict;
  }
  return undefined;
}

/** Look up `key` in `catalog` along the BCP 47 fallback chain for `locale` -> `defaultLocale`. */
export function lookupCatalogKey(
  catalog: I18nCatalog | undefined,
  locale: string | undefined,
  key: string,
  defaultLocale?: string,
): string | undefined {
  if (!catalog) return undefined;
  for (const candidate of localeFallbackChain(locale, defaultLocale)) {
    const dict = findLocaleDict(catalog, candidate);
    if (dict && Object.hasOwn(dict, key)) return dict[key];
  }
  return undefined;
}

/** Resolve a translation key against `catalog` and `locale`, with optional fallback string. */
export function resolveTranslation(
  catalog: I18nCatalog | undefined,
  locale: string | undefined,
  key: string,
  fallback?: string,
  defaultLocale?: string,
): string {
  return lookupCatalogKey(catalog, locale, key, defaultLocale) ?? fallback ?? key;
}

// ---------------------------------------------------------------------------
// Scoped active locale context for `t()`
// ---------------------------------------------------------------------------

export interface LocaleContext {
  locale?: string;
  defaultLocale?: string;
  catalog?: I18nCatalog;
}

const storage = new AsyncLocalStorage<LocaleContext>();
let ambientContext: LocaleContext = {};

/** Set the ambient locale context used by `t()` when not inside `withLocaleContext`. */
export function setActiveLocale(ctx: LocaleContext): void {
  ambientContext = {
    ...(ctx.locale !== undefined ? { locale: normalizeLocale(ctx.locale) } : {}),
    ...(ctx.defaultLocale !== undefined
      ? { defaultLocale: normalizeLocale(ctx.defaultLocale) }
      : {}),
    ...(ctx.catalog !== undefined ? { catalog: ctx.catalog } : {}),
  };
}

/** The active locale context (scoped `AsyncLocalStorage` wins over ambient). */
export function getActiveLocale(): LocaleContext {
  return storage.getStore() ?? ambientContext;
}

/** Run `fn` with a scoped locale context (safe for concurrent renders across locales). */
export function withLocaleContext<T>(ctx: LocaleContext, fn: () => T): T {
  const normalized: LocaleContext = {
    ...(ctx.locale !== undefined ? { locale: normalizeLocale(ctx.locale) } : {}),
    ...(ctx.defaultLocale !== undefined
      ? { defaultLocale: normalizeLocale(ctx.defaultLocale) }
      : {}),
    ...(ctx.catalog !== undefined ? { catalog: ctx.catalog } : {}),
  };
  return storage.run(normalized, fn);
}

/**
 * Translate a catalog key against the active locale context.
 *
 * Usable anywhere a string is accepted: `{ role: "button", name: t("promote.btn") }`,
 * `s.caption(t("step1"))`, `s.say(t("narration1"))`, callouts, and title cards.
 */
export function t(key: string, fallback?: string): string {
  const ctx = getActiveLocale();
  return resolveTranslation(ctx.catalog, ctx.locale, key, fallback, ctx.defaultLocale);
}

// ---------------------------------------------------------------------------
// Catalog loading and schema validation
// ---------------------------------------------------------------------------

const decodeCatalogJson = Schema.decodeUnknownEffect(Schema.fromJsonString(I18nCatalog));
const decodeCatalogObject = Schema.decodeUnknownEffect(I18nCatalog);

/**
 * Load and validate a translation catalog from an inline object or JSON file path.
 * Uses Effect `Schema` decoding and fails with `ConfigError` on invalid input.
 */
export const loadCatalog = Effect.fn("i18n.loadCatalog")(function* (
  source: string | I18nCatalog | undefined,
  baseDir: string = process.cwd(),
): Effect.fn.Return<I18nCatalog | undefined, ConfigError> {
  if (source === undefined) return undefined;
  if (!Predicate.isString(source)) {
    return yield* decodeCatalogObject(source, { errors: "all", reportInput: true }).pipe(
      Effect.mapError((e) => {
        const { text, path } = describeIssue(e.issue);
        return new ConfigError({
          message: `i18n.catalog is not valid: ${text}.`,
          path: path ? `i18n.catalog.${path}` : "i18n.catalog",
        });
      }),
    );
  }
  const file = isAbsolute(source) ? source : resolve(baseDir, source);
  if (!existsSync(file)) {
    return yield* new ConfigError({
      message: `i18n.catalog file not found: ${file}.`,
      path: "i18n.catalog",
    });
  }
  const raw = yield* Effect.try({
    try: () => readFileSync(file, "utf8"),
    catch: (cause) =>
      new ConfigError({
        message: `Could not read i18n.catalog ${file}: ${messageOf(cause)}.`,
        path: "i18n.catalog",
      }),
  });
  return yield* decodeCatalogJson(raw, { errors: "all", reportInput: true }).pipe(
    Effect.mapError((e) => {
      const { text, path } = describeIssue(e.issue);
      return new ConfigError({
        message: `i18n.catalog ${file} is not valid JSON catalog: ${text}.`,
        path: path ? `i18n.catalog.${path}` : "i18n.catalog",
      });
    }),
  );
});

// ---------------------------------------------------------------------------
// Reverse lookup and post-capture localization
// ---------------------------------------------------------------------------

/**
 * Build a reverse map (`source text -> key`) from the source/default locale (plus any remaining
 * locales as secondary fallback) so takes recorded with resolved English text can be re-rendered
 * in any other locale without re-recording.
 */
export function buildReverseLookup(
  catalog: I18nCatalog,
  defaultLocale?: string,
): Map<string, string> {
  const reverse = new Map<string, string>();
  const ordered = [
    ...(defaultLocale ? [defaultLocale] : []),
    ...Object.keys(catalog).filter((loc) => loc !== defaultLocale),
  ];
  for (const loc of ordered) {
    const dict = findLocaleDict(catalog, loc);
    if (!dict) continue;
    for (const [key, value] of Object.entries(dict)) {
      if (!reverse.has(value)) reverse.set(value, key);
    }
  }
  return reverse;
}

/**
 * Resolve `text` for `locale`:
 * 1. If `text` is a direct key in `catalog` along `locale`'s fallback chain, return its translation.
 * 2. Otherwise, if `text` matches a value in the reverse lookup (`defaultLocale` first), return
 *    the translation for that key in `locale`.
 * 3. Otherwise, return `text` unchanged.
 */
export function resolveLocaleText(
  text: string,
  catalog: I18nCatalog | undefined,
  locale: string | undefined,
  defaultLocale?: string,
  reverse?: ReadonlyMap<string, string>,
): string {
  if (!catalog || !locale) return text;
  const direct = lookupCatalogKey(catalog, locale, text, defaultLocale);
  if (direct !== undefined) return direct;
  const map = reverse ?? buildReverseLookup(catalog, defaultLocale);
  const key = map.get(text);
  if (key !== undefined) {
    return lookupCatalogKey(catalog, locale, key, defaultLocale) ?? text;
  }
  return text;
}

/** Resolve locale keys inside a string/role/text target using `catalog` and `locale`. */
export function resolveLocalizedTarget<T>(
  target: T,
  catalog: I18nCatalog | undefined,
  locale: string | undefined,
  defaultLocale?: string,
): T {
  if (!catalog || !locale || !Predicate.isObject(target)) return target;
  const rev = buildReverseLookup(catalog, defaultLocale);
  const record = target as Record<string, unknown>;
  if (Predicate.isString(record.name)) {
    const next = resolveLocaleText(record.name, catalog, locale, defaultLocale, rev);
    if (next !== record.name) {
      return { ...record, name: next } as T;
    }
  }
  if (Predicate.isString(record.text)) {
    const next = resolveLocaleText(record.text, catalog, locale, defaultLocale, rev);
    if (next !== record.text) {
      return { ...record, text: next } as T;
    }
  }
  return target;
}

/** Generate post-capture `Edit[]` entries translating captions and callouts to `locale`. */
export function localizeOverlayEdits(
  manifest: Pick<RecordingManifest, "events">,
  catalog: I18nCatalog,
  locale: string,
  defaultLocale?: string,
): Edit[] {
  const rev = buildReverseLookup(catalog, defaultLocale);
  const edits: Edit[] = [];
  const sorted = [...manifest.events].sort((a, b) => a.t - b.t);

  let captionIndex = 0;
  for (const e of sorted) {
    if (e.type !== "caption" || !e.text) continue;
    captionIndex++;
    const next = resolveLocaleText(e.text, catalog, locale, defaultLocale, rev);
    if (next !== e.text) edits.push({ caption: captionIndex, text: next });
  }

  let calloutIndex = 0;
  for (const e of sorted) {
    if (e.type !== "callout") continue;
    calloutIndex++;
    const next = resolveLocaleText(e.text, catalog, locale, defaultLocale, rev);
    if (next !== e.text) edits.push({ callout: calloutIndex, text: next });
  }

  return edits;
}

/** Translate intro/outro title cards for `locale` without mutating the original object. */
export function localizeCards(
  cards: CardsConfig,
  catalog: I18nCatalog | undefined,
  locale: string | undefined,
  defaultLocale?: string,
): CardsConfig {
  if (!catalog || !locale) return cards;
  const rev = buildReverseLookup(catalog, defaultLocale);
  const tr = (card: CardsConfig["intro"]) => {
    if (!card) return card;
    return {
      ...card,
      title: resolveLocaleText(card.title, catalog, locale, defaultLocale, rev),
      ...(card.subtitle !== undefined
        ? { subtitle: resolveLocaleText(card.subtitle, catalog, locale, defaultLocale, rev) }
        : {}),
    };
  };
  return {
    ...(cards.intro !== undefined ? { intro: tr(cards.intro) } : {}),
    ...(cards.outro !== undefined ? { outro: tr(cards.outro) } : {}),
  };
}

/**
 * Return a shallow-copied manifest with `caption`, `say`, and `callout` event text translated to
 * `locale` so post-capture rendering can localize narration and overlays without modifying disk.
 */
export function localizeManifest(
  manifest: RecordingManifest,
  catalog: I18nCatalog | undefined,
  locale: string | undefined,
  defaultLocale?: string,
): RecordingManifest {
  if (!catalog || !locale) return manifest;
  const rev = buildReverseLookup(catalog, defaultLocale);
  let changed = false;
  const events = manifest.events.map((e) => {
    if (e.type === "caption" && e.text) {
      const next = resolveLocaleText(e.text, catalog, locale, defaultLocale, rev);
      if (next !== e.text) {
        changed = true;
        return { ...e, text: next };
      }
    } else if (e.type === "say") {
      const next = resolveLocaleText(e.text, catalog, locale, defaultLocale, rev);
      if (next !== e.text) {
        changed = true;
        return { ...e, text: next };
      }
    } else if (e.type === "callout") {
      const next = resolveLocaleText(e.text, catalog, locale, defaultLocale, rev);
      if (next !== e.text) {
        changed = true;
        return { ...e, text: next };
      }
    }
    return e;
  });
  return changed ? { ...manifest, events } : manifest;
}

/** Look up `LocaleConfig` for `locale` with BCP 47 fallback (e.g. `de-AT` -> `de`). */
export function findLocaleConfig(
  cfg: Pick<ScenarioConfig, "i18n">,
  locale: string,
): LocaleConfig | undefined {
  const locales = cfg.i18n?.locales;
  if (!locales) return undefined;
  for (const tag of localeFallbackChain(locale)) {
    if (Object.hasOwn(locales, tag)) return locales[tag];
    const lower = tag.toLowerCase();
    for (const [k, v] of Object.entries(locales)) {
      if (normalizeLocale(k).toLowerCase() === lower) return v;
    }
  }
  return undefined;
}

/** Return a copy of `cfg` with `i18n.locales[locale]` overrides applied (font, voiceover, subtitles, browser.locale). */
export function applyLocaleConfig(cfg: ScenarioConfig, locale: string | undefined): ScenarioConfig {
  if (!locale) return cfg;
  const loc = findLocaleConfig(cfg, locale);
  const voiceover =
    loc?.voiceover === undefined
      ? cfg.voiceover
      : loc.voiceover === false
        ? false
        : {
            ...(typeof cfg.voiceover === "object" ? cfg.voiceover : {}),
            ...(typeof loc.voiceover === "object" ? loc.voiceover : {}),
          };
  return {
    ...cfg,
    browser: { ...cfg.browser, locale: normalizeLocale(locale) },
    ...(loc?.font !== undefined ? { theme: { ...cfg.theme, font: loc.font } } : {}),
    ...(loc?.subtitles !== undefined
      ? { output: { ...cfg.output, subtitles: loc.subtitles } }
      : {}),
    voiceover,
  };
}
