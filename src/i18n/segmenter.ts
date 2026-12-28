/**
 * Script-aware text segmentation, East Asian display width estimation, and overflow-safe line
 * wrapping using `Intl.Segmenter` with grapheme fallback. Plain JS so per-frame draw loops stay
 * fast without Effect overhead.
 */

const wordSegmenters = new Map<string, Intl.Segmenter>();
const graphemeSegmenters = new Map<string, Intl.Segmenter>();

function getWordSegmenter(locale?: string): Intl.Segmenter {
  const key = locale ?? "";
  let seg = wordSegmenters.get(key);
  if (!seg) {
    seg = new Intl.Segmenter(locale || undefined, { granularity: "word" });
    wordSegmenters.set(key, seg);
  }
  return seg;
}

function getGraphemeSegmenter(locale?: string): Intl.Segmenter {
  const key = locale ?? "";
  let seg = graphemeSegmenters.get(key);
  if (!seg) {
    seg = new Intl.Segmenter(locale || undefined, { granularity: "grapheme" });
    graphemeSegmenters.set(key, seg);
  }
  return seg;
}

/** CJK punctuation characters that should avoid starting a new wrapped line when space permits. */
const NO_LINE_START = new Set([
  "。",
  "、",
  "，",
  "．",
  "！",
  "？",
  "：",
  "；",
  "）",
  "」",
  "』",
  "】",
  "》",
  "〉",
  "〕",
  "｝",
  "］",
  "…",
  "‥",
  "ー",
  "・",
  ")",
  "]",
  "}",
  ",",
  ".",
  "!",
  "?",
  ":",
  ";",
]);

const CJK_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF00-\uFFEF]/u;

const RTL_RE =
  /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\uFB1D-\uFDFF\uFE70-\uFEFC]/u;

const COMBINING_RE = /^\p{Mark}$/u;

/** True when `text` contains Han, Hiragana, Katakana, Hangul, or fullwidth CJK punctuation. */
export function containsCjk(text: string): boolean {
  return CJK_RE.test(text);
}

/** True when `text` contains RTL script characters (Arabic, Hebrew, Syriac, etc.). */
export function containsRtl(text: string): boolean {
  return RTL_RE.test(text);
}

/** True when `text` contains ASCII/Latin/Cyrillic/Greek strong LTR letters or digits. */
export function containsLtr(text: string): boolean {
  return /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}0-9]/u.test(text);
}

/**
 * East Asian width approximation in terminal/em columns:
 * - `0` for zero-width controls, BiDi isolates/marks, and combining marks
 * - `2` for East Asian Wide / Fullwidth CJK ideographs, kana, Hangul, fullwidth forms
 * - `1` for narrow/neutral characters (Latin, Arabic, Hebrew, ASCII)
 */
export function eastAsianWidth(codePoint: number): 0 | 1 | 2 {
  if (
    codePoint === 0x061c ||
    codePoint === 0xfeff ||
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2060 && codePoint <= 0x2069)
  ) {
    return 0;
  }
  const ch = String.fromCodePoint(codePoint);
  if (COMBINING_RE.test(ch)) return 0;

  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    codePoint === 0x2329 ||
    codePoint === 0x232a ||
    (codePoint >= 0x2e80 && codePoint <= 0x303e) ||
    (codePoint >= 0x3040 && codePoint <= 0x3247) ||
    (codePoint >= 0x3250 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xa960 && codePoint <= 0xa97f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1f64f) ||
    (codePoint >= 0x1f900 && codePoint <= 0x1f9ff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Total East Asian column width of `text` (CJK = 2, Latin/Arabic = 1, combining/BiDi = 0). */
export function displayWidth(text: string): number {
  let total = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) total += eastAsianWidth(cp);
  }
  return total;
}

/** Estimate rendered pixel width of `text` at `fontSize` before Skia/CoreText measurement. */
export function estimateTextWidth(text: string, fontSize: number): number {
  let em = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    const w = eastAsianWidth(cp);
    if (w === 2) em += 1.0;
    else if (w === 1) em += 0.56;
  }
  return em * fontSize;
}

/** Split `text` into Unicode word/whitespace/punctuation segments using `Intl.Segmenter`. */
export function segmentWords(text: string, locale?: string): string[] {
  const out: string[] = [];
  for (const part of getWordSegmenter(locale).segment(text)) {
    out.push(part.segment);
  }
  return out;
}

/** Split `text` into Unicode extended grapheme clusters using `Intl.Segmenter`. */
export function segmentGraphemes(text: string, locale?: string): string[] {
  const out: string[] = [];
  for (const part of getGraphemeSegmenter(locale).segment(text)) {
    out.push(part.segment);
  }
  return out;
}

/** Count visible (non-whitespace, non-control) grapheme clusters in `text`. */
export function visibleGraphemeCount(text: string, locale?: string): number {
  let count = 0;
  for (const g of segmentGraphemes(text, locale)) {
    if (/\s/u.test(g)) continue;
    const cp = g.codePointAt(0);
    if (cp !== undefined && eastAsianWidth(cp) === 0 && g.length === 1) continue;
    count++;
  }
  return count;
}

/** Break a single token that exceeds `maxW` along grapheme cluster boundaries so it never overflows. */
function breakOversizedToken(
  measure: (s: string) => number,
  token: string,
  maxW: number,
  locale?: string,
): string[] {
  const graphemes = segmentGraphemes(token, locale);
  if (graphemes.length <= 1) return [token];
  const chunks: string[] = [];
  let cur = "";
  for (const g of graphemes) {
    const next = cur + g;
    if (cur && measure(next) > maxW) {
      chunks.push(cur);
      cur = g;
    } else {
      cur = next;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

/**
 * Wrap `text` into lines that fit within `maxW` according to `measure`, using `Intl.Segmenter`
 * word boundaries for Latin, German, CJK, Arabic, and Hebrew, and falling back to grapheme
 * cluster breaking when an individual word exceeds `maxW` (so CJK pills and long compound words
 * never overflow their containers).
 */
export function wrapText(
  measure: (s: string) => number,
  text: string,
  maxW: number,
  locale?: string,
): string[] {
  const limit = Math.max(0, maxW);
  const lines: string[] = [];

  for (const para of text.split(/\r?\n/)) {
    if (!para) {
      lines.push("");
      continue;
    }
    const tokens = segmentWords(para, locale);
    let line = "";
    let pendingSpace = "";

    const flushLine = () => {
      if (line.length > 0) lines.push(line.trimEnd());
      line = "";
      pendingSpace = "";
    };

    for (const token of tokens) {
      if (/^\s+$/u.test(token)) {
        if (line.length > 0) pendingSpace += " ";
        continue;
      }

      const candidate = line.length > 0 ? line + pendingSpace + token : token;
      if (measure(candidate) <= limit) {
        line = candidate;
        pendingSpace = "";
        continue;
      }

      // If this token is CJK closing punctuation and the previous line already ended with room
      // or a single token exceeded maxW, push/break cleanly without overflowing `limit`.
      if (
        line.length > 0 &&
        token.length === 1 &&
        NO_LINE_START.has(token) &&
        measure(line + token) <= limit
      ) {
        line += token;
        pendingSpace = "";
        continue;
      }

      if (line.length > 0) flushLine();
      if (measure(token) <= limit) {
        line = token;
      } else {
        const parts = breakOversizedToken(measure, token, limit, locale);
        for (let i = 0; i < parts.length - 1; i++) {
          lines.push(parts[i]);
        }
        line = parts[parts.length - 1] ?? "";
      }
    }

    if (line.length > 0 || lines.length === 0 || para.trim() === "") {
      lines.push(line.trimEnd());
    }
  }

  return lines.length > 0 ? lines : [""];
}
