export type SyntheticKind =
  | "name"
  | "email"
  | "domain"
  | "company"
  | "currency"
  | "apiKey"
  | "connectionString"
  | "avatar"
  | "auto";
export interface SubstituteRule {
  selector: string;
  kind: SyntheticKind;
  /** Link fields that describe one person even when their original values differ. */
  key?: string;
}

// A persona is a function of identity, never of traversal order or how often a component remounts.
export function synthetic(
  kind: SyntheticKind,
  value: string,
  seed: string | number = 0,
  key?: string,
): string {
  const identity = (key ?? value).trim().toLowerCase();
  let h = 2166136261;
  for (const c of seed + "\0" + identity) h = Math.imul(h ^ c.codePointAt(0)!, 16777619);
  h >>>= 0;
  const first = [
    "Ada",
    "Eli",
    "Lina",
    "Maya",
    "Theo",
    "Kai",
    "Nina",
    "Felix",
    "Mira",
    "Sam",
    "Iris",
    "Leo",
  ][h % 12];
  const last = [
    "Park",
    "Reed",
    "Patel",
    "Kim",
    "Lane",
    "Diaz",
    "Santos",
    "Bell",
    "Shah",
    "Lee",
    "Silva",
    "Ng",
  ][(h >>> 8) % 12];
  const company =
    ["Cedar", "Harbor", "Vale", "Elm", "Fern", "Maple", "Summit", "Oak"][(h >>> 16) % 8] +
    " " +
    ["Labs", "Studio", "Works", "Group"][(h >>> 21) % 4];
  const domain = company.toLowerCase().replace(" ", "") + ".example";
  if (kind === "auto")
    kind =
      /^(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|sqlserver):\/\//i.test(
        value,
      )
        ? "connectionString"
        : value.includes("@")
          ? "email"
          : /^(?:sk_|gh[op]_|AKIA|eyJ)/.test(value)
            ? "apiKey"
            : /^[€£$]/.test(value)
              ? "currency"
              : /^[\w.-]+\.\w+$/.test(value)
                ? "domain"
                : "name";
  switch (kind) {
    case "email":
      return (first + "." + last + "@" + domain).toLowerCase();
    case "domain":
      return domain;
    case "company":
      return company;
    case "currency":
      return (value.match(/^[€£$]/)?.[0] ?? "$") + (((h % 980000) + 10000) / 100).toFixed(2);
    case "apiKey":
      return "sk_demo_••••" + h.toString(16).padStart(8, "0").slice(-4);
    case "connectionString": {
      const scheme = (value.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1] ?? "postgres").toLowerCase();
      return `${scheme}://demo:••••@db.${domain}:5432/demo`;
    }
    case "avatar":
      return (
        "data:image/svg+xml," +
        encodeURIComponent(
          `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><rect width="80" height="80" rx="40" fill="hsl(${h % 360},45%,36%)"/><text x="40" y="51" text-anchor="middle" fill="white" font-family="sans-serif" font-size="30" font-weight="600">${first[0] + last[0]}</text></svg>`,
        )
      );
    case "name":
      return first + " " + last;
  }
}
