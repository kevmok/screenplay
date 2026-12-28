/**
 * Locale-aware reading time budgets, subtitle CPS / line-length linting, and Unicode BiDi isolate
 * wrapping for WebVTT and SRT output.
 */
import type { Cue } from "../compositor/subtitles.js";
import { clamp } from "../motion.js";
import type { TextDirection } from "../schema/config.js";
import { isCjkLocale, isRtlLocale } from "./catalog.js";
import { containsCjk, containsLtr, containsRtl, visibleGraphemeCount } from "./segmenter.js";

/** Unicode BiDi isolate controls (UAX #9). */
export const LRI = "\u2066";
export const RLI = "\u2067";
export const PDI = "\u2069";

/** Target reading speed budgets (characters per second). */
export const CJK_READING_CPS = 5;
export const DEFAULT_READING_CPS = 16;

/** Warning thresholds for subtitle readability linting. */
export const CJK_WARN_CPS = 6;
export const DEFAULT_WARN_CPS = 20;
export const CJK_MAX_LINE_CHARS = 20;
export const DEFAULT_MAX_LINE_CHARS = 42;

/** True when `locale` (or auto-detected script in `text`) uses CJK reading budgets. */
export function usesCjkBudget(text: string, locale?: string): boolean {
  if (locale) return isCjkLocale(locale);
  if (!containsCjk(text)) return false;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/\s/u.test(ch)) continue;
    if (containsCjk(ch)) cjk++;
    else other++;
  }
  return cjk >= other && cjk > 0;
}

/** Reading speed budget in visible characters per second for `locale` (or detected script). */
export function readingCps(text: string, locale?: string): number {
  return usesCjkBudget(text, locale) ? CJK_READING_CPS : DEFAULT_READING_CPS;
}

/**
 * Minimum comfortable on-screen reading time in ms for `text` in `locale`.
 * Uses ~5 chars/sec for CJK (`ja`, `zh`, `ko`) and ~16 chars/sec for Latin, German, Arabic, etc.
 */
export function localeReadingTime(text: string, locale?: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 1800;
  const chars = visibleGraphemeCount(trimmed, locale);
  const cps = readingCps(trimmed, locale);
  return clamp(Math.round(900 + (chars / cps) * 1000), 1800, 8000);
}

export interface SubtitleWarning {
  cue: number;
  kind: "cps" | "line-length";
  value: number;
  limit: number;
  message: string;
}

export interface SubtitleLintOptions {
  maxCps?: number;
  maxLineChars?: number;
}

/**
 * Lint subtitle cues for excessive characters-per-second (CPS) or overly long lines using
 * script-appropriate thresholds (`ja`/`zh`/`ko` vs Latin/German/Arabic).
 */
export function lintSubtitleCues(
  cues: ReadonlyArray<Cue>,
  locale?: string,
  options: SubtitleLintOptions = {},
): SubtitleWarning[] {
  const warnings: SubtitleWarning[] = [];
  for (const [index, cue] of cues.entries()) {
    const cjk = usesCjkBudget(cue.text, locale);
    const maxCps = options.maxCps ?? (cjk ? CJK_WARN_CPS : DEFAULT_WARN_CPS);
    const maxLine = options.maxLineChars ?? (cjk ? CJK_MAX_LINE_CHARS : DEFAULT_MAX_LINE_CHARS);
    const durationSec = Math.max(0.001, (cue.end - cue.start) / 1000);
    const chars = visibleGraphemeCount(cue.text, locale);
    const cps = chars / durationSec;
    if (cps > maxCps) {
      warnings.push({
        cue: index + 1,
        kind: "cps",
        value: Number(cps.toFixed(1)),
        limit: maxCps,
        message: `Subtitle cue ${index + 1}${locale ? ` (${locale})` : ""} is ${cps.toFixed(1)} chars/s, above the ${maxCps} chars/s limit.`,
      });
    }
    for (const line of cue.text.split(/\r?\n/)) {
      const len = visibleGraphemeCount(line.trim(), locale);
      if (len > maxLine) {
        warnings.push({
          cue: index + 1,
          kind: "line-length",
          value: len,
          limit: maxLine,
          message: `Subtitle cue ${index + 1}${locale ? ` (${locale})` : ""} has a line of ${len} chars, above the ${maxLine}-char limit.`,
        });
        break;
      }
    }
  }
  return warnings;
}

/** Pattern matching embedded LTR tokens (Latin words, product names, URLs, numbers) inside RTL text. */
const LTR_RUN_RE =
  /[A-Za-z0-9\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF]+(?:[._:/@+\-'\s]+[A-Za-z0-9\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF]+)*/g;

/** Pattern matching embedded RTL runs (Arabic/Hebrew words & spaces between them) inside LTR text. */
const RTL_RUN_RE =
  /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\uFB1D-\uFDFF\uFE70-\uFEFC]+(?:\s+[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\uFB1D-\uFDFF\uFE70-\uFEFC]+)*/gu;

/**
 * Wrap mixed RTL+LTR segments with Unicode BiDi isolates (`\u2067...\u2069` for RTL,
 * `\u2066...\u2069` for LTR) so subtitle players render mixed directional cues accurately.
 * Leaves pure single-direction lines untouched (except avoiding double-wrapping already isolated text).
 */
export function isolateBidiLine(line: string, locale?: string, dir?: TextDirection): string {
  if (!line || line.includes(LRI) || line.includes(RLI)) return line;
  const hasRtl = containsRtl(line);
  const hasLtr = containsLtr(line);
  if (!hasRtl) return line;
  const rtlBase = dir ? dir === "rtl" : isRtlLocale(locale);
  if (rtlBase) {
    if (!hasLtr) return `${RLI}${line}${PDI}`;
    return `${RLI}${line.replace(LTR_RUN_RE, (m) => `${LRI}${m}${PDI}`)}${PDI}`;
  }
  if (!hasLtr) return line;
  return line.replace(RTL_RUN_RE, (m) => `${RLI}${m}${PDI}`);
}

/** Apply {@link isolateBidiLine} to each line of a multi-line subtitle cue. */
export function isolateBidi(text: string, locale?: string, dir?: TextDirection): string {
  return text
    .split(/\r?\n/)
    .map((line) => isolateBidiLine(line, locale, dir))
    .join("\n");
}
