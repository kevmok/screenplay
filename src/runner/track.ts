/**
 * Elements the video draws over (a redaction, a callout), followed frame by frame.
 *
 * A spotlight is measured after each step, which is enough for a dimmed hole. A redaction is
 * not: during a scroll the text it hides would slide out from under a box measured before the
 * scroll. So the page measures these elements itself, in a requestAnimationFrame loop, and
 * reports each change with its wall-clock time. The screencast stamps its frames on the same
 * clock, so the compositor can match every frame to where the elements were when it was drawn.
 * Measuring a few elements takes microseconds, and the loop paints nothing, so Chromium sends
 * no extra frames for it.
 *
 * What is followed is a rule: a CSS selector or a text, matched in the page whenever the DOM
 * changes, so an element that appears later is covered from its first frame; or elements Node
 * resolved (a `{ role, name }`, a handle, a Playwright locator), handed in after each step and
 * page load. A selector string is one of the rules or nothing: see {@link pageSelector}.
 */
import type { Locator, Page } from "playwright";
import { Effect } from "effect";
import type { Rect } from "../types.js";
import { tryPage } from "../resolver.js";

/** A rule the page matches on its own. */
export interface PageRule {
  id: string;
  /** Every element matching this CSS selector. */
  css?: string;
  /**
   * The smallest elements whose text, their children's included, holds a string in any case, is
   * the whole string with `exact`, or matches a RegExp given as source and flags: see `findText`.
   */
  text?: { value: string; exact?: boolean } | { source: string; flags: string };
}

/** Where a rule's elements are, by rule id, in viewport CSS px. An empty list: none on screen. */
export type Tracked = Record<string, Rect[]>;

/** The binding the page reports through. {@link installTracker} writes the name out. */
const BINDING = "__screenplayTracked";

/**
 * Runs inside the page, at document start and again whenever the rules change. Installs the
 * tracker once per document, then replaces the page-matched rules. Elements handed in from Node
 * stay until Node hands in others.
 */
export const installTracker = (rules: PageRule[]) => {
  // Init scripts run in every frame. An iframe's boxes are in its own coordinates, so only the
  // top document reports; an iframe is hidden by a selector for the iframe element itself.
  if (window.top !== window) return;
  type Inset = { dx: number; dy: number; width: number; height: number };
  type State = {
    rules: PageRule[];
    /** Elements matched in the page, by rule. */
    found: Map<string, Element[]>;
    /** Elements handed in from Node, by rule, with how much of each box to cover. */
    given: Map<string, { els: Element[]; inset: Map<Element, Inset> }>;
    sent: Map<string, string>;
    dirty: boolean;
    /** Whether a text may have changed since the text rules were matched. An attribute changes none, but a button input's value. */
    textDirty: boolean;
    running: boolean;
    measure: () => Record<string, { x: number; y: number; width: number; height: number }[]>;
    give: (id: string, els: Element[], insets?: (Inset | null)[]) => void;
    drop: (id: string) => void;
    setRules: (rules: PageRule[]) => void;
  };
  // The binding's name is written out: this runs in the page, where nothing of this module is.
  const w = window as unknown as {
    __screenplayTrack?: State;
    __screenplayTracked?: (json: string) => void;
  };
  let T = w.__screenplayTrack;
  if (!T) {
    const round = (n: number) => Math.round(n * 2) / 2;
    // Any change to the DOM may add or remove a match, so the rules are matched again on the next
    // frame. An attribute changes no element's text, so it runs only the CSS rules again.
    const OBSERVED: MutationObserverInit = {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    };
    const observer = new MutationObserver((changes) => {
      state.dirty = true;
      state.textDirty ||= changes.some(
        (c) => c.type !== "attributes" || c.target.nodeName === "INPUT",
      );
    });
    // Text is read as Playwright's text engine reads it, so the page finds what getByText finds
    // after each step: without zero-width spaces and soft hyphens, whitespace run together.
    const norm = (s: string) =>
      s
        .replace(/[\u200b\u00ad]/g, "")
        .trim()
        .replace(/\s+/g, " ");
    const skipped = (el: Element) =>
      el.nodeName === "SCRIPT" || el.nodeName === "STYLE" || el.nodeName === "NOSCRIPT";
    /** Shadow roots the observer watches too: a change inside one is no change to the document. */
    const watched = new WeakSet<ShadowRoot>();
    /**
     * An element's text with its children's and its open shadow root's, hidden or not, as
     * getByText reads it. A button input's is its value. Kept for one pass over the rules.
     */
    const fullText = (node: Element | ShadowRoot, texts: Map<Node, string>): string => {
      let s = texts.get(node);
      if (s !== undefined) return s;
      s = "";
      if (
        node instanceof HTMLInputElement &&
        (node.type === "submit" || node.type === "button" || node.type === "reset")
      )
        s = node.value;
      else if (node.nodeType !== Node.ELEMENT_NODE || !skipped(node as Element)) {
        for (let c = node.firstChild; c; c = c.nextSibling) {
          if (c.nodeType === Node.TEXT_NODE) s += (c as Text).data;
          else if (c.nodeType === Node.ELEMENT_NODE) s += fullText(c as Element, texts);
        }
        // A shadow root has none of its own.
        const root = (node as Element).shadowRoot;
        if (root) {
          if (!watched.has(root)) {
            watched.add(root);
            observer.observe(root, OBSERVED);
          }
          s += fullText(root, texts);
        }
      }
      texts.set(node, s);
      return s;
    };
    /**
     * A RegExp source that finds a string in a text as getByText reads the text: zero-width
     * spaces and soft hyphens may come between its letters, and a space stands for a run of
     * whitespace. Matched on each element's text as it is: normalising a copy of the text instead
     * costs a pass over the page's text for each element above a match. Without `exact`, an i also
     * matches İ, which lower-cases to an i and a dot.
     */
    const textPattern = (value: string, exact: boolean) => {
      const zw = "[\u200b\u00ad]*",
        space = "[\\s\u200b\u00ad]*\\s[\\s\u200b\u00ad]*";
      let p = "",
        letter = false;
      for (const c of norm(value)) {
        if (c === " ") {
          p += space;
          letter = false;
          continue;
        }
        if (letter) p += zw;
        const plain = c.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
        p += exact
          ? plain
          : c === "i" || c === "I"
            ? "[iI\u0130]"
            : c === "\u0130"
              ? "(?:\u0130|i\u0307)"
              : plain;
        letter = true;
      }
      return p;
    };
    /**
     * The elements that show a text: each whose text holds it (a string, in any case), is it (a
     * string with `exact`), or matches it (a RegExp), and none of whose children's does, as
     * getByText finds them. A text split across children, `<span>Jane</span> Smith`, is in their
     * parent. A parent with a match outside its matching children (split, or in its own text) is
     * kept too: getByText leaves it out, and its match would show.
     */
    const findText = (t: NonNullable<PageRule["text"]>, texts: Map<Node, string>): Element[] => {
      const body = document.body;
      if (!body) return [];
      /** Whether a text matches, how many times, and whether anything inside it could. */
      let is: (s: string) => boolean, count: (s: string) => number, could: (s: string) => boolean;
      if ("source" in t) {
        // Tested on the text as it is, as getByText tests a RegExp.
        const one = new RegExp(t.source, t.flags.replace("g", ""));
        const all = new RegExp(t.source, one.flags + "g");
        is = (s) => {
          // A sticky RegExp tests from where its last match ended.
          one.lastIndex = 0;
          return one.test(s);
        };
        count = (s) => {
          let n = 0;
          for (const m of s.matchAll(all)) if (m[0]) n++;
          return n;
        };
        // A child's text is part of its parent's, so a match in a child is a match in its parent,
        // and an element without one is not looked into. Unless the RegExp looks round its match
        // (an anchor, a word boundary, a lookaround, sticky): /^Jane$/ matches a child's "Jane"
        // and not its parent's "Jane Smith", so every element is tested.
        could = /[\^$]|\\[bB]|\(\?<?[=!]/.test(t.source) || t.flags.includes("y") ? () => true : is;
      } else {
        const p = textPattern(t.value, !!t.exact);
        // A child's text is part of its parent's, so a child can hold the text only where its
        // parent does: an element without it is not looked into.
        const inside = new RegExp(p, t.exact ? "u" : "iu");
        could = (s) => inside.test(s);
        if (t.exact) {
          const whole = new RegExp(`^[\\s\u200b\u00ad]*${p}[\\s\u200b\u00ad]*$`, "u");
          is = (s) => whole.test(s);
          count = (s) => (whole.test(s) ? 1 : 0);
        } else {
          const every = new RegExp(p, "giu");
          is = could;
          count = (s) => {
            // Every place it starts, overlapping or not.
            let n = 0;
            every.lastIndex = 0;
            for (let m = every.exec(s); m; m = every.exec(s)) {
              n++;
              every.lastIndex = m.index + (s.codePointAt(m.index)! > 0xffff ? 2 : 1);
            }
            return n;
          };
        }
      }
      const out = new Set<Element>();
      const visit = (node: Element | ShadowRoot, s: string, matched: boolean) => {
        let inChildren = 0,
          childMatched = false;
        const kids: (Element | ShadowRoot)[] = [...node.children];
        const root = (node as Element).shadowRoot;
        if (root) kids.push(root);
        for (const kid of kids) {
          if (kid !== root && skipped(kid as Element)) continue;
          const ks = fullText(kid, texts);
          if (!could(ks)) continue;
          const m = is(ks);
          if (m) {
            childMatched = true;
            inChildren += count(ks);
          }
          visit(kid, ks, m);
        }
        if (matched && (!childMatched || count(s) > inChildren))
          out.add(node instanceof ShadowRoot ? node.host : node);
      };
      const s = fullText(body, texts);
      if (could(s)) visit(body, s, is(s));
      return [...out];
    };
    const findCss = (css: string): Element[] => {
      try {
        return Array.from(document.querySelectorAll(css));
      } catch {
        // The redaction checked that the page parses it (cssProblem), so this is a page that
        // broke querySelectorAll. The other rules still run, and Node hands in what it finds.
        return [];
      }
    };
    /** The ancestors that hide an element's overflow, found once per element until the DOM changes. */
    let clips = new WeakMap<Element, { el: Element; x: boolean; y: boolean }[]>();
    const clipsOf = (el: Element) => {
      let list = clips.get(el);
      if (list) return list;
      list = [];
      for (
        let p = el.parentElement;
        p && p !== document.body && p !== document.documentElement;
        p = p.parentElement
      ) {
        const cs = getComputedStyle(p);
        if (cs.overflowX !== "visible" || cs.overflowY !== "visible")
          list.push({ el: p, x: cs.overflowX !== "visible", y: cs.overflowY !== "visible" });
        if (cs.position === "fixed") break;
      }
      clips.set(el, list);
      return list;
    };
    /** What of a box shows: clipped by every ancestor that hides its overflow, and by the viewport. */
    const shown = (
      el: Element,
      r: DOMRect | { left: number; top: number; right: number; bottom: number },
    ) => {
      let x0 = r.left,
        y0 = r.top,
        x1 = r.right,
        y1 = r.bottom;
      for (const c of clipsOf(el)) {
        const b = c.el.getBoundingClientRect();
        if (c.x) {
          x0 = Math.max(x0, b.left);
          x1 = Math.min(x1, b.right);
        }
        if (c.y) {
          y0 = Math.max(y0, b.top);
          y1 = Math.min(y1, b.bottom);
        }
      }
      x0 = Math.max(x0, 0);
      y0 = Math.max(y0, 0);
      x1 = Math.min(x1, innerWidth);
      y1 = Math.min(y1, innerHeight);
      if (x1 - x0 < 1 || y1 - y0 < 1) return null;
      return { x: round(x0), y: round(y0), width: round(x1 - x0), height: round(y1 - y0) };
    };
    const state: State = {
      rules: [],
      found: new Map(),
      given: new Map(),
      sent: new Map(),
      dirty: true,
      textDirty: true,
      running: false,
      measure() {
        if (state.dirty) {
          state.dirty = false;
          clips = new WeakMap();
          // Each element's text is read once for all the text rules.
          const texts = state.textDirty ? new Map<Node, string>() : null;
          state.textDirty = false;
          for (const rule of state.rules) {
            if (rule.css) state.found.set(rule.id, findCss(rule.css));
            else if (rule.text && texts) state.found.set(rule.id, findText(rule.text, texts));
          }
        }
        const out: Record<string, { x: number; y: number; width: number; height: number }[]> = {};
        const ids = new Set([...state.rules.map((r) => r.id), ...state.given.keys()]);
        for (const id of ids) {
          const given = state.given.get(id);
          const els = new Set([...(state.found.get(id) ?? []), ...(given?.els ?? [])]);
          const rects: { x: number; y: number; width: number; height: number }[] = [];
          for (const el of els) {
            if (
              !el.isConnected ||
              !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
            )
              continue;
            const box = el.getBoundingClientRect();
            if (box.width < 1 || box.height < 1) continue;
            const inset = given?.inset.get(el);
            const r = inset
              ? {
                  left: box.left + inset.dx,
                  top: box.top + inset.dy,
                  right: box.left + inset.dx + inset.width,
                  bottom: box.top + inset.dy + inset.height,
                }
              : box;
            const s = shown(el, r);
            if (s) rects.push(s);
          }
          out[id] = rects;
        }
        return out;
      },
      give(id, els, insets) {
        const inset = new Map<Element, Inset>();
        els.forEach((el, i) => {
          const v = insets?.[i];
          if (v) inset.set(el, v);
        });
        state.given.set(id, { els, inset });
        start();
      },
      drop(id) {
        state.given.delete(id);
        state.found.delete(id);
        state.rules = state.rules.filter((r) => r.id !== id);
        state.sent.delete(id);
      },
      setRules(next) {
        state.rules = next;
        state.dirty = true;
        state.textDirty = true;
        start();
      },
    };
    const tick = () => {
      const report = w.__screenplayTracked;
      if (!state.rules.length && !state.given.size) {
        state.running = false;
        return;
      }
      const now = state.measure();
      const changed: Record<string, unknown> = {};
      let any = false;
      for (const [id, rects] of Object.entries(now)) {
        const key = JSON.stringify(rects);
        if (state.sent.get(id) === key) continue;
        state.sent.set(id, key);
        changed[id] = rects;
        any = true;
      }
      if (any && typeof report === "function")
        report(JSON.stringify({ t: Date.now(), rules: changed }));
      requestAnimationFrame(tick);
    };
    const start = () => {
      if (state.running) return;
      state.running = true;
      requestAnimationFrame(tick);
    };
    observer.observe(document, OBSERVED);
    T = w.__screenplayTrack = state;
  }
  T.setRules(rules);
};

/** A text rule, as a `{ text }` target gives it. */
export type TextRule = { text: string | RegExp; exact?: boolean };

/**
 * A selector string as the page follows it: CSS, with or without Playwright's `css=`, or a text
 * (`text=…`, or a quoted string), as `{ text }` matches it. `null`: a Playwright selector the page
 * has no matcher for, such as `xpath=`, `role=` or a `>>` chain. Node could find its elements only
 * after each step, so one that appeared between steps would show until the next.
 */
export function pageSelector(selector: string): string | TextRule | null {
  const s = selector.trim();
  // A chain, outside any quoted part.
  if (s.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, "").includes(">>")) return null;
  // Playwright reads `engine=body` when the part before the first `=` is a bare name.
  const eq = s.indexOf("=");
  const engine =
    eq > 0 && /^[a-zA-Z_0-9+:*-]+$/.test(s.slice(0, eq).trim()) ? s.slice(0, eq).trim() : null;
  if (engine === "css") return s.slice(eq + 1).trim();
  if (engine === "text") return textRule(s.slice(eq + 1).trim());
  if (engine) return null;
  if (s.length > 1 && (s[0] === '"' || s[0] === "'") && s.at(-1) === s[0]) return textRule(s);
  // XPath, which Playwright reads from a leading `//` or `..`.
  if (/^\(*\/\//.test(s) || s.startsWith("..")) return null;
  return s;
}

/** Playwright's `text=` body: a quoted string matches the whole text, `/re/flags` a RegExp, anything else a part of it in any case. */
const textRule = (body: string): TextRule => {
  const re = /^\/(.+)\/([dgimsuvy]*)$/s.exec(body);
  if (re) return { text: new RegExp(re[1], re[2]) };
  if (body.length > 1 && (body[0] === '"' || body[0] === "'") && body.at(-1) === body[0])
    return { text: body.slice(1, -1).replace(/\\(.)/g, "$1"), exact: true };
  return { text: body, exact: false };
};

/** Why the page cannot match a CSS selector, or `null` when it can. Checked on an empty fragment, so nothing is matched. */
export const cssProblem = (page: Page, css: string) =>
  tryPage(() =>
    page.evaluate((css) => {
      try {
        document.createDocumentFragment().querySelector(css);
        return null;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    }, css),
  );

/** One page's tracker, shared by every session on the page. */
interface Tracker {
  installed: boolean;
  /** The rules the last init script carries. */
  scripted?: string;
  listener: ((t: number, tracked: Tracked) => void) | null;
}

const trackers = new WeakMap<Page, Tracker>();

const trackerOf = (page: Page): Tracker => {
  let tr = trackers.get(page);
  if (!tr) trackers.set(page, (tr = { installed: false, listener: null }));
  return tr;
};

/**
 * Start following elements on a page, or change which. `listen` gets each change with the page's
 * wall-clock time. Every navigation runs the tracker again, with the rules as they are now.
 */
export const trackRules = Effect.fnUntraced(function* (
  page: Page,
  rules: PageRule[],
  listen: (t: number, tracked: Tracked) => void,
) {
  const tr = trackerOf(page);
  tr.listener = listen;
  if (!tr.installed) {
    tr.installed = true;
    yield* tryPage(() =>
      page.exposeBinding(BINDING, (source, json: string) => {
        if (source.frame !== page.mainFrame()) return;
        const { t, rules } = JSON.parse(json) as { t: number; rules: Tracked };
        tr.listener?.(t, rules);
      }),
    );
  }
  // Init scripts cannot be taken back, so each change adds one. They run in order, so a new
  // document ends with the last, current rules. Rules change a handful of times in a take.
  const key = JSON.stringify(rules);
  if (key !== tr.scripted) {
    tr.scripted = key;
    yield* tryPage(() => page.addInitScript(installTracker, rules));
  }
  yield* tryPage(() => page.evaluate(installTracker, rules)).pipe(
    // A page mid-navigation runs the init script as its new document starts.
    Effect.catchTag("BrowserError", () => Effect.void),
  );
});

/**
 * Hand the page the elements a locator matches now, for a rule. `inset` covers part of each box
 * (a callout points at what is drawn), as an offset and size from the box's corner.
 */
export const giveElements = (
  page: Page,
  id: string,
  loc: Locator,
  inset?: { dx: number; dy: number; width: number; height: number } | null,
) =>
  tryPage(() =>
    loc.evaluateAll(
      (els, a) => {
        const T = (
          window as unknown as {
            __screenplayTrack?: { give: (id: string, els: Element[], insets?: unknown[]) => void };
          }
        ).__screenplayTrack;
        T?.give(a.id, els, a.inset ? els.map(() => a.inset) : undefined);
        return els.length;
      },
      { id, inset: inset ?? null },
    ),
  ).pipe(
    // A page that navigated mid-call has none of these elements now; the next step hands them in again.
    Effect.catchTag("BrowserError", () => Effect.succeed(0)),
  );

/** Stop following a rule's elements. */
export const dropRule = (page: Page, id: string) =>
  tryPage(() =>
    page.evaluate(
      (id) =>
        (
          window as unknown as { __screenplayTrack?: { drop: (id: string) => void } }
        ).__screenplayTrack?.drop(id),
      id,
    ),
  ).pipe(Effect.catchTag("BrowserError", () => Effect.void));

/** Where every followed element is now. Fails when the page cannot be asked. */
export const measure = (page: Page) =>
  tryPage(() =>
    page.evaluate(
      () =>
        (
          window as unknown as { __screenplayTrack?: { measure: () => Tracked } }
        ).__screenplayTrack?.measure() ?? {},
    ),
  );

/** Where every followed element is now. A page that cannot be asked has none on screen. */
export const measureNow = (page: Page): Effect.Effect<Tracked> =>
  measure(page).pipe(Effect.catchTag("BrowserError", () => Effect.succeed({} as Tracked)));
