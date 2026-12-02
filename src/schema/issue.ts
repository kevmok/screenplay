import { SchemaIssue } from "effect";

const toEntries = SchemaIssue.makeFormatterStandardSchemaV1();

/** `["events", 3, "x"]` as `events[3].x`. */
export function formatPath(
  path: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>,
): string {
  return path
    .map((segment, i) => {
      const key = typeof segment === "object" ? segment.key : segment;
      return typeof key === "number" ? `[${key}]` : i === 0 ? String(key) : `.${String(key)}`;
    })
    .join("");
}

const listed = (options: string[]) =>
  options.length < 2 ? options.join("") : `${options.slice(0, -1).join(", ")} or ${options.at(-1)}`;

/** Effect's "Expected a | b, got c" as "must be a or b, not c". */
function reword(message: string): string {
  if (message === "Missing key") return "is missing";
  const expected = /^Expected (.*?)(?:, got (.*))?$/s.exec(message);
  if (!expected) return message;
  // An optional key also takes undefined, which no one writes on purpose.
  const options = expected[1].split(" | ").filter((o) => o !== "undefined");
  return `must be ${listed(options)}${expected[2] ? `, not ${shortened(expected[2])}` : ""}`;
}

/** The value a key had, cut short: it may be a whole storage state, cookies and all. */
const shortened = (value: string) => (value.length > 60 ? `${value.slice(0, 57)}...` : value);

/**
 * A schema failure in plain words: where each problem is and what was expected. The first few
 * only; the rest show up once those are fixed.
 */
export function describeIssue(issue: SchemaIssue.Issue, max = 3): { text: string; path?: string } {
  const seen = new Set<string>();
  const problems: { where: string; what: string }[] = [];
  for (const { path, message } of toEntries(issue).issues) {
    const where = path?.length ? formatPath(path) : "";
    const what = reword(message);
    const key = `${where} ${what}`;
    if (seen.has(key)) continue;
    seen.add(key);
    problems.push({ where, what });
  }
  const text = problems
    .slice(0, max)
    .map((p) => (p.where ? `${p.where} ${p.what}` : `it ${p.what}`))
    .join("; ");
  const more = problems.length > max ? ` (and ${problems.length - max} more)` : "";
  return { text: text + more, path: problems[0]?.where || undefined };
}
