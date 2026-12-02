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
 * page load.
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
  /** Every element whose own text matches: a string, any case, or the whole text with `exact`; or a RegExp as source and flags. */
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
    running: boolean;
    measure: () => Record<string, { x: number; y: number; width: number; height: number }[]>;
    give: (id: string, els: Element[], insets?: (Inset | null)[]) => void;
    drop: (id: string) => void;
    setRules: (rules: PageRule[]) => void;
  };
  // The binding's name is written out: this runs in the page, where nothing of this module is.
  const w = window as unknown as { __screenplayTrack?: State; __screenplayTracked?: (json: string) => void };
  let T = w.__screenplayTrack;
  if (!T) {
    const round = (n: number) => Math.round(n * 2) / 2;
    const textOf = (s: string) => s.replace(/\s+/g, " ").trim();
    const scan = (rule: PageRule): Element[] => {
      if (rule.css) {
        try {
          return Array.from(document.querySelectorAll(rule.css));
        } catch {
          // Not CSS (a Playwright selector such as text=…): Node resolves it and hands the elements in.
          return [];
        }
      }
      const t = rule.text;
      if (!t || !document.body) return [];
      let test: (s: string) => boolean;
      if ("source" in t) {
        const re = new RegExp(t.source, t.flags.replace("g", ""));
        test = (s) => re.test(s);
      } else {
        const want = textOf(t.value);
        const lower = want.toLowerCase();
        test = t.exact ? (s) => s === want : (s) => s.toLowerCase().includes(lower);
      }
      const out = new Set<Element>();
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement;
        if (!parent || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(parent.tagName)) continue;
        const s = textOf(node.textContent ?? "");
        if (s && test(s)) out.add(parent);
      }
      return [...out];
    };
    /** The ancestors that hide an element's overflow, found once per element until the DOM changes. */
    let clips = new WeakMap<Element, { el: Element; x: boolean; y: boolean }[]>();
    const clipsOf = (el: Element) => {
      let list = clips.get(el);
      if (list) return list;
      list = [];
      for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (cs.overflowX !== "visible" || cs.overflowY !== "visible") list.push({ el: p, x: cs.overflowX !== "visible", y: cs.overflowY !== "visible" });
        if (cs.position === "fixed") break;
      }
      clips.set(el, list);
      return list;
    };
    /** What of a box shows: clipped by every ancestor that hides its overflow, and by the viewport. */
    const shown = (el: Element, r: DOMRect | { left: number; top: number; right: number; bottom: number }) => {
      let x0 = r.left, y0 = r.top, x1 = r.right, y1 = r.bottom;
      for (const c of clipsOf(el)) {
        const b = c.el.getBoundingClientRect();
        if (c.x) { x0 = Math.max(x0, b.left); x1 = Math.min(x1, b.right); }
        if (c.y) { y0 = Math.max(y0, b.top); y1 = Math.min(y1, b.bottom); }
      }
      x0 = Math.max(x0, 0); y0 = Math.max(y0, 0); x1 = Math.min(x1, innerWidth); y1 = Math.min(y1, innerHeight);
      if (x1 - x0 < 1 || y1 - y0 < 1) return null;
      return { x: round(x0), y: round(y0), width: round(x1 - x0), height: round(y1 - y0) };
    };
    const state: State = {
      rules: [],
      found: new Map(),
      given: new Map(),
      sent: new Map(),
      dirty: true,
      running: false,
      measure() {
        if (state.dirty) {
          state.dirty = false;
          clips = new WeakMap();
          for (const rule of state.rules) state.found.set(rule.id, scan(rule));
        }
        const out: Record<string, { x: number; y: number; width: number; height: number }[]> = {};
        const ids = new Set([...state.rules.map((r) => r.id), ...state.given.keys()]);
        for (const id of ids) {
          const given = state.given.get(id);
          const els = new Set([...(state.found.get(id) ?? []), ...(given?.els ?? [])]);
          const rects: { x: number; y: number; width: number; height: number }[] = [];
          for (const el of els) {
            if (!el.isConnected || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
            const box = el.getBoundingClientRect();
            if (box.width < 1 || box.height < 1) continue;
            const inset = given?.inset.get(el);
            const r = inset
              ? { left: box.left + inset.dx, top: box.top + inset.dy, right: box.left + inset.dx + inset.width, bottom: box.top + inset.dy + inset.height }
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
      if (any && typeof report === "function") report(JSON.stringify({ t: Date.now(), rules: changed }));
      requestAnimationFrame(tick);
    };
    const start = () => {
      if (state.running) return;
      state.running = true;
      requestAnimationFrame(tick);
    };
    // Any change to the DOM may add or remove a match, so the rules are matched again on the next frame.
    new MutationObserver(() => (state.dirty = true)).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
    T = w.__screenplayTrack = state;
  }
  T.setRules(rules);
};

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
export const trackRules = Effect.fnUntraced(function* (page: Page, rules: PageRule[], listen: (t: number, tracked: Tracked) => void) {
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
export const giveElements = (page: Page, id: string, loc: Locator, inset?: { dx: number; dy: number; width: number; height: number } | null) =>
  tryPage(() =>
    loc.evaluateAll(
      (els, a) => {
        const T = (window as unknown as { __screenplayTrack?: { give: (id: string, els: Element[], insets?: unknown[]) => void } }).__screenplayTrack;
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
  tryPage(() => page.evaluate((id) => (window as unknown as { __screenplayTrack?: { drop: (id: string) => void } }).__screenplayTrack?.drop(id), id)).pipe(
    Effect.catchTag("BrowserError", () => Effect.void),
  );

/** Where every followed element is now. A page that cannot be asked has none on screen. */
export const measureNow = (page: Page): Effect.Effect<Tracked> =>
  tryPage(() => page.evaluate(() => (window as unknown as { __screenplayTrack?: { measure: () => Tracked } }).__screenplayTrack?.measure() ?? {})).pipe(
    Effect.catchTag("BrowserError", () => Effect.succeed({} as Tracked)),
  );
