/**
 * Live steps: the verbs behind `screenplay do`. A step is plain data, so the same record can be
 * executed in the session browser, kept in the journal, replayed to verify a path, and
 * written out as scenario code.
 */
import { createHash } from "node:crypto";
import { relative } from "node:path";
import { Effect } from "effect";
import type { Locator, Page } from "playwright";
import { StepError, type BrowserError } from "../errors.js";
import { labelBoxOffset, type InventoryElement } from "../inventory.js";
import type { Observation } from "../observe.js";
import type { JournalLine } from "../protocol.js";
import type { Session } from "./session.js";
import type { SelectOption } from "./forms.js";
import type { AppConfig } from "../types.js";
import { distinguish } from "../resolver.js";
import { browserCall, messageOf } from "./browser-call.js";

/** A target that survives JSON: what the journal stores and the exporter prints. */
export type PlainTarget =
  | string
  | { id: string }
  | { role: string; name: string; nth?: number; exact?: boolean; near?: string }
  /** A name matched by a pattern, for names that carry a live count or badge. Written as a RegExp. */
  | { role: string; pattern: string; nth?: number; near?: string }
  | { text: string; nth?: number; exact?: boolean; near?: string }
  | { x: number; y: number };

export type Step =
  | { verb: "goto"; url: string }
  | { verb: "click" | "hover" | "scrollTo" | "zoom"; target: PlainTarget }
  | { verb: "type"; target: PlainTarget | null; text: string }
  | { verb: "press"; key: string }
  | { verb: "scroll"; dy: number }
  | { verb: "waitFor"; target: PlainTarget; gone?: boolean; timeout?: number }
  | { verb: "waitUrl"; pattern: string; timeout?: number }
  | { verb: "wait"; ms: number }
  | { verb: "zoomOut" }
  | { verb: "mark"; name: string }
  | { verb: "spotlight"; target: PlainTarget }
  | { verb: "spotlightOff" }
  | { verb: "caption"; text: string | null }
  | { verb: "say"; text: string }
  | { verb: "sound"; file: string }
  | { verb: "dblclick"; target: PlainTarget }
  /** A right-click: in an Electron app, what opens its native context menu. */
  | { verb: "rightClick"; target: PlainTarget }
  /** An item of an Electron app's native menu: the open context menu's, else the app menu's. */
  | { verb: "menu"; labels: string[] }
  | { verb: "drag"; from: PlainTarget; to: PlainTarget }
  | { verb: "select"; target: PlainTarget; option: SelectOption }
  /** Absolute paths. The export writes them relative to the scenario file. */
  | { verb: "upload"; target: PlainTarget; files: string[] }
  /**
   * Opens a group: the steps journaled until `end` are written inside `s.lapse(factor, …)` or
   * `s.trim(…)`. It does nothing in the browser.
   */
  | { verb: "lapse"; factor: number }
  | { verb: "trim" }
  | { verb: "redact"; target: PlainTarget }
  | { verb: "unredact"; target?: PlainTarget }
  | { verb: "callout"; target: PlainTarget; text: string }
  | { verb: "calloutOff"; target?: PlainTarget }
  | { verb: "setValue"; target: PlainTarget; value: string }
  | { verb: "selectAll"; target: PlainTarget }
  | { verb: "setRange"; target: PlainTarget; value: number }
  | { verb: "increment"; target: PlainTarget }
  | { verb: "decrement"; target: PlainTarget };

/** A step that opens a lapse or a trim, whose steps follow it in the journal. */
export const opensGroup = (s: Step): s is Extract<Step, { verb: "lapse" | "trim" }> =>
  s.verb === "lapse" || s.verb === "trim";

/** Steps that only move the camera or the clock. They never change page state. */
export const isCameraStep = (s: Step) =>
  s.verb === "zoom" ||
  s.verb === "zoomOut" ||
  s.verb === "wait" ||
  s.verb === "mark" ||
  s.verb === "hover" ||
  s.verb === "spotlight" ||
  s.verb === "spotlightOff" ||
  s.verb === "caption" ||
  s.verb === "say" ||
  s.verb === "sound" ||
  opensGroup(s) ||
  s.verb === "redact" ||
  s.verb === "unredact" ||
  s.verb === "callout" ||
  s.verb === "calloutOff";

/** Steps that only add something drawn over the video, and need no beat of their own. */
const isOverlayStep = (s: Step) =>
  s.verb === "caption" ||
  s.verb === "say" ||
  s.verb === "sound" ||
  s.verb === "spotlightOff" ||
  s.verb === "redact" ||
  s.verb === "unredact" ||
  s.verb === "calloutOff";

export interface JournalEntry {
  id: number;
  step: Step;
  /** The scenario line this step exports as. */
  code: string;
  urlBefore: string;
  urlAfter: string;
  stateBefore: string;
  stateAfter: string;
  /** Set when the steps from `detourFrom` to here returned the page to an earlier state. */
  detour?: boolean;
  /** Explicit agent decision, overriding detour detection. */
  keep?: boolean;
  drop?: boolean;
  /** Explicit agent decision: run this before the recording starts, unrecorded. */
  setup?: boolean;
  /** Set on a step taken inside a lapse or a trim: the id of the step that opened it, and its line. */
  group?: { id: number; open: string };
  ok: boolean;
}

// ---------------------------------------------------------------------------
// Intent -> element
// ---------------------------------------------------------------------------

const CLICKY = new Set([
  "button",
  "link",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "checkbox",
  "radio",
  "switch",
  "combobox",
  "treeitem",
  "row",
]);
const TYPEY = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);
const ROLES = new Set([
  ...CLICKY,
  ...TYPEY,
  "heading",
  "img",
  "dialog",
  "navigation",
  "status",
  "alert",
  "cell",
  "listitem",
  "slider",
  "region",
  "banner",
  "main",
  "form",
  "list",
  "table",
  "tablist",
  "menu",
  "application",
]);

export interface Pick {
  el: InventoryElement;
  score: number;
  /** Other elements that matched about as well, in visual order. */
  alternatives: InventoryElement[];
}

/** Words that only point at an element ("the create button") and say nothing about which one. */
const ARTICLES = new Set(["the", "a", "an"]);

/** Words people use for a role that are not its name. */
const ROLE_WORDS: Record<string, readonly string[]> = {
  field: [...TYPEY],
  input: [...TYPEY],
  box: ["textbox", "searchbox", "combobox", "checkbox"],
  dropdown: ["combobox", "listbox"],
  select: ["combobox", "listbox"],
  toggle: ["switch", "checkbox"],
  btn: ["button"],
  title: ["heading"],
  image: ["img"],
  item: ["menuitem", "listitem", "option", "treeitem"],
};

/** Does a word of the query say what kind of element this is: "button", "menu" for a menuitem, "field" for a textbox? */
const namesRole = (word: string, role: string) =>
  word === role ||
  (word.length >= 4 && role.startsWith(word)) ||
  !!ROLE_WORDS[word]?.includes(role);

/**
 * Choose the element an agent means by a phrase like "new project". Exact names beat
 * prefixes beat substrings, and roles that suit the verb win ties, so "Deploy" picks
 * the button rather than a label that happens to contain the word.
 *
 * Every word of the phrase has to be in the name, or name the role ("the create button"), or be
 * an article. A word the name lacks is another element: with no New project button yet, "new
 * project" scored link "Projects" higher than "the create button" scored button "Create project",
 * so no threshold on a share of the words could tell a near miss from a match. An element that
 * misses a word is no match at all, and the step fails with the closest ones instead.
 */
export function pickElement(
  obs: Observation,
  query: string,
  verb: Step["verb"],
  opts: { role?: string; nth?: number } = {},
): Pick | null {
  const q = norm(query);
  const qTokens = q.split(" ").filter(Boolean);
  const words = qTokens.filter((t) => !ARTICLES.has(t));
  const scored = obs.elements
    .filter((e) => !opts.role || e.role === opts.role)
    .map((el) => {
      const n = norm(el.name);
      let score = 0;
      if (!n) score = 0;
      else if (n === q) score = 100;
      else if (n.startsWith(q)) score = 80;
      else if (new RegExp(`\\b${escapeRe(q)}\\b`).test(n)) score = 66;
      else if (n.includes(q)) score = 56;
      else if (qTokens.length > 1 && qTokens.every((t) => n.includes(t))) score = 46;
      // The rest of the words say what kind of element it is; one at least has to be in the name.
      else if (
        words.some((t) => n.includes(t)) &&
        words.every((t) => n.includes(t) || namesRole(t, el.role))
      )
        score = 40;
      if (score > 0) {
        if (verb === "type") score += TYPEY.has(el.role) ? 30 : -40;
        else if (verb === "click" || verb === "dblclick")
          score += CLICKY.has(el.role) ? 10 : el.role === "heading" ? -20 : 0;
        // "region" means the select, not a heading or a label that says the same.
        else if (verb === "select")
          score +=
            el.role === "combobox" || el.role === "listbox" || el.opens === "listbox" ? 30 : -20;
        else if (verb === "upload") score += el.upload ? 30 : -20;
        if (el.disabled) score -= 15;
        // Among equally good matches, the tighter name is the more specific element.
        score -= Math.min(8, Math.max(0, n.length - q.length) / 12);
      }
      return { el, score };
    })
    // Every match scores 40 or more before the verb and the element's state count, so this only
    // drops what they count against, such as typing into something that is not a field.
    .filter((s) => s.score >= 20)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return null;
  const close = scored.filter((s) => scored[0].score - s.score < 6).map((s) => s.el);
  const chosen = opts.nth ? close[opts.nth - 1] : close[0];
  if (!chosen) return null;
  return { el: chosen, score: scored[0].score, alternatives: close.filter((e) => e !== chosen) };
}

/** The elements nearest to a phrase, for a miss. */
export function nearest(obs: Observation, query: string, limit = 6): InventoryElement[] {
  const qTokens = norm(query)
    .split(" ")
    .filter((t) => t.length > 1);
  return obs.elements
    .map((el) => ({
      el,
      s: qTokens.filter((t) => norm(`${el.role} ${el.name}`).includes(t)).length,
    }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, limit)
    .map((x) => x.el);
}

/**
 * Turn a picked element into an address that a scenario can replay: role+name when
 * Playwright agrees it points at this exact element, then text, then a stable attribute,
 * and the point as a last resort. `nth` is set by matching boxes, not by guessing order.
 */
export const addressFor = Effect.fnUntraced(function* (
  page: Page,
  el: InventoryElement,
): Effect.fn.Return<PlainTarget, BrowserError> {
  const sameBox = (b: { x: number; y: number } | null) =>
    !!b && Math.abs(b.x - el.x) <= 3 && Math.abs(b.y - el.y) <= 3;
  // A checkbox or radio its label draws is in the view at the label's box, not its own.
  const drawnBox = (loc: Locator, box: { x: number; y: number }) =>
    browserCall(() => loc.evaluate(labelBoxOffset)).pipe(
      Effect.map((d) => (d ? { x: box.x + d.dx, y: box.y + d.dy } : null)),
      // A match detached since the count is not this element.
      Effect.catchTag("BrowserError", () => Effect.succeed(null)),
    );
  const nthOf = Effect.fnUntraced(function* (
    loc: Locator,
  ): Effect.fn.Return<{ count: number; nth: number; near?: string } | null, BrowserError> {
    const count = yield* browserCall(() => loc.count()).pipe(
      // A locator that cannot be counted (the page navigated mid-way) matches nothing; the next
      // kind of address is tried, down to the point itself.
      Effect.catchTag("BrowserError", () => Effect.succeed(0)),
    );
    for (let i = 0; i < Math.min(count, 25); i++) {
      const box = yield* browserCall(() => loc.nth(i).boundingBox()).pipe(
        // An element detached since the count has no box, so it is not this one.
        Effect.catchTag("BrowserError", () => Effect.succeed(null)),
      );
      if (
        !sameBox(box) &&
        !(el.tag === "input" && box && sameBox(yield* drawnBox(loc.nth(i), box)))
      )
        continue;
      // A tie is better broken by what sits next to the element than by its position.
      const near = count > 1 ? (yield* browserCall(() => distinguish(loc)))[i] : undefined;
      return { count, nth: i + 1, near };
    }
    return null;
  });
  const tie = (hit: { count: number; nth: number; near?: string }) =>
    hit.count <= 1 ? {} : hit.near ? { near: hit.near } : { nth: hit.nth };

  // "Issues 157" or "v1.64 Popular": the leading label is the element, the rest is a count or a
  // badge that changes. Address the label, so the scenario survives the next issue or badge.
  const rest = el.lead ? el.name.slice(el.lead.length).trim() : "";
  if (el.lead && el.lead.length >= 2 && (/\d/.test(rest) || /^[\p{L}-]{2,12}$/u.test(rest))) {
    const pattern = `^${escapeRe(el.lead)}(?![\\w.])`;
    const hit = yield* nthOf(page.getByRole(el.role as any, { name: new RegExp(pattern) }));
    if (hit && hit.count === 1) return { role: el.role, pattern };
  }
  if (el.name && el.name.length <= 60) {
    const hit = yield* nthOf(page.getByRole(el.role as any, { name: el.name, exact: true }));
    if (hit) return { role: el.role, name: el.name, ...tie(hit) };
  }
  if (el.name) {
    // Long names are usually a card's whole text. A leading slice is a steadier address.
    const head = el.name.slice(0, 40).trim();
    const hit = yield* nthOf(page.getByRole(el.role as any, { name: head, exact: false }));
    if (hit) return { role: el.role, name: head, exact: false, ...tie(hit) };
    const byText = yield* nthOf(page.getByText(el.name, { exact: true }));
    if (byText) return { text: el.name, ...tie(byText) };
  }
  if (el.stable) {
    const css =
      el.stable.kind === "id"
        ? `#${el.stable.value.replace(/([^\w-])/g, "\\$1")}`
        : `[${el.stable.kind}="${el.stable.value.replace(/"/g, '\\"')}"]`;
    const hit = yield* nthOf(page.locator(css));
    if (hit && hit.count === 1) return css;
  }
  return { x: Math.round(el.x + el.width / 2), y: Math.round(el.y + el.height / 2) };
});

/**
 * Durable scenario address for a native app element: prefers unique developer id (`{ id }`),
 * otherwise `{ role, name }` (with 1-based `nth` when several elements share that role and name).
 */
export function nativeAddressFor(
  el: InventoryElement,
  all: readonly InventoryElement[],
): PlainTarget {
  if (el.stable?.kind === "id" && el.stable.value) {
    const sameId = all.filter(
      (e) => e.stable?.kind === "id" && e.stable.value === el.stable!.value,
    );
    if (sameId.length === 1) return { id: el.stable.value };
  }
  if (el.name) {
    const same = all.filter((e) => e.role === el.role && e.name === el.name);
    const idx = same.indexOf(el);
    if (same.length <= 1) return { role: el.role, name: el.name };
    if (idx >= 0) return { role: el.role, name: el.name, nth: idx + 1 };
  }
  return el.stable?.value ? { id: el.stable.value } : { role: el.role, name: el.name };
}

/** What sits on top of an element's centre, when it is not the element itself. */
export const coveredBy = (page: Page, el: InventoryElement): Effect.Effect<string | null> =>
  browserCall(() =>
    page.evaluate(
      ({ x, y, ex, ey, ew, eh }) => {
        const top = document.elementFromPoint(x, y);
        if (!top) return null;
        const r = top.getBoundingClientRect();
        // The element itself, something inside it, or a wrapper of about the same box.
        const inside =
          r.left >= ex - 2 && r.top >= ey - 2 && r.right <= ex + ew + 2 && r.bottom <= ey + eh + 2;
        if (inside) return null;
        let p: Element | null = top;
        while (p) {
          const pr = p.getBoundingClientRect();
          if (Math.abs(pr.left - ex) <= 3 && Math.abs(pr.top - ey) <= 3) return null;
          p = p.parentElement;
        }
        const label =
          top.getAttribute("aria-label") ||
          (top as HTMLElement).innerText?.trim().slice(0, 40) ||
          "";
        return `<${top.tagName.toLowerCase()}${top.getAttribute("role") ? ` role=${top.getAttribute("role")}` : ""}> ${JSON.stringify(label)}`;
      },
      {
        x: el.x + el.width / 2,
        y: el.y + el.height / 2,
        ex: el.x,
        ey: el.y,
        ew: el.width,
        eh: el.height,
      },
    ),
  ).pipe(
    // Only a note on the reply. A page that navigated away mid-check has nothing on top to report.
    Effect.catchTag("BrowserError", () => Effect.succeed(null)),
  );

/**
 * Explicit address forms, for when the agent already knows what it wants:
 * `button:New project`, `text=Deployed`, `css=#project-name`, `120,340`.
 */
export function parseExplicit(query: string): {
  target?: PlainTarget;
  role?: string;
  phrase: string;
} {
  const css = /^css=(.+)$/s.exec(query);
  if (css) return { target: css[1], phrase: query };
  const text = /^text=(.+)$/s.exec(query);
  if (text) return { target: { text: text[1], exact: false }, phrase: query };
  const pt = /^(\d+)\s*,\s*(\d+)$/.exec(query);
  if (pt) return { target: { x: Number(pt[1]), y: Number(pt[2]) }, phrase: query };
  const roled = /^([a-z]+):(.+)$/s.exec(query);
  if (roled && ROLES.has(roled[1])) return { role: roled[1], phrase: roled[2].trim() };
  return { phrase: query };
}

// ---------------------------------------------------------------------------
// Execute and print
// ---------------------------------------------------------------------------

/** A plain target as the session takes it: a pattern becomes a RegExp name. */
const live = (t: PlainTarget): any =>
  typeof t === "object" && "pattern" in t
    ? { role: t.role, name: new RegExp(t.pattern), nth: t.nth, near: t.near }
    : t;

/** A step as the session's own program. */
const stepProgram = (s: Session, step: Step): Effect.Effect<void, StepError | BrowserError> => {
  switch (step.verb) {
    case "goto":
      return s.gotoEffect(step.url, { waitUntil: "domcontentloaded" });
    case "click":
      return s.clickEffect(live(step.target));
    case "hover":
      return s.moveEffect(live(step.target));
    case "scrollTo":
      return s.scrollToEffect(live(step.target));
    case "zoom":
      return s.zoomEffect(live(step.target));
    case "zoomOut":
      return s.zoomOutEffect();
    case "type":
      return s.typeEffect(step.target && live(step.target), step.text);
    case "press":
      return s.pressEffect(step.key);
    case "scroll":
      return s.scrollEffect({ dy: step.dy });
    case "waitFor":
      return s.waitForEffect(live(step.target), {
        state: step.gone ? "hidden" : "visible",
        timeout: step.timeout,
      });
    case "waitUrl":
      return s.waitForURLEffect(new RegExp(step.pattern), { timeout: step.timeout });
    case "wait":
      return s.waitEffect(step.ms);
    case "mark":
      return s.markEffect(step.name);
    case "spotlight":
      return s.spotlightEffect(live(step.target));
    case "spotlightOff":
      return s.spotlightOffEffect();
    case "caption":
      return s.captionEffect(step.text);
    case "say":
      return s.sayEffect(step.text);
    case "sound":
      return s.soundEffect(step.file);
    case "dblclick":
      return s.clickEffect(live(step.target), { clickCount: 2 });
    case "rightClick":
      return s.clickEffect(live(step.target), { button: "right" });
    case "menu":
      return s.menuEffect(step.labels);
    case "drag":
      return s.dragEffect(live(step.from), live(step.to));
    case "select":
      return s.selectEffect(live(step.target), step.option);
    case "upload":
      return s.uploadEffect(live(step.target), step.files);
    case "lapse":
    case "trim":
      // A group only changes how the recording shows its waits; there is nothing to do in the browser.
      return Effect.void;
    case "redact":
      return s.redactEffect(live(step.target));
    case "unredact":
      return s.unredactEffect(step.target && live(step.target));
    case "callout":
      return s.calloutEffect(live(step.target), step.text);
    case "calloutOff":
      return s.calloutOffEffect(step.target && live(step.target));
    case "setValue":
      return s.setValueEffect(live(step.target), step.value);
    case "selectAll":
      return s.selectAllEffect(live(step.target));
    case "setRange":
      return s.setRangeEffect(live(step.target), step.value);
    case "increment":
      return s.stepRangeEffect("increment", live(step.target));
    case "decrement":
      return s.stepRangeEffect("decrement", live(step.target));
  }
};

/**
 * Run a step in a session. Its failure is a `StepError` in the session's own words. It runs in the
 * caller's fiber, so interrupting the caller (the daemon's budget running out) stops the step
 * where it is: a wait stops polling, and a click goes no further.
 */
export const runStep = (s: Session, step: Step): Effect.Effect<void, StepError> =>
  stepProgram(s, step).pipe(
    // A step that throws is a failed step all the same, journaled and reported as one, as it was
    // when the session's methods ran as Promises.
    Effect.catchDefect(Effect.fail),
    Effect.mapError(
      (cause) => new StepError({ step: stepToCode(step), message: messageOf(cause), cause }),
    ),
  );

const lit = (t: PlainTarget | null): string => {
  if (t && typeof t === "object" && "pattern" in t) {
    const { pattern, role, ...rest } = t;
    const tail = Object.entries(rest)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `, ${k}: ${JSON.stringify(v)}`)
      .join("");
    return `{ role: ${JSON.stringify(role)}, name: /${pattern.replace(/\//g, "\\/")}/${tail} }`;
  }
  return litPlain(t);
};
const litPlain = (t: object | string | null) =>
  t === null
    ? "null"
    : JSON.stringify(t)
        .replace(/"(\w+)":/g, "$1: ")
        .replace(/,(\w)/g, ", $1")
        .replace(/^\{/, "{ ")
        .replace(/\}$/, " }");

/** A path as the scenario at `dir` reads it, which is relative to its own folder. */
const fromScenario = (file: string, dir: string | undefined) => {
  if (!dir) return file;
  const rel = relative(dir, file);
  return rel.startsWith(".") || rel.startsWith("/") ? rel : `./${rel}`;
};

/** A step as a scenario line. `dir` is the folder of the scenario it goes into, for an upload's paths. */
export function stepToCode(step: Step, opts: { dir?: string } = {}): string {
  switch (step.verb) {
    case "goto":
      return `await s.goto(${JSON.stringify(step.url)});`;
    case "click":
      return `await s.click(${lit(step.target)});`;
    case "hover":
      return `await s.move(${lit(step.target)});`;
    case "scrollTo":
      return `await s.scrollTo(${lit(step.target)});`;
    case "zoom":
      return `await s.zoom(${lit(step.target)});`;
    case "zoomOut":
      return `await s.zoomOut();`;
    case "type":
      return `await s.type(${lit(step.target)}, ${JSON.stringify(step.text)});`;
    case "press":
      return `await s.press(${JSON.stringify(step.key)});`;
    case "scroll":
      return `await s.scroll({ dy: ${step.dy} });`;
    case "waitFor":
      return `await s.waitFor(${lit(step.target)}${step.gone || step.timeout ? `, { ${[step.gone ? 'state: "hidden"' : "", step.timeout ? `timeout: ${step.timeout}` : ""].filter(Boolean).join(", ")} }` : ""});`;
    case "waitUrl":
      return `await s.waitForURL(/${step.pattern.replace(/\//g, "\\/")}/${step.timeout ? `, { timeout: ${step.timeout} }` : ""});`;
    case "wait":
      return `await s.wait(${step.ms});`;
    case "mark":
      return `// --- ${step.name} ---`;
    case "spotlight":
      return `await s.spotlight(${lit(step.target)});`;
    case "spotlightOff":
      return `await s.spotlightOff();`;
    case "caption":
      return `await s.caption(${JSON.stringify(step.text)});`;
    case "say":
      return `await s.say(${JSON.stringify(step.text)});`;
    case "sound":
      return `await s.sound(${JSON.stringify(step.file)});`;
    case "dblclick":
      return `await s.dblclick(${lit(step.target)});`;
    case "rightClick":
      return `await s.click(${lit(step.target)}, { button: "right" });`;
    case "menu":
      return `await s.menu(${JSON.stringify(step.labels)});`;
    case "drag":
      return `await s.drag(${lit(step.from)}, ${lit(step.to)});`;
    case "select":
      return `await s.select(${lit(step.target)}, ${typeof step.option === "string" ? JSON.stringify(step.option) : litPlain(step.option)});`;
    case "upload": {
      const files = step.files.map((f) => JSON.stringify(fromScenario(f, opts.dir)));
      return `await s.upload(${lit(step.target)}, ${files.length === 1 ? files[0] : `[${files.join(", ")}]`});`;
    }
    case "lapse":
      return `await s.lapse(${step.factor}, async () => {`;
    case "trim":
      return "await s.trim(async () => {";
    case "redact":
      return `await s.redact(${lit(step.target)});`;
    case "unredact":
      return `await s.unredact(${step.target ? lit(step.target) : ""});`;
    case "callout":
      return `await s.callout(${lit(step.target)}, ${JSON.stringify(step.text)});`;
    case "calloutOff":
      return `await s.calloutOff(${step.target ? lit(step.target) : ""});`;
    case "setValue":
      return `await s.setValue(${lit(step.target)}, ${JSON.stringify(step.value)});`;
    case "selectAll":
      return `await s.selectAll(${lit(step.target)});`;
    case "setRange":
      return `await s.setRange(${lit(step.target)}, ${step.value});`;
    case "increment":
      return `await s.increment(${lit(step.target)});`;
    case "decrement":
      return `await s.decrement(${lit(step.target)});`;
  }
}

// ---------------------------------------------------------------------------
// Journal: which steps are the recording, and which were only looking around
// ---------------------------------------------------------------------------

/**
 * Mark detours. When the state after step i equals the state after an earlier step j,
 * everything in between went somewhere and came back (opened a menu and closed it,
 * visited a page and returned), so it is not part of the path. The agent never has to
 * declare a click exploratory up front; it can still override with keep/drop.
 */
export function markDetours(journal: JournalEntry[]): void {
  for (const e of journal) e.detour = false;
  // Where each step really left the page. A step whose effect landed after it reported (a
  // slow client-side navigation) is credited with the state the next step started from.
  const after = new Map<JournalEntry, string>();
  journal.forEach((e, i) => {
    const next = journal.slice(i + 1).find((n) => n.ok);
    after.set(
      e,
      e.stateAfter === e.stateBefore && next && next.stateBefore !== e.stateAfter
        ? next.stateBefore
        : e.stateAfter,
    );
  });
  const changed = (e: JournalEntry) => after.get(e) !== e.stateBefore;
  // Walk forward keeping the "live path": a stack of entries whose states are all distinct.
  const path: JournalEntry[] = [];
  for (const e of journal) {
    if (!e.ok) {
      e.detour = true;
      continue;
    }
    // A phase boundary is a fresh path: setup may open something that the recording closes
    // again, and that is the point of the video, not a detour.
    if (e.step.verb === "mark" && /^(setup|start)$/i.test(e.step.name)) path.length = 0;
    // Typing, key presses and waits often change nothing the fingerprint can see (a canvas
    // terminal, a code editor). Only a click that changes nothing is a likely mistake.
    const unchanged = !changed(e) && e.step.verb !== "click";
    if (isCameraStep(e.step) || unchanged) {
      path.push(e);
      continue;
    }
    // Back where an earlier step left us (or where the journal began): unwind to there.
    let back = -2;
    for (let i = path.length - 1; i >= 0; i--) {
      if (!isCameraStep(path[i].step) && changed(path[i]) && after.get(path[i]) === after.get(e)) {
        back = i;
        break;
      }
    }
    if (back === -2 && path.length && firstState(path) === after.get(e)) back = -1;
    if (back !== -2) {
      for (const d of path.splice(back + 1)) d.detour = true;
      e.detour = true;
    } else {
      path.push(e);
    }
  }
}

const firstState = (path: JournalEntry[]) => path.find((p) => !isCameraStep(p.step))?.stateBefore;

export type Phase = "explore" | "setup" | "record";

/**
 * Which part of the scenario each journal entry belongs to. `screenplay mark setup` opens the
 * unrecorded setup (put the app in the state the video starts from), `screenplay mark start`
 * begins the recording, and everything before either was looking around. With no marks at
 * all, every step is part of the recording.
 */
export function phases(journal: JournalEntry[]): Phase[] {
  const out: Phase[] = [];
  let phase: Phase = "record";
  journal.forEach((e, i) => {
    if (e.step.verb === "mark" && /^setup$/i.test(e.step.name)) {
      out.fill("explore", 0, i);
      phase = "setup";
    } else if (e.step.verb === "mark" && /^start$/i.test(e.step.name)) {
      if (phase !== "setup") out.fill("explore", 0, i);
      phase = "record";
    }
    out.push(phase);
  });
  return out;
}

/** Entries that make it into the export, split into unrecorded setup and the recording. */
export function keptEntries(journal: JournalEntry[]): {
  setup: JournalEntry[];
  record: JournalEntry[];
} {
  const phase = phases(journal);
  const setup: JournalEntry[] = [];
  const record: JournalEntry[] = [];
  journal.forEach((e, i) => {
    const marker = e.step.verb === "mark" && /^(setup|start)$/i.test(e.step.name);
    // A lapse or trim is written around its kept steps, not as a step of its own.
    if (marker || opensGroup(e.step) || e.drop || (!e.keep && !e.setup && e.detour)) return;
    // A redaction made while looking around still has to hide the data in the take, so it runs first.
    const hides = e.ok && (e.step.verb === "redact" || e.step.verb === "unredact");
    // Asking to keep (or set up) a step from before the marks can only mean: run it first.
    if (e.setup || phase[i] === "setup" || (phase[i] === "explore" && (e.keep || hides)))
      setup.push(e);
    else if (phase[i] === "record") record.push(e);
  });
  return { setup, record };
}

/** Each step, and where it lands in the export. */
export function journalLines(journal: JournalEntry[]): JournalLine[] {
  const kept = keptEntries(journal);
  const setup = new Set(kept.setup.map((e) => e.id));
  const record = new Set(kept.record.map((e) => e.id));
  const phase = phases(journal);
  return journal.map((e, i) => {
    let lands: JournalLine["lands"] = setup.has(e.id)
      ? "setup"
      : record.has(e.id)
        ? "record"
        : e.drop
          ? "drop"
          : !e.ok
            ? "failed"
            : e.detour
              ? "detour"
              : phase[i] === "explore"
                ? "explore"
                : "mark";
    // A lapse or trim lands where its steps do. One with none kept yet lands where a step taken now would.
    if (opensGroup(e.step) && e.ok && !e.drop) {
      const members = journal.filter((m) => m.group?.id === e.id);
      lands = members.some((m) => record.has(m.id))
        ? "record"
        : members.some((m) => setup.has(m.id))
          ? "setup"
          : phase[i];
    }
    return { id: e.id, code: e.code, lands, ...(e.group ? { group: e.group.id } : {}) };
  });
}

/** The journal as `screenplay journal` prints it: a group's steps indented under it, and closed after the last. */
export function formatJournal(journal: JournalEntry[]): string[] {
  const lines = journalLines(journal);
  const out: string[] = [];
  lines.forEach((e, i) => {
    out.push(`#${String(e.id).padEnd(3)} ${e.lands.padEnd(8)} ${e.group ? "  " : ""}${e.code}`);
    const group = e.group ?? (opensGroup(journal[i].step) ? e.id : undefined);
    if (group !== undefined && lines[i + 1]?.group !== group) out.push(`${" ".repeat(14)}});`);
  });
  return out;
}

export const STEPS_BEGIN = "// screenplay:steps-begin";
export const STEPS_END = "// screenplay:steps-end";
export const SETUP_BEGIN = "// screenplay:setup-begin";
export const SETUP_END = "// screenplay:setup-end";

export type BlockKind = "steps" | "setup";
const markers = (kind: BlockKind) =>
  kind === "setup" ? [SETUP_BEGIN, SETUP_END] : [STEPS_BEGIN, STEPS_END];

const blockHash = (lines: string) =>
  createHash("sha1").update(lines.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 10);

/**
 * Journal entries as scenario lines, wrapped in markers so a later export can replace just
 * them. Recorded steps get beats between them so the video can be read; setup steps run
 * back to back because nobody watches them.
 */
export function stepsBlock(
  startUrl: string,
  entries: JournalEntry[],
  kind: BlockKind = "steps",
  indent = "    ",
): string {
  const body: string[] = [];
  let prevUrl = startUrl;
  // Nobody watches setup, so a lapse or trim there would change nothing: its steps are written bare.
  const groupOf = (e: JournalEntry | undefined) => (kind === "setup" ? undefined : e?.group);
  /** The group whose wrapper is open in the block. */
  let open: number | undefined;
  const push = (line: string) => body.push(open === undefined ? line : `  ${line}`);
  for (const [i, e] of entries.entries()) {
    const group = groupOf(e);
    if (group && group.id !== open) {
      body.push(group.open);
      open = group.id;
    }
    // A wrapper closes after its last kept step, so the beat after it plays at the usual speed.
    const close = () => {
      if (open === undefined || groupOf(entries[i + 1])?.id === open) return;
      body.push("});");
      open = undefined;
    };
    push(e.code);
    if (e.step.verb === "mark") {
      close();
      continue;
    }
    // A navigation needs the new page to be usable; anything else needs a beat to read.
    if (e.urlAfter.split(/[?#]/)[0] !== prevUrl.split(/[?#]/)[0] || e.step.verb === "goto")
      push("await s.ready();");
    prevUrl = e.urlAfter;
    close();
    if (kind === "setup") continue;
    // A zoom, spotlight or callout needs time on screen before anything else happens; other steps need a
    // beat. An explicit wait that follows is that time already, so none is added on top of it.
    const next = entries.slice(i + 1).find((n) => n.step.verb !== "mark");
    if (isOverlayStep(e.step) || e.step.verb === "wait" || next?.step.verb === "wait") continue;
    if (e.step.verb === "zoom" || e.step.verb === "spotlight" || e.step.verb === "callout")
      push("await s.wait(1400);");
    else if (next) push(`await s.wait(${e.step.verb === "type" ? 600 : 800});`);
  }
  const [begin, end] = markers(kind);
  const inner = body.map((l) => indent + l).join("\n");
  return `${indent}${begin} ${blockHash(inner)} (replaced by \`screenplay session export\`; edits outside this block are kept)\n${inner}\n${indent}${end}`;
}

/**
 * Put a fresh block into an existing scenario file. Everything outside the markers
 * (config, imports, helpers, login) is the author's and is left alone. Refuses when the
 * file has no such block, or when the block was edited by hand since it was written
 * (unless `opts.force` is true).
 */
export function replaceStepsBlock(
  source: string,
  block: string,
  kind: BlockKind = "steps",
  opts: { force?: boolean } = {},
): { source?: string; refused?: string } {
  const lines = source.split("\n");
  // Files exported before a rename carry "// takeone:" or "// avr:" markers. Find any; write the new ones.
  let [begin, end] = markers(kind);
  if (!lines.some((l) => l.includes(begin))) {
    for (const old of ["// takeone:", "// avr:"]) {
      const legacy = [begin, end].map((m) => m.replace("// screenplay:", old));
      if (lines.some((l) => l.includes(legacy[0]))) {
        [begin, end] = legacy;
        break;
      }
    }
  }
  const b = lines.findIndex((l) => l.includes(begin));
  const e = lines.findIndex((l, i) => i > b && l.includes(end));
  if (b < 0 || e < 0)
    return {
      refused:
        kind === "setup"
          ? `the journal has setup steps, but the file has no setup block. Put two lines before startRecording() in the scenario body, "${begin}" and "${end}", and export again`
          : `it has contents but no steps block. To add the steps to this file, put two lines where they belong in the scenario body, "${begin}" and "${end}", and export again`,
    };
  const recorded = new RegExp(`${begin.slice(3)} (\\w+)`).exec(lines[b])?.[1];
  const current = lines.slice(b + 1, e).join("\n");
  // Empty markers are a placeholder the author put there: fill them.
  const placeholder = !recorded && !current.trim();
  if (!opts.force && !placeholder && recorded !== blockHash(current))
    return { refused: `the ${kind} block was edited by hand since the last export` };
  const indent = /^\s*/.exec(lines[b])![0];
  const fresh = block.split("\n").map((l) => indent + l.trimStart());
  return { source: [...lines.slice(0, b), ...fresh, ...lines.slice(e + 1)].join("\n") };
}

/** A new scenario file around a steps block. */
export function exportScenario(opts: {
  name: string;
  startUrl: string;
  block: string;
  setupBlock?: string;
  importFrom?: string;
  hasSetup?: boolean;
  pkg: string;
  viewport?: { width: number; height: number; deviceScaleFactor: number };
  /** The app the session ran: the scenario launches it, so it starts with no goto. */
  app?: AppConfig;
}): string {
  // The session's app, after the base scenario's config: one started with --app, or with other
  // args or a profile, records what it rehearsed, and with no goto it could launch nothing else.
  const app = opts.app ? `, app: ${JSON.stringify(opts.app)}` : "";
  const cfg = opts.importFrom
    ? `{ ...base.config, name: ${JSON.stringify(opts.name)}${app} }`
    : `{ name: ${JSON.stringify(opts.name)}${app}${opts.viewport ? `, viewport: ${JSON.stringify(opts.viewport)}` : ""} }`;
  // Avoid stacking redundant beats when the steps block already opens with a wait/zoom or ends with a wait.
  const codeLines = opts.block
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("//"));
  const firstCode = codeLines[0] ?? "";
  const lastCode = codeLines.at(-1) ?? "";
  const leadingWait =
    firstCode.startsWith("await s.wait(") || firstCode.startsWith("await s.zoom(")
      ? ""
      : "    await s.wait(800);\n";
  const trailingWait = lastCode.startsWith("await s.wait(") ? "" : "    await s.wait(1200);\n";
  const scenario = `defineScenario(${cfg}, async (s) => {
${opts.hasSetup ? '    // Log in the same way the session did. Not recorded.\n    await s.run(base.explore!.setup!, "setup");\n' : ""}${opts.app ? "" : `    await s.goto(${JSON.stringify(opts.startUrl)});\n`}    await s.ready();
${opts.setupBlock ? `\n    // Not recorded: puts the app in the state the video starts from.\n${opts.setupBlock}\n` : ""}
    await s.startRecording();
${leadingWait}${opts.block}
${trailingWait}    await s.stopRecording();
  })`;
  return `// Written by \`screenplay session export\`. Edit the config freely: a later export only replaces the steps block.
import { defineScenario${opts.importFrom ? ", withExplore" : ""} } from ${JSON.stringify(opts.pkg)};
${opts.importFrom ? `import base from ${JSON.stringify(opts.importFrom)};\n` : ""}
export default ${opts.importFrom ? `withExplore(\n  ${scenario},\n  base.explore ?? { pages: [] },\n)` : scenario};
`;
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
