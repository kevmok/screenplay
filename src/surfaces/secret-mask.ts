import { StepError } from "../errors.js";
import { createScanner, type Match } from "../privacy/auto-pii.js";
import { Option, Schema } from "effect";
import { TerminalConfig } from "./config.js";

const invalid = () =>
  new StepError({
    step: "terminal",
    message:
      "Cannot mask terminal secrets. Check the environment names, literals and regular expressions.",
  });
const decodeTerminal = Schema.decodeOption(TerminalConfig, { onExcessProperty: "error" });
const builtin = createScanner({ rules: ["apiKey", "jwt", "stripe"] });

export function secretRules(config: TerminalConfig) {
  if (Option.isNone(decodeTerminal(config))) throw invalid();
  const { env = [], literals = {}, regex = {} } = config.secrets ?? {};
  const values = new Map(Object.entries(literals));
  for (const key of env) {
    const value = config.env?.[key] ?? process.env[key];
    if (!value || values.has(key)) throw invalid();
    values.set(key, value);
  }
  const patterns = Object.entries(regex).map(([id, source]) => {
    try {
      const re = new RegExp(source, "gu");
      if (re.test("")) throw invalid();
      return { id, re };
    } catch {
      // RegExp errors can quote the secret itself.
      throw invalid();
    }
  });
  for (const [id, value] of [...values, ...Object.entries(regex)]) {
    if (
      !/^[\w.-]+$/.test(id) ||
      !value ||
      Array.from(value).some((ch) => ch < " " || ch === "\x7f")
    )
      throw invalid();
  }
  return { values, patterns };
}

// Serialized into Chromium's isolated world as well as used by the VT emulator.
export function secretMatches(
  text: string,
  values: Map<string, string>,
  patterns: { id: string; re: RegExp }[],
  scan: (text: string) => Match[],
) {
  const hits = scan(text);
  for (const [id, value] of values)
    for (let i = text.indexOf(value); i >= 0; i = text.indexOf(value, i + 1))
      hits.push({ id, index: i, value });
  for (const { id, re } of patterns)
    for (const m of text.matchAll(re)) hits.push({ id, index: m.index, value: m[0] });
  return hits;
}

// A soft wrap is still one logical line. Offsets throughout the scanner are UTF-16,
// so map them back to cells only after taking the union of overlapping matches.
export function secretMask(config: TerminalConfig) {
  const { values, patterns } = secretRules(config);
  return (text: string, open: boolean) => {
    const hits: (Match & { provisional?: boolean })[] = secretMatches(
      text,
      values,
      patterns,
      builtin.scan,
    );
    if (hits.some((hit) => !hit.value)) throw invalid();
    if (open && text) {
      for (const [id, value] of values) {
        // A frame between writes must not expose the beginning of a literal.
        for (let n = Math.min(value.length - 1, text.length); n > 0; n--) {
          if (text.endsWith(value.slice(0, n))) {
            hits.push({ id, index: text.length - n, value: text.slice(-n), provisional: true });
            break;
          }
        }
      }
      // Arbitrary regexes have no bounded lookbehind. Withhold an unfinished
      // line until a line feed or EOF makes the match decidable.
      if (patterns.length) return [{ id: "pending", index: 0, value: text, provisional: true }];
      const pending = /\b(sk_|gh[po]_|AKIA|eyJ|(?:cus|pi|sub)_)[\w.-]*$/.exec(text);
      if (pending)
        hits.push({
          id:
            pending[1] === "eyJ"
              ? "jwt"
              : /^(?:cus|pi|sub)_/.test(pending[1])
                ? "stripe"
                : "apiKey",
          index: pending.index,
          value: pending[0],
          provisional: true,
        });
    }
    const merged: typeof hits = [];
    for (const hit of hits.sort((a, b) => a.index - b.index || b.value.length - a.value.length)) {
      const prev = merged.at(-1);
      if (prev && prev.index + prev.value.length > hit.index) {
        prev.value = text.slice(
          prev.index,
          Math.max(prev.index + prev.value.length, hit.index + hit.value.length),
        );
      } else merged.push(hit);
    }
    return merged;
  };
}

/** Mask a complete value before highlighting or sending it across a process boundary. */
export function maskText(config: TerminalConfig) {
  const scan = secretMask(config);
  return (text: string) => {
    for (const hit of scan(text, false).reverse())
      text =
        text.slice(0, hit.index) + `[secret:${hit.id}]` + text.slice(hit.index + hit.value.length);
    return text;
  };
}
