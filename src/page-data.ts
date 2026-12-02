/**
 * A look's page as data, for code that picks its own targets. It is read off the same
 * Observation the view text is printed from, with the same numbers and the same filter, so a
 * script and the text it would print never disagree about what is on the page.
 */
import { formatGist, lookMatches, type Observation } from "./observe.js";
import type { InventoryElement } from "./inventory.js";
import type { ElementRef, LookPage, PageElement } from "./protocol.js";
import { nearest } from "./runner/live.js";

export function pageData(o: Observation, opts: { role?: string; filter?: string } = {}): LookPage {
  return {
    url: o.url,
    title: o.title,
    ...(o.dialog ? { dialog: o.dialog.name } : {}),
    elements: lookMatches(o, opts).map(elementData),
  };
}

function elementData(e: InventoryElement): PageElement {
  return {
    number: e.label!,
    role: e.role,
    name: e.name,
    region: e.region ?? "page",
    box: { x: e.x, y: e.y, width: e.width, height: e.height },
    disabled: e.disabled,
    ...stateData(e.state),
    ...(e.href ? { href: e.href } : {}),
    ...(e.covered ? { covered: e.covered } : {}),
    ...(e.offscreen ? { offscreen: e.offscreen } : {}),
    ...(e.options !== undefined ? { options: e.options } : {}),
    ...(e.upload ? { upload: true } : {}),
  };
}

type State = Pick<
  PageElement,
  "value" | "checked" | "expanded" | "selected" | "pressed" | "current"
>;

/**
 * The inventory's state reading ("on, expanded, = \"acme\"") as fields. The value comes last
 * and is the only part with an "=", so it is split off first: it may hold commas of its own.
 */
export function stateData(state: string | undefined): State {
  if (!state) return {};
  const out: { -readonly [K in keyof State]: State[K] } = {};
  const at = /(?:^|, )= /.exec(state);
  const flags = at ? state.slice(0, at.index) : state;
  if (at) {
    const raw = state.slice(at.index + at[0].length);
    out.value = raw.startsWith('"') ? (JSON.parse(raw) as string) : raw;
  }
  for (const flag of flags.split(", ").filter(Boolean)) {
    if (flag === "on") out.checked = true;
    else if (flag === "off") out.checked = false;
    else if (flag === "mixed") out.checked = "mixed";
    else if (flag === "expanded") out.expanded = true;
    else if (flag === "collapsed") out.expanded = false;
    else if (flag === "selected") out.selected = true;
    else if (flag === "pressed") out.pressed = true;
    else if (flag === "current") out.current = true;
  }
  return out;
}

/**
 * The elements now on the page with the role and name of one seen before, nearest where it was
 * first. A number from an older view and an element a script found are both found again this way.
 */
export function refind(
  o: Observation,
  was: { role: string; name: string; x: number; y: number },
): InventoryElement[] {
  return o.elements
    .filter((e) => e.role === was.role && e.name === was.name)
    .sort((a, b) => Math.hypot(a.x - was.x, a.y - was.y) - Math.hypot(b.x - was.x, b.y - was.y));
}

/**
 * The element a script found, on the page now: the one with its role and name nearest where it
 * was. Once it has moved and others share its role and name, the nearest may be another one (a
 * scroll or a banner shifts every row by more than a row), so that is refused, not guessed: a
 * guess acts on the wrong element in the take.
 */
export function refindElement(
  o: Observation,
  was: ElementRef,
): { found: InventoryElement; moved: boolean } | { missing: string } {
  const same = refind(o, was);
  const [el] = same;
  if (!el) return { missing: goneMessage(o, was) };
  const moved = Math.hypot(el.x - was.x, el.y - was.y) > 3;
  if (moved && same.length > 1)
    return {
      missing: `The ${was.role} ${JSON.stringify(was.name.slice(0, 56))} the script found has moved, and ${same.length} elements on the page now share its role and name, so which one it was cannot be told. Find it again with s.find after the step that moved the page.`,
    };
  return { found: el, moved };
}

/** Why a script's element cannot be acted on, in the words a missed plain-word target gets. */
export function goneMessage(o: Observation, was: { role: string; name: string }): string {
  const near = nearest(o, was.name);
  return [
    `The ${was.role} ${JSON.stringify(was.name.slice(0, 56))} the script found is not on the page now.`,
    ...(near.length
      ? ["  Closest:", ...near.map((e) => `    ${e.role} ${JSON.stringify(e.name.slice(0, 56))}`)]
      : []),
    formatGist(o.url, o),
    "  `screenplay look`, or `s.look()` in a script, lists everything on the page.",
  ]
    .filter(Boolean)
    .join("\n");
}
