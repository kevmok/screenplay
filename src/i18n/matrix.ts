/**
 * Multi-locale matrix rendering: fan out localized video and subtitle outputs from a single
 * recorded take, caching voiceover clips under `voiceover/<locale>/`, leveraging `holdStill` so
 * longer German/Arabic narration never clips, and reusing `.render-cache/` for unchanged segments.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { Effect, ManagedRuntime } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type * as Worker from "effect/workers/Worker";
import { resolveConfig } from "../config.js";
import { ConfigError, RenderError, type BrowserError, type FfmpegError } from "../errors.js";
import type { Ffmpeg } from "../ffmpeg.js";
import {
  readManifest,
  render,
  RenderLayer,
  type RenderOptions,
  type RenderResult,
} from "../compositor/render.js";
import { sidecarFile, subtitleFormats } from "../compositor/subtitles.js";
import { voiceoverCacheDir } from "../compositor/voiceover.js";
import type { ScenarioConfig, TextDirection, UserScenarioConfig } from "../types.js";
import { findLocaleConfig, localeDirection, normalizeLocale } from "./catalog.js";

/** Parse `--locales all|en,de,ja,ar` against `cfg.i18n`. */
export const parseLocalesFlag = Effect.fnUntraced(function* (
  spec: string,
  cfg: Pick<ScenarioConfig, "i18n"> | Pick<UserScenarioConfig, "i18n">,
): Effect.fn.Return<string[], ConfigError> {
  const trimmed = spec.trim();
  if (!trimmed) {
    return yield* new ConfigError({
      message: "--locales is empty. Pass `all` or a comma-separated list such as `en,de,ja,ar`.",
      path: "i18n.locales",
    });
  }
  if (trimmed.toLowerCase() === "all") {
    const configured = Object.keys(cfg.i18n?.locales ?? {}).map(normalizeLocale);
    if (configured.length > 0) return [...new Set(configured)];
    if (cfg.i18n?.defaultLocale) return [normalizeLocale(cfg.i18n.defaultLocale)];
    return yield* new ConfigError({
      message:
        "--locales all requires i18n.locales (or i18n.defaultLocale) in the scenario or --config.",
      path: "i18n.locales",
    });
  }
  const list = trimmed
    .split(",")
    .map((s) => normalizeLocale(s))
    .filter(Boolean);
  if (!list.length) {
    return yield* new ConfigError({
      message: "--locales has no valid locale tags. Pass `all` or e.g. `en,de,ja,ar`.",
      path: "i18n.locales",
    });
  }
  return [...new Set(list)];
});

/** Insert `.<locale>` before the output file extension: `demo.mp4` -> `demo.de.mp4`. */
export function localizedOutputFile(baseFile: string, locale: string): string {
  const norm = normalizeLocale(locale);
  const dot = baseFile.lastIndexOf(".");
  const sep = Math.max(baseFile.lastIndexOf("/"), baseFile.lastIndexOf("\\"));
  if (dot > sep) return `${baseFile.slice(0, dot)}.${norm}${baseFile.slice(dot)}`;
  return `${baseFile}.${norm}`;
}

export interface LocaleMatrixEntry {
  locale: string;
  dir: TextDirection;
  outFile: string;
  voiceoverDir: string;
  subtitleFiles: string[];
  config: UserScenarioConfig;
}

export interface PlanLocaleMatrixOptions {
  recordingDir: string;
  locales: ReadonlyArray<string>;
  baseConfig: ScenarioConfig;
  overrides?: UserScenarioConfig;
  outFile?: string;
}

/** Build the deterministic per-locale render plan for a matrix fan-out. */
export function planLocaleMatrix(opts: PlanLocaleMatrixOptions): LocaleMatrixEntry[] {
  const dir = resolve(opts.recordingDir);
  const format = opts.baseConfig.output.format;
  const baseOut = opts.outFile ? resolve(opts.outFile) : join(dir, `output.${format}`);
  const seen = new Set<string>();
  const entries: LocaleMatrixEntry[] = [];

  for (const rawLocale of opts.locales) {
    const locale = normalizeLocale(rawLocale);
    if (!locale || seen.has(locale)) continue;
    seen.add(locale);

    const locCfg = findLocaleConfig(opts.baseConfig, locale);
    const direction = localeDirection(locale, locCfg);
    const outFile = localizedOutputFile(baseOut, locale);
    const subs = subtitleFormats(locCfg?.subtitles ?? opts.baseConfig.output.subtitles);
    const subtitleFiles = subs.map((fmt) => sidecarFile(baseOut, fmt, locale));
    const voiceoverDir = voiceoverCacheDir(dir, locale);

    const localeOverrides: UserScenarioConfig = {
      ...opts.overrides,
      browser: { ...opts.overrides?.browser, locale },
      ...(locCfg?.font !== undefined
        ? { theme: { ...opts.overrides?.theme, font: locCfg.font } }
        : {}),
      ...(locCfg?.subtitles !== undefined
        ? { output: { ...opts.overrides?.output, subtitles: locCfg.subtitles } }
        : {}),
      ...(locCfg?.voiceover !== undefined
        ? {
            voiceover:
              locCfg.voiceover === false
                ? false
                : {
                    ...(typeof opts.overrides?.voiceover === "object"
                      ? opts.overrides.voiceover
                      : {}),
                    ...(typeof locCfg.voiceover === "object" ? locCfg.voiceover : {}),
                  },
          }
        : {}),
    };

    entries.push({
      locale,
      dir: direction,
      outFile,
      voiceoverDir,
      subtitleFiles,
      config: localeOverrides,
    });
  }

  return entries;
}

export interface RenderLocalesOptions extends Omit<RenderOptions, "locale" | "noSaveLook"> {
  /** Locale list or `"all"` (resolved from `i18n.locales`). */
  locales: string | ReadonlyArray<string>;
}

export interface LocaleRenderResult {
  locale: string;
  dir: TextDirection;
  voiceoverDir: string;
  result: RenderResult;
}

export interface RenderLocalesResult {
  locales: LocaleRenderResult[];
  warnings: string[];
}

/**
 * Fan out localized renders from one recorded take. Reuses `.render-cache/` for unchanged video
 * segments and keeps voiceover clips partitioned per locale under `voiceover/<locale>/`.
 */
export const renderLocalesEffect = Effect.fn("i18n.renderLocales")(function* (
  opts: RenderLocalesOptions,
): Effect.fn.Return<
  RenderLocalesResult,
  RenderError | FfmpegError | BrowserError | ConfigError,
  Ffmpeg | Worker.WorkerPlatform | ChildProcessSpawner.ChildProcessSpawner
> {
  const dir = resolve(opts.recordingDir);
  const manifestPath = join(dir, "manifest.json");
  if (!existsSync(manifestPath)) {
    return yield* new RenderError({
      message: `No manifest.json in ${dir}`,
      recording: dir,
    });
  }
  const { manifest } = yield* readManifest(manifestPath, opts.resetLook);
  const baseConfig = resolveConfig(
    manifest.config,
    opts.resetLook ? undefined : manifest.renderConfig,
    opts.config,
  );
  const localeList =
    typeof opts.locales === "string"
      ? yield* parseLocalesFlag(opts.locales, baseConfig)
      : [...new Set(opts.locales.map(normalizeLocale).filter(Boolean))];
  if (!localeList.length) {
    return yield* new ConfigError({
      message: "renderLocales requires at least one locale.",
      path: "i18n.locales",
    });
  }

  const matrix = planLocaleMatrix({
    recordingDir: dir,
    locales: localeList,
    baseConfig,
    overrides: opts.config,
    outFile: opts.outFile,
  });
  const log = opts.log ?? (() => {});
  const results: LocaleRenderResult[] = [];
  const warnings: string[] = [];

  for (const entry of matrix) {
    log(`Rendering locale "${entry.locale}" (${entry.dir}) -> ${entry.outFile}`);
    const res = yield* render({
      ...opts,
      recordingDir: dir,
      outFile: entry.outFile,
      config: entry.config,
      locale: entry.locale,
      noSaveLook: true,
    });
    results.push({
      locale: entry.locale,
      dir: entry.dir,
      voiceoverDir: entry.voiceoverDir,
      result: res,
    });
    warnings.push(...res.warnings);
  }

  return { locales: results, warnings: [...new Set(warnings)] };
});

let localesRuntime:
  | ManagedRuntime.ManagedRuntime<
      Ffmpeg | Worker.WorkerPlatform | ChildProcessSpawner.ChildProcessSpawner,
      never
    >
  | undefined;

/** Promise facade for {@link renderLocalesEffect}, exported from the public SDK. */
export function renderLocales(opts: RenderLocalesOptions): Promise<RenderLocalesResult> {
  localesRuntime ??= ManagedRuntime.make(RenderLayer);
  return localesRuntime.runPromise(renderLocalesEffect(opts));
}
