import type { LayoutLog } from "../layout-log.js";
import type { ScenarioConfig, Rect } from "../types.js";
import { detectors, type AutoPii } from "./config.js";

export interface Match {
  id: string;
  value: string;
  index: number;
}
export function autoConfig(cfg: ScenarioConfig) {
  const r = cfg.redact;
  if (!r || Array.isArray(r)) return;
  const auto = r.auto ?? (r.style === "replace" && !r.targets?.length);
  return auto === true ? {} : auto || undefined;
}

// Keep the detector factory self-contained. The same code runs in Chromium and over saved metadata.
export function scanner(
  options: Exclude<AutoPii, boolean>,
  defaults: readonly (typeof detectors)[number][],
) {
  const patterns = {
    email: /(?<![\w.+-])[\w%+-]+(?:\.[\w%+-]+)*@(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,63}\b/gi,
    jwt: /\beyJ[\w-]{5,}\.[\w-]{4,}\.[\w-]{4,}(?![\w-])/g,
    apiKey: /\b(?:(?:sk_(?:live|test)_|gh[po]_)[\w-]{8,}|AKIA[A-Z0-9]{16})\b/g,
    stripe: /\b(?:cus|pi|sub)_[a-zA-Z0-9]{8,}(?:_secret_[\w-]+)?\b/g,
    creditCard: /(?<!\d[ -]?)\b[1-9](?:[ -]?\d){12,18}\b(?![ -]?\d)/g,
    phone:
      /(?<![\d+])(?:\+1[ .-]?)?(?:\([2-9]\d{2}\) ?|[2-9]\d{2}[ .-])[2-9]\d{2}[ .-]\d{4}\b|\+[1-9]\d{9,13}\b/g,
    ssn: /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g,
    ip: /(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\w.]\d|\w)/g,
    connectionString:
      /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|sqlserver):\/\/[^\s"'<>`()]+/gi,
  };
  const luhn = (value: string) => {
    const digits = value.replace(/\D/g, "");
    let sum = 0;
    for (let i = 0; i < digits.length; i++) {
      const d = Number(digits[digits.length - 1 - i]) * (i % 2 ? 2 : 1);
      sum += d > 9 ? d - 9 : d;
    }
    return sum % 10 === 0 && !/^(\d)\1+$/.test(digits);
  };
  const rules: { id: string; regex: RegExp; card?: boolean }[] = [
    ...new Set(options.rules ?? defaults),
  ].map((id) => ({ id, regex: patterns[id], card: id === "creditCard" }));
  for (const { id, pattern } of options.custom ?? [])
    rules.push({ id, regex: new RegExp(pattern, "g") });
  const allowed = new Set(options.allowlist);
  const scan = (text: string) => {
    const hits: Match[] = [];
    for (const { id, regex, card } of rules)
      for (const m of text.matchAll(regex)) {
        if (m[0] && !allowed.has(m[0]) && (!card || luhn(m[0])))
          hits.push({ id, index: m.index, value: m[0] });
      }
    hits.sort((a, b) => a.index - b.index || b.value.length - a.value.length);
    const deduped: Match[] = [];
    let end = -1;
    for (const hit of hits) {
      const hitEnd = hit.index + hit.value.length;
      if (hit.index < end && hitEnd <= end) continue;
      deduped.push(hit);
      if (hitEnd > end) end = hitEnd;
    }
    return deduped;
  };
  return { ids: rules.map((r) => r.id), scan };
}
export const createScanner = (auto: AutoPii = true) =>
  scanner(auto === true ? {} : auto || { rules: [] }, detectors);
export function scanUrl(url: string, scan: (text: string) => Match[]) {
  // Decode percent escapes without throwing on a stray '%' in a copied URL.
  return scan(url.replace(/%[\da-f]{2}/gi, (m) => String.fromCharCode(parseInt(m.slice(1), 16))));
}

/** Fall back to saved boxes for a rule first enabled at render time. */
export function layoutRules(cfg: ScenarioConfig, layout: LayoutLog | null) {
  const auto = autoConfig(cfg);
  const r = cfg.redact;
  if (
    !layout ||
    !auto ||
    (auto.mode ?? "blur") !== "blur" ||
    (r && !Array.isArray(r) && r.style === "replace")
  )
    return [];
  const detector = createScanner(auto);
  const samples = new Map<string, { t: number; rects: Rect[] }[]>();
  for (const { t, elements } of layout.snapshots) {
    const groups = new Map<string, Rect[]>();
    for (const e of elements)
      for (const { id } of detector.scan(e.name)) {
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id)!.push(e.box);
      }
    for (const id of new Set([...samples.keys(), ...groups.keys()])) {
      if (!samples.has(id)) samples.set(id, []);
      samples.get(id)!.push({ t, rects: groups.get(id) ?? [] });
    }
  }
  return [...samples];
}
