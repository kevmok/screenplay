/**
 * Turns an agent-friendly address (a `@eNN` handle or a role+name pair) into a live
 * Playwright locator, and explains near-misses when it cannot.
 */
import { existsSync, readFileSync } from "node:fs";
import type { Locator, Page } from "playwright";
import { Effect, Predicate, Schema } from "effect";
import {
  BrowserError,
  InventoryError,
  TargetAmbiguous,
  TargetNotFound,
  messageOf,
  type NearMissCandidate,
  type PageKind,
} from "./errors.js";
import { describeIssue } from "./schema/issue.js";
import type { InventoryElement, InventoryPage } from "./inventory.js";
import { getActiveLocale, resolveLocalizedTarget } from "./i18n/catalog.js";

/**
 * Address an element by what it *is* rather than where it lives. This survives DOM
 * churn that breaks CSS selectors.
 */
export interface RoleTarget {
  /** ARIA role, e.g. "button", "link", "textbox", "heading". */
  role: string;
  /** Accessible name. A string is matched exactly by default; a RegExp matches a group. */
  name: string | RegExp;
  /** 1-based index when several elements share the role and name. */
  nth?: number;
  exact?: boolean;
  /** Optional container to scope the search when role+name is ambiguous. */
  within?: string | Locator;
  /**
   * Text that sits next to the element you mean, e.g. a record id inside the same card.
   * Breaks a tie by content rather than by position, so it keeps working when the order
   * of the matches changes.
   */
  near?: string;
}

/**
 * Address an element by its visible text, for roles that do not take their name from
 * content (status, alert regions) or when no name is available.
 */
/** Any address a scenario can pass to the session. */
export type Target =
  | string
  | {
      role: string;
      name: string | RegExp;
      nth?: number;
      exact?: boolean;
      within?: string | Locator;
      near?: string;
    }
  | {
      text: string | RegExp;
      nth?: number;
      exact?: boolean;
      within?: string | Locator;
      near?: string;
    };

export interface TextTarget {
  /**
   * Text on the page. A string prefers an element with exactly this text, and otherwise
   * matches any element that contains it, ignoring case.
   */
  text: string | RegExp;
  /** 1-based index when several elements share the text. */
  nth?: number;
  /** Match the whole text, case-sensitive, and never fall back to a substring. */
  exact?: boolean;
  within?: string | Locator;
  /** Text next to the element you mean. See {@link RoleTarget.near}. */
  near?: string;
}

/** One member of a matched group. */
export interface Match {
  /** 1-based index to pass back as `nth`. */
  nth: number;
  role: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface IndexEntry {
  handle: string;
  url: string;
  role: string;
  name: string;
  nameFrom: string;
  nth: number;
  /**
   * The address to pass to the session for this element: role+name when the role derives
   * its name from content, a text target when it does not, and the handle itself when the
   * element is empty (a status region before it fills in).
   */
  target: Target;
  stable?: { kind: string; value: string };
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AvrIndex {
  version: 1;
  createdAt: string;
  pages: { url: string; title: string; elements: IndexEntry[] }[];
}

/** Stable file the CLI writes and the runner reads, so handles work across commands. */
export const DEFAULT_INDEX_PATH = ".screenplay/inventory.json";

export function indexFromPages(pages: InventoryPage[]): AvrIndex {
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    pages: pages.map((p) => {
      const seen = new Map<string, number>();
      return {
        url: p.url,
        title: p.title,
        elements: p.elements.map((el: InventoryElement) => {
          const key = `${el.role}::${el.name.toLowerCase()}`;
          const n = (seen.get(key) ?? 0) + 1;
          seen.set(key, n);
          return {
            handle: el.handle,
            url: p.url,
            role: el.role,
            name: el.name,
            nameFrom: el.nameFrom,
            nth: n,
            target: suggestedTarget({ ...el, handle: el.handle }, n),
            stable: el.stable,
            x: el.x,
            y: el.y,
            width: el.width,
            height: el.height,
          };
        }),
      };
    }),
  };
}

/**
 * Look up a handle. Handles are numbered per page (`@e1` on every page), so a handle is
 * only meaningful together with a URL. Callers that know the current URL must pass it,
 * or they will resolve a same-numbered element from a different page.
 */
export function findEntry(
  index: AvrIndex,
  handle: string,
  currentUrl?: string,
): IndexEntry | undefined {
  if (currentUrl) {
    const here = index.pages.find((p) => samePage(p.url, currentUrl));
    const hit = here?.elements.find((e) => e.handle === handle);
    if (hit) return hit;
  }
  const hits = index.pages
    .map((p) => p.elements.find((e) => e.handle === handle))
    .filter((e): e is IndexEntry => Boolean(e));
  // Only fall back to an unambiguous cross-page match.
  return hits.length === 1 ? hits[0] : undefined;
}

/** True when two URLs point at the same page, ignoring query strings and hash. */
export function samePage(a: string, b: string): boolean {
  const strip = (u: string) => u.split(/[?#]/)[0].replace(/\/$/, "");
  return strip(a) === strip(b);
}

/** Every page in the index that defines this handle, for diagnosing collisions. */
export function pagesWithHandle(index: AvrIndex, handle: string): string[] {
  return index.pages.filter((p) => p.elements.some((e) => e.handle === handle)).map((p) => p.url);
}

export function isHandle(target: unknown): target is string {
  return Predicate.isString(target) && /^@e\d+$/.test(target.trim());
}

// A Locator is an object too: it is told apart by its boundingBox().
export function isTextTarget(target: unknown): target is TextTarget {
  if (!Predicate.isObject(target) || "boundingBox" in target) return false;
  return (
    (Predicate.isString(target.text) || Predicate.isRegExp(target.text)) &&
    !Predicate.isString(target.role)
  );
}

export function isRoleTarget(target: unknown): target is RoleTarget {
  if (!Predicate.isObject(target) || "boundingBox" in target) return false;
  return (
    Predicate.isString(target.role) &&
    (Predicate.isString(target.name) || Predicate.isRegExp(target.name))
  );
}

/**
 * Candidate locators for an entry, most durable first. The resolver tries each in
 * order and uses the first that matches exactly one element.
 */
export function candidateLocators(
  page: Page,
  entry: IndexEntry,
  within?: string | Locator,
): { how: string; locator: Locator }[] {
  const scope = within
    ? typeof within === "string"
      ? page.locator(within).first()
      : within
    : page;
  const out: { how: string; locator: Locator }[] = [];
  const nth = Math.max(1, entry.nth);

  if (entry.stable) {
    const v = entry.stable.value;
    if (entry.stable.kind === "id")
      out.push({ how: `id=${v}`, locator: scope.locator(`#${cssEscape(v)}`) });
    else if (entry.stable.kind === "aria-label")
      out.push({
        how: `aria-label=${v}`,
        locator: scope.locator(`[aria-label="${attrEscape(v)}"]`),
      });
    else if (entry.stable.kind === "placeholder")
      out.push({
        how: `placeholder=${v}`,
        locator: scope.locator(`[placeholder="${attrEscape(v)}"]`),
      });
    else
      out.push({
        how: `${entry.stable.kind}=${v}`,
        locator: scope.locator(`[${entry.stable.kind}="${attrEscape(v)}"]`),
      });
  }

  // role + name, exact then substring.
  out.push({
    how: `getByRole(${entry.role}, ${JSON.stringify(entry.name)})`,
    locator: scope.getByRole(entry.role as any, { name: entry.name, exact: true }).nth(nth - 1),
  });
  if (entry.name) {
    out.push({
      how: `getByRole(${entry.role}, /${truncate(entry.name)}/i)`,
      locator: scope
        .getByRole(entry.role as any, { name: new RegExp(escapeRe(truncate(entry.name)), "i") })
        .nth(Math.max(0, nth - 1)),
    });
    out.push({
      how: `getByText(${JSON.stringify(entry.name)})`,
      locator: scope.getByText(entry.name, { exact: true }).nth(Math.max(0, nth - 1)),
    });
  }
  return out;
}

/**
 * Roles whose accessible name comes from their content. For every other role, pointing at
 * the text is the reliable address: `role: "status"` has no name to match on.
 */
const NAME_FROM_CONTENT = new Set([
  "button",
  "cell",
  "checkbox",
  "columnheader",
  "gridcell",
  "heading",
  "link",
  "listitem",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "row",
  "rowheader",
  "sectionhead",
  "switch",
  "tab",
  "term",
  "tooltip",
  "treeitem",
  "definition",
]);

/** The address a scenario should use for this element. */
export function suggestedTarget(
  el: { handle?: string; role: string; name: string; nameFrom: string },
  nth = 1,
): Target {
  const takesNameFromContent =
    NAME_FROM_CONTENT.has(el.role) ||
    el.nameFrom === "aria-label" ||
    el.nameFrom === "label" ||
    el.nameFrom === "placeholder";

  // A live region that has not filled in yet has no name and no text. Its handle is the
  // only stable address, and it keeps working once the region populates.
  if (!el.name) {
    if (el.handle) return el.handle;
    const t: { role: string; name: string; nth?: number } = { role: el.role, name: el.name };
    if (nth > 1) t.nth = nth;
    return t;
  }

  if (takesNameFromContent) {
    const t: { role: string; name: string; nth?: number } = { role: el.role, name: el.name };
    if (nth > 1) t.nth = nth;
    return t;
  }
  const t: { text: string; nth?: number } = { text: el.name };
  if (nth > 1) t.nth = nth;
  return t;
}

/**
 * The address a scenario can keep using, independent of CSS. Uses the element's own
 * suggested address so a live region is addressed by text and a button by role+name.
 */
export function addressOf(entry: IndexEntry): RoleTarget {
  if (entry.target && typeof entry.target === "object" && "role" in entry.target) {
    return entry.target as RoleTarget;
  }
  const t: RoleTarget = { role: entry.role, name: entry.name };
  if (entry.nth > 1) t.nth = entry.nth;
  return t;
}

/** The address for an index entry, in whatever form it takes. */
export function targetOf(entry: IndexEntry): Target {
  return entry.target ?? addressOf(entry);
}

/**
 * Fill in `target` for entries written by an older version, so an index produced before
 * this field existed keeps resolving.
 */
export function normalizeIndex(index: AvrIndex): AvrIndex {
  let changed = false;
  const pages = index.pages.map((p) => {
    const elements = p.elements.map((e) => {
      if (e.target) return e;
      changed = true;
      return { ...e, target: suggestedTarget({ ...e, handle: e.handle }, e.nth) };
    });
    return { ...p, elements };
  });
  return changed ? { ...index, pages } : index;
}

const IndexTarget = Schema.Union([
  Schema.String,
  Schema.Struct({
    role: Schema.String,
    name: Schema.String,
    nth: Schema.optional(Schema.Finite),
    exact: Schema.optional(Schema.Boolean),
    near: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    text: Schema.String,
    nth: Schema.optional(Schema.Finite),
    exact: Schema.optional(Schema.Boolean),
    near: Schema.optional(Schema.String),
  }),
]);

/** The index file as `screenplay explore` writes it. One from before `target` existed has none. */
export const IndexFile = Schema.Struct({
  version: Schema.Literal(1),
  createdAt: Schema.String,
  pages: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        url: Schema.String,
        title: Schema.String,
        elements: Schema.mutable(
          Schema.Array(
            Schema.Struct({
              handle: Schema.String,
              url: Schema.String,
              role: Schema.String,
              name: Schema.String,
              nameFrom: Schema.String,
              nth: Schema.Finite,
              target: Schema.optional(IndexTarget),
              stable: Schema.optional(Schema.Struct({ kind: Schema.String, value: Schema.String })),
              x: Schema.Finite,
              y: Schema.Finite,
              width: Schema.Finite,
              height: Schema.Finite,
            }),
          ),
        ),
      }),
    ),
  ),
});

const decodeIndexFile = Schema.decodeUnknownEffect(IndexFile);

const unusable = (file: string, why: string, cause?: unknown) =>
  new InventoryError({
    file,
    message: `${file} could not be used, so @eNN handles do not resolve: ${why}. Run \`screenplay explore\` to write it again, or address elements by role+name.`,
    cause,
  });

/** Check a parsed index, filling in `target` like {@link normalizeIndex}. `file` names it in the message. */
export const decodeIndex = Effect.fnUntraced(function* (
  input: unknown,
  file: string,
): Effect.fn.Return<AvrIndex, InventoryError> {
  const index = yield* decodeIndexFile(input, { errors: "all" }).pipe(
    Effect.mapError((e) =>
      unusable(file, `it is not an index screenplay wrote (${describeIssue(e.issue).text})`),
    ),
  );
  const pages = index.pages.map((p) => ({
    ...p,
    elements: p.elements.map((e) => ({
      ...e,
      target: e.target ?? suggestedTarget({ ...e, handle: e.handle }, e.nth),
    })),
  }));
  return { ...index, pages };
});

/** Read the index at `file`. No file is not an error: selectors keep working without one. */
export const readIndex = Effect.fnUntraced(function* (
  file: string,
): Effect.fn.Return<AvrIndex | null, InventoryError> {
  if (!existsSync(file)) return null;
  const text = yield* Effect.try({
    try: () => readFileSync(file, "utf8"),
    catch: (e) => unusable(file, messageOf(e), e),
  });
  const json = yield* Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: (e) => unusable(file, `it is not JSON (${messageOf(e)})`, e),
  });
  return yield* decodeIndex(json, file);
});

export function describeEntry(entry: IndexEntry): string {
  const n = entry.nth > 1 ? ` #${entry.nth}` : "";
  return `${entry.handle} ${entry.role}${n} "${truncate(entry.name, 42)}"`;
}

/**
 * A call into the page. Playwright's failure (a closed or crashed page, a context a navigation
 * destroyed, its own timeout running out) becomes a BrowserError with Playwright's message.
 */
export const tryPage = <A>(call: () => Promise<A>): Effect.Effect<A, BrowserError> =>
  Effect.tryPromise({
    try: call,
    catch: (cause) => new BrowserError({ message: messageOf(cause), cause }),
  });

type Resolved = { locator: Locator; how: string };

/** Only inventory the DOM once a lookup has exhausted its retries. */
export const targetMiss = Effect.fnUntraced(function* (
  page: Page,
  target: RoleTarget | TextTarget,
  message: string,
  diagnose = true,
) {
  const structuredTarget = isTextTarget(target)
    ? {
        text: nameToText(target.text),
        ...(target.near ? { near: target.near } : {}),
        ...(typeof target.within === "string" ? { within: target.within } : {}),
        ...(target.nth !== undefined ? { nth: target.nth } : {}),
      }
    : {
        role: target.role,
        name: nameToText(target.name),
        ...(target.near ? { near: target.near } : {}),
        ...(typeof target.within === "string" ? { within: target.within } : {}),
        ...(target.nth !== undefined ? { nth: target.nth } : {}),
      };
  if (!diagnose) return yield* new TargetNotFound({ message, target: structuredTarget });
  const details = isTextTarget(target)
    ? yield* nearMissDetailsEffect(page, "", nameToText(target.text))
    : yield* nearMissDetailsEffect(page, target.role, nameToText(target.name));
  return yield* new TargetNotFound({
    message: message + "\n" + details.report,
    target: structuredTarget,
    ...(details.candidates.length ? { candidates: details.candidates } : {}),
    ...(details.url ? { url: details.url } : {}),
    ...(details.pageKind ? { pageKind: details.pageKind } : {}),
  });
});

/**
 * Resolve a role+name target, reporting ambiguity with sibling positions instead of
 * silently acting on the first match. With `visible`, elements that are not visible
 * right now do not count as matches.
 */
export const resolveRoleTargetEffect = Effect.fn("resolver.resolveRoleTarget")(function* (
  page: Page,
  rawTarget: RoleTarget,
  opts: { visible?: boolean; diagnose?: boolean } = {},
): Effect.fn.Return<Resolved, TargetNotFound | TargetAmbiguous | BrowserError> {
  const locCtx = getActiveLocale();
  const t = resolveLocalizedTarget(rawTarget, locCtx.catalog, locCtx.locale, locCtx.defaultLocale);
  const scope = t.within
    ? typeof t.within === "string"
      ? page.locator(t.within).first()
      : t.within
    : page;
  const nameStr = nameToText(t.name);
  const noMatch = opts.visible ? "No visible element matched" : "No element matched";

  // A RegExp name is an explicit request for a group, so ambiguity is the point.
  if (t.name instanceof RegExp) {
    const loc = visibleOnly(scope.getByRole(t.role as any, { name: t.name }), opts.visible);
    const count = yield* tryPage(() => loc.count());
    const how = `getByRole(${t.role}, ${t.name})`;
    if (count === 0) return yield* targetMiss(page, t, `${noMatch} ${how}.`, opts.diagnose);
    if (t.near) return yield* nearOf(loc, t.near, how, count);
    return {
      locator: t.nth !== undefined ? loc.nth(t.nth - 1) : loc.first(),
      how: `${how} (${count} matches)`,
    };
  }

  const exact = t.exact ?? true;
  let loc = visibleOnly(scope.getByRole(t.role as any, { name: t.name, exact }), opts.visible);
  let count = yield* tryPage(() => loc.count());
  let how = `getByRole(${t.role}, ${JSON.stringify(t.name)})`;

  if (count === 0 && exact) {
    loc = visibleOnly(
      scope.getByRole(t.role as any, { name: new RegExp(escapeRe(truncate(nameStr)), "i") }),
      opts.visible,
    );
    count = yield* tryPage(() => loc.count());
    how = `getByRole(${t.role}, /${truncate(nameStr)}/i)`;
  }
  if (count === 0) {
    return yield* targetMiss(page, t, `${noMatch} ${how}.`, opts.diagnose);
  }
  if (t.near) return yield* nearOf(loc, t.near, how, count);
  if (t.nth !== undefined) {
    if (t.nth > count)
      return yield* new TargetAmbiguous({
        message: `${how} matched ${count} elements; nth=${t.nth} is out of range.`,
        count,
      });
    return { locator: loc.nth(t.nth - 1), how: `${how} nth=${t.nth}` };
  }
  if (count > 1) {
    const { lines, hint } = yield* ambiguityLines(loc, yield* matchesOf(loc), () => "");
    return yield* new TargetAmbiguous({
      message: `${how} matched ${count} elements.\n  ${lines}\n${hint}, pass a RegExp name to address the group, or use "within" to scope the search.`,
      count,
    });
  }
  return { locator: loc.first(), how };
});

/** {@link resolveRoleTargetEffect} for code outside Effect. Rejects with its error. */
export function resolveRoleTarget(
  page: Page,
  t: RoleTarget,
  opts: { visible?: boolean; diagnose?: boolean } = {},
): Promise<Resolved> {
  return Effect.runPromise(resolveRoleTargetEffect(page, t, opts));
}

/** Apply a `near` tie-break to a set of matches. */
const nearOf = Effect.fnUntraced(function* (
  loc: Locator,
  near: string,
  how: string,
  count: number,
): Effect.fn.Return<Resolved, TargetAmbiguous | BrowserError> {
  const i = yield* pickNearEffect(loc, near);
  if (i < 0) {
    const marks = (yield* distinguishEffect(loc)).filter(Boolean);
    return yield* new TargetAmbiguous({
      message:
        `${how} matched ${count} elements, but none of them has ${JSON.stringify(near)} next to it.` +
        (marks.length
          ? `\n  Text that does set them apart: ${marks.map((m) => JSON.stringify(m)).join(", ")}`
          : ""),
      count,
    });
  }
  return { locator: loc.nth(i), how: `${how} near ${JSON.stringify(near)}` };
});

/**
 * Resolve a text target the same way role targets resolve: exact, then tolerant, so plain
 * text also matches a longer text that contains it. `exact: true` skips the tolerant pass.
 */
export const resolveTextTargetEffect = Effect.fn("resolver.resolveTextTarget")(function* (
  page: Page,
  rawTarget: TextTarget,
  opts: { visible?: boolean; diagnose?: boolean } = {},
): Effect.fn.Return<Resolved, TargetNotFound | TargetAmbiguous | BrowserError> {
  const locCtx = getActiveLocale();
  const t = resolveLocalizedTarget(rawTarget, locCtx.catalog, locCtx.locale, locCtx.defaultLocale);
  const scope = t.within
    ? typeof t.within === "string"
      ? page.locator(t.within).first()
      : t.within
    : page;
  const text = t.text instanceof RegExp ? t.text : t.text;
  const noMatch = opts.visible ? "No visible element matched" : "No element matched";
  let loc = visibleOnly(
    scope.getByText(text as any, { exact: t.exact ?? (t.text instanceof RegExp ? false : true) }),
    opts.visible,
  );
  let count = yield* tryPage(() => loc.count());
  let how = `getByText(${t.text instanceof RegExp ? t.text : JSON.stringify(t.text)})`;

  if (count === 0 && t.exact !== true) {
    const loose = typeof t.text === "string" ? new RegExp(escapeRe(truncate(t.text)), "i") : t.text;
    loc = visibleOnly(scope.getByText(loose as any, { exact: false }), opts.visible);
    count = yield* tryPage(() => loc.count());
    how = `getByText(/${text instanceof RegExp ? text.source : escapeRe(truncate(String(text)))}/i)`;
  }
  if (count === 0) return yield* targetMiss(page, t, `${noMatch} ${how}.`, opts.diagnose);
  if (t.near) return yield* nearOf(loc, t.near, how, count);
  if (t.nth !== undefined) {
    if (t.nth > count)
      return yield* new TargetAmbiguous({
        message: `${how} matched ${count} elements; nth=${t.nth} is out of range.`,
        count,
      });
    return { locator: loc.nth(t.nth - 1), how: `${how} nth=${t.nth}` };
  }
  if (count > 1) {
    const { lines, hint } = yield* ambiguityLines(
      loc,
      yield* matchesOf(loc),
      (m) => ` "${truncate(m.name, 40)}"`,
    );
    return yield* new TargetAmbiguous({
      message: `${how} matched ${count} elements.\n  ${lines}\n${hint}, or use "within" to scope the search.`,
      count,
    });
  }
  return { locator: loc.first(), how };
});

/** {@link resolveTextTargetEffect} for code outside Effect. Rejects with its error. */
export function resolveTextTarget(
  page: Page,
  t: TextTarget,
  opts: { visible?: boolean; diagnose?: boolean } = {},
): Promise<Resolved> {
  return Effect.runPromise(resolveTextTargetEffect(page, t, opts));
}

/**
 * Every element matching a target, so a script can act on a group instead of one element.
 * `{ role: "button", name: /^Delete/ }` answers "which delete buttons are on this page".
 */
export const findAllRoleTargetsEffect = Effect.fn("resolver.findAllRoleTargets")(function* (
  page: Page,
  t: RoleTarget,
): Effect.fn.Return<Match[], BrowserError> {
  const scope = t.within
    ? typeof t.within === "string"
      ? page.locator(t.within).first()
      : t.within
    : page;
  const name =
    t.name instanceof RegExp
      ? t.name
      : t.exact === false
        ? new RegExp(escapeRe(truncate(nameToText(t.name))), "i")
        : t.name;
  const loc = scope.getByRole(t.role as any, { name });
  const matches = yield* matchesOf(loc);
  return matches.map((m) => ({ ...m }));
});

/** {@link findAllRoleTargetsEffect} for code outside Effect. */
export function findAllRoleTargets(page: Page, t: RoleTarget): Promise<Match[]> {
  return Effect.runPromise(findAllRoleTargetsEffect(page, t));
}

/**
 * Among several matches, the one that shares the smallest container with `near`. The right
 * card holds both the element and the text; every other match only meets that text higher
 * up, in a container that also holds more of the matches.
 */
export const pickNearEffect = (loc: Locator, near: string): Effect.Effect<number, BrowserError> =>
  tryPage(() =>
    loc.evaluateAll((els, wanted) => {
      const want = wanted.toLowerCase();
      let best = -1;
      let bestScore = [Infinity, Infinity];
      els.forEach((el, i) => {
        let depth = 0;
        for (let p: Element | null = el; p; p = p.parentElement, depth++) {
          if (!((p as HTMLElement).innerText || p.textContent || "").toLowerCase().includes(want))
            continue;
          const inside = els.filter((o) => p!.contains(o)).length;
          if (inside < bestScore[0] || (inside === bestScore[0] && depth < bestScore[1])) {
            best = i;
            bestScore = [inside, depth];
          }
          break;
        }
      });
      // A container holding every match says nothing about which one is meant.
      return els.length > 1 && bestScore[0] >= els.length ? -1 : best;
    }, near),
  );

/** {@link pickNearEffect} for code outside Effect. */
export function pickNear(loc: Locator, near: string): Promise<number> {
  return Effect.runPromise(pickNearEffect(loc, near));
}

/**
 * For each match, a line of text that only its own card contains. This is what tells
 * three identical "Store" headings apart: each card also shows its own id.
 */
export const distinguishEffect = (loc: Locator): Effect.Effect<(string | undefined)[]> =>
  tryPage(() =>
    loc.evaluateAll((els) => {
      const cards = els.map((el) => {
        let card: Element = el;
        while (card.parentElement && !els.some((o) => o !== el && card.parentElement!.contains(o)))
          card = card.parentElement;
        return ((card as HTMLElement).innerText || "")
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.length >= 2 && l.length <= 48);
      });
      return cards.map((lines, i) => {
        const others = new Set(cards.flatMap((c, j) => (j === i ? [] : c)));
        const own = lines.filter((l) => !others.has(l));
        // Ids and slugs make the steadiest anchors; numbers that look like live metrics do not.
        return (
          own.find((l) => /^[\w.-]*[a-z][\w.-]*[-_.\d][\w.-]*$/i.test(l)) ??
          own.find((l) => !/^[\d.,:%\s]+\w{0,3}$/.test(l))
        );
      });
    }),
  ).pipe(
    // What sets the matches apart only adds to a message. A page that cannot say leaves it out.
    Effect.catchTag("BrowserError", () => Effect.succeed([])),
  );

/** {@link distinguishEffect} for code outside Effect. Never rejects. */
export function distinguish(loc: Locator): Promise<(string | undefined)[]> {
  return Effect.runPromise(distinguishEffect(loc));
}

/** The ambiguity message, with what sets each match apart when something does. */
const ambiguityLines = Effect.fnUntraced(function* (
  loc: Locator,
  matches: Match[],
  label: (m: Match) => string,
) {
  const marks = yield* distinguishEffect(loc);
  const lines = matches
    .map(
      (m, i) =>
        `nth=${m.nth}${label(m)} at (${m.x},${m.y})${marks[i] ? `  near ${JSON.stringify(marks[i])}` : ""}`,
    )
    .join("\n  ");
  const hint = marks.some(Boolean)
    ? `Add near: "<text>" to pick one by what is next to it (steadier than nth, which depends on order)`
    : `Add "nth" to choose one`;
  return { lines, hint };
});

function nameToText(name: string | RegExp): string {
  return typeof name === "string" ? name : name.source;
}

/** Narrow a locator to the elements that are visible now, when asked to. */
function visibleOnly(loc: Locator, visible?: boolean): Locator {
  return visible ? loc.filter({ visible: true }) : loc;
}

/** Match positions in visual order, with the role and name each carries. */
const matchesOf = Effect.fnUntraced(function* (
  loc: Locator,
): Effect.fn.Return<Match[], BrowserError> {
  const n = yield* tryPage(() => loc.count());
  const out: Match[] = [];
  for (let i = 0; i < n; i++) {
    const el = loc.nth(i);
    // A match that went away since the count is still listed, without a position or name, so
    // the numbers stay the ones `nth` takes.
    const box = yield* tryPage(() => el.boundingBox()).pipe(
      Effect.catchTag("BrowserError", () => Effect.succeed(null)),
    );
    const meta = yield* tryPage(() =>
      el.evaluate((node) => ({
        role: node.getAttribute("role") || node.tagName.toLowerCase(),
        name: (node.getAttribute("aria-label") || (node as HTMLElement).innerText || "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 60),
      })),
    ).pipe(Effect.catchTag("BrowserError", () => Effect.succeed({ role: "", name: "" })));
    out.push({
      nth: i + 1,
      role: meta.role,
      name: meta.name,
      x: box ? Math.round(box.x) : -1,
      y: box ? Math.round(box.y) : -1,
      width: box ? Math.round(box.width) : 0,
      height: box ? Math.round(box.height) : 0,
    });
  }
  return out;
});

export interface NearMissDetails {
  report: string;
  url: string;
  pageKind: PageKind;
  candidates: NearMissCandidate[];
  headings: string[];
  alerts: string[];
  body: string;
}

/**
 * Classify a page from its URL, headings, and visible body text so callers like `heal`
 * can refuse to patch selectors when the run landed on a login redirect, 404, or error page.
 */
export function classifyPageKind(url: string, headings: readonly string[], body: string): PageKind {
  if (/\/(sign-?in|log-?in|auth)\b/i.test(url)) return "login";
  const text = `${headings.join(" ")} ${body.slice(0, 240)}`;
  if (/\b404\b|page not found|\bnot found\b/i.test(text)) return "not_found";
  if (/something went wrong|application error|unexpected error|\b500\b/i.test(text)) return "error";
  return "normal";
}

/**
 * When a lookup fails, take a fresh inventory of the page and return both the human-readable
 * near-miss report and structured candidate data for tooling like `screenplay heal`.
 */
export const nearMissDetailsEffect = Effect.fnUntraced(function* (
  page: Page,
  wantedRole: string,
  wantedName: string,
  limit = 5,
): Effect.fn.Return<NearMissDetails> {
  const { collectInventory } = yield* Effect.promise(() => import("./inventory.js"));
  const inventory = yield* tryPage(
    () => page.evaluate(collectInventory, { max: 250, scroll: false }) as Promise<InventoryPage>,
  ).pipe(Effect.result);
  if (inventory._tag === "Failure") {
    return {
      report: `  (could not inventory the page: ${inventory.failure.message})`,
      url: "",
      pageKind: "normal",
      candidates: [],
      headings: [],
      alerts: [],
      body: "",
    };
  }
  const page_inv = inventory.success;
  const rawScored = page_inv.elements
    .map((el) => {
      const reportScore = similarity(`${el.role} ${el.name}`, `${wantedRole} ${wantedName}`);
      return {
        el,
        reportScore,
        score: Math.max(reportScore, wantedName ? nameSimilarity(el.name, wantedName) * 0.9 : 0),
      };
    })
    .sort((a, b) => b.score - a.score);
  const scored = rawScored
    .filter((s) => s.reportScore > 0.25)
    .sort((a, b) => b.reportScore - a.reportScore)
    .slice(0, limit);
  const candidatePool = rawScored.slice(0, Math.max(limit * 4, 25));
  const candidates: NearMissCandidate[] = candidatePool.map((s) => ({
    handle: s.el.handle,
    role: s.el.role,
    name: s.el.name,
    ...(s.el.nameFrom ? { nameFrom: s.el.nameFrom } : {}),
    ...(s.el.region ? { region: s.el.region } : {}),
    x: s.el.x,
    y: s.el.y,
    width: s.el.width,
    height: s.el.height,
    score: Number(s.score.toFixed(4)),
  }));
  // A missing element is often a wrong page (login redirect, "not found", error boundary),
  // which only the page's text reveals.
  const { pageGist, formatGist } = yield* Effect.promise(() => import("./observe.js"));
  const said = yield* Effect.promise(() => pageGist(page));
  const headings = said?.headings ?? [];
  const alerts = said?.alerts ?? [];
  const body = said?.body ?? "";
  const pageKind = classifyPageKind(page_inv.url, headings, body);
  const gist = formatGist(page_inv.url, said && { ...said, dialog: page_inv.dialog ?? null });
  const report = !scored.length
    ? `  Nothing similar is on ${page_inv.url}.\n${gist}`
    : [
        `  Closest elements on ${page_inv.url}:`,
        ...scored.map(
          (s) =>
            `    ${s.el.handle} ${s.el.role} "${truncate(s.el.name, 48)}" at (${s.el.x},${s.el.y})`,
        ),
        gist,
      ].join("\n");
  return { report, url: page_inv.url, pageKind, candidates, headings, alerts, body };
});

/**
 * When a lookup fails, take a fresh inventory of the page and suggest the closest
 * live elements. This is what turns a 40s opaque timeout into one line of advice.
 */
export const nearMissReportEffect = Effect.fnUntraced(function* (
  page: Page,
  wantedRole: string,
  wantedName: string,
  limit = 5,
) {
  return (yield* nearMissDetailsEffect(page, wantedRole, wantedName, limit)).report;
});

/** {@link nearMissReportEffect} for code outside Effect. Never rejects: a page it cannot read says so. */
export function nearMissReport(
  page: Page,
  wantedRole: string,
  wantedName: string,
  limit = 5,
): Promise<string> {
  return Effect.runPromise(nearMissReportEffect(page, wantedRole, wantedName, limit));
}

export function nameSimilarity(a: string, b: string): number {
  const na = a.toLowerCase().replace(/\s+/g, " ").trim();
  const nb = b.toLowerCase().replace(/\s+/g, " ").trim();
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const tok = similarity(na, nb);
  const maxLen = Math.max(na.length, nb.length);
  const edit = 1 - editDistance(na, nb) / maxLen;
  const substr = na.includes(nb) || nb.includes(na) ? Math.min(na.length, nb.length) / maxLen : 0;
  return Math.max(tok, edit, substr * 0.9);
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const keep = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = keep;
    }
  }
  return row[b.length];
}

function similarity(a: string, b: string): number {
  const at = new Set(tokenize(a));
  const bt = new Set(tokenize(b));
  if (!at.size || !bt.size) return 0;
  let shared = 0;
  for (const t of at) if (bt.has(t)) shared++;
  return shared / Math.max(at.size, bt.size);
}

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1);
}

function truncate(s: string, n = 60): string {
  return s.length > n ? s.slice(0, n) : s;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function attrEscape(s: string): string {
  return s.replace(/"/g, '\\"');
}

function cssEscape(s: string): string {
  return s.replace(/([^\w-])/g, "\\$1");
}
