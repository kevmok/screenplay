/**
 * Element inventory: give every interactive element a stable short handle so an
 * agent can point at `@e12` instead of guessing a CSS selector.
 */

/** One addressable element on the page. */
export interface InventoryElement {
  /** Stable short handle, e.g. "@e12". Deterministic for the same page state. */
  handle: string;
  tag: string;
  role: string;
  /**
   * Accessible name, as Playwright's getByRole computes it: aria-labelledby, aria-label, label,
   * placeholder, title, alt, or the text inside, without hidden text. A role that takes no name
   * from its content (a status region) has its text here instead.
   */
  name: string;
  /** How the name was derived, so an agent knows how durable it is. */
  nameFrom: string;
  disabled: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  /** A durable attribute if the element has one (id, data-testid, name, ...). */
  stable?: { kind: string; value: string };
  /** Present when the same role+name matches more than one element. */
  ambiguousWith?: string[];
  /** Landmark the element sits in: `nav "Project"`, `sidebar`, `main`, `dialog "Create"`, or `page`. */
  region?: string;
  /** Where a link goes: a path on this origin, or the full URL elsewhere. */
  href?: string;
  /** What the element says it opens (aria-haspopup): menu, dialog, listbox, … Read from markup, never by clicking. */
  opens?: string;
  /** Current state: on/off, selected, current, expanded/collapsed, pressed, or a field's value. */
  state?: string;
  /** Icon name read from the markup (lucide-trash-2, icon-plus, …), for buttons with little or no text. */
  icon?: string;
  /** What sits on top of the element's centre and would take a click there, when not the element itself. */
  covered?: string;
  /** Where the centre is relative to the viewport. Absent when it is on screen. */
  offscreen?: "above" | "below" | "left" | "right";
  /** How many options a native select has. */
  options?: number;
  /** A file input, or the control that shows for one: its label, a dropzone with one inside, or a control whose aria-controls names one. */
  upload?: boolean;
  /**
   * The element's first piece of text when its name is longer ("Issues" of "Issues 157",
   * "v1.64" of "v1.64 Popular"). The rest is often a live count or a badge.
   */
  lead?: string;
  /** Number shown in the live view and on its screenshot. Set by `observe`, not by the inventory. */
  label?: number;
  /** Behind the open dialog: outside it, and covered, out of view or inert. Left out of the view. */
  behind?: boolean;
  /** The part of the element that is drawn, when an `ink` reader was given and it differs from the box. */
  ink?: { x: number; y: number; width: number; height: number };
}

export interface InventoryPage {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  scrollHeight: number;
  elements: InventoryElement[];
  /** Elements whose role+name was not unique, with a suggested disambiguator. */
  ambiguous: { handle: string; role: string; name: string; count: number; suggestion: string }[];
  /** True when the page was taller than the viewport and more elements exist off-screen. */
  truncated: boolean;
  /** The open dialog on top, if any: its accessible name, or its heading, and its box. */
  dialog?: { name: string; x: number; y: number; width: number; height: number };
}

export interface InventoryBundle {
  version: 1;
  createdAt: string;
  pages: InventoryPage[];
  /** Screenshot with handle chips burned in, per page. */
  sheets?: { url: string; file: string }[];
}

/**
 * What `collectInventory` reads. `layout` reads the layout log's snapshot instead of the view's:
 * every named element on screen, landmarks and groups as well as controls, with its role, name
 * and box and nothing else, so it stays cheap enough to read after every step. `ink`, a page
 * function such as the session's `inkRect`, adds what of each element is drawn; it can only be
 * passed by building the evaluated source, since a function does not cross into the page.
 */
export interface InventoryOptions {
  max: number;
  scroll: boolean;
  layout?: boolean;
  ink?: (el: Element) => { x: number; y: number; width: number; height: number } | null;
}

/**
 * Runs inside the page. Walks interactive elements in visual order and reports the
 * best available address for each. Kept dependency-free so it can be dropped into
 * any Playwright page.
 */
export const collectInventory = ({ max, scroll, layout, ink }: InventoryOptions) => {
  // Roles and names are computed the way Playwright's getByRole computes them (its roleUtils, after
  // the W3C accessible name computation), so the role and name the view shows are an address that
  // finds the same element when a journaled step replays. Hidden text is no part of a name: an
  // aria-hidden avatar letter or icon glyph, a display:none hint. Trimmed to what pages use.
  const tagOf = (el: Element) => el.tagName.toUpperCase();
  const styles = new Map<Element, CSSStyleDeclaration>();
  const styleOf = (el: Element) => {
    let s = styles.get(el);
    if (!s) styles.set(el, (s = getComputedStyle(el)));
    return s;
  };
  const parentOf = (el: Element): Element | null =>
    el.parentElement ?? (el.parentNode as ShadowRoot | null)?.host ?? null;

  const underHidden = new Map<Element, boolean>();
  /** display:none or aria-hidden on the element or any ancestor, or light DOM a shadow root leaves unslotted. */
  const inHiddenTree = (el: Element): boolean => {
    let hidden = underHidden.get(el);
    if (hidden === undefined) {
      hidden =
        (!!el.parentElement?.shadowRoot && !(el as HTMLElement).assignedSlot) ||
        styleOf(el).display === "none" ||
        (el.getAttribute("aria-hidden") || "").toLowerCase() === "true";
      if (!hidden) {
        const p = parentOf(el);
        hidden = !!p && inHiddenTree(p);
      }
      underHidden.set(el, hidden);
    }
    return hidden;
  };
  const IGNORED = new Set(["STYLE", "SCRIPT", "NOSCRIPT", "TEMPLATE"]);
  const textNodeShown = (n: Node) => {
    const range = document.createRange();
    range.selectNode(n);
    const r = range.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  /** Left out of the accessibility tree, so out of every name and of getByRole's matches. */
  const hiddenForAria = (el: Element): boolean => {
    if (IGNORED.has(tagOf(el))) return true;
    const cs = styleOf(el);
    if (cs.display === "contents" && el.nodeName !== "SLOT") {
      for (let c = el.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 1 && !hiddenForAria(c as Element)) return false;
        if (c.nodeType === 3 && textNodeShown(c)) return false;
      }
      return true;
    }
    const optionInSelect = el.nodeName === "OPTION" && !!el.closest("select");
    if (
      !optionInSelect &&
      el.nodeName !== "SLOT" &&
      (el.checkVisibility?.() === false || cs.visibility !== "visible")
    )
      return true;
    return inHiddenTree(el);
  };

  const LANDMARK_BLOCKERS =
    "article:not([role]), aside:not([role]), main:not([role]), nav:not([role]), section:not([role]), [role=article], [role=complementary], [role=main], [role=navigation], [role=region]";
  const named = (el: Element) =>
    el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby");
  const INPUT_ROLES: Record<string, string> = {
    button: "button",
    checkbox: "checkbox",
    file: "button",
    image: "button",
    number: "spinbutton",
    radio: "radio",
    range: "slider",
    reset: "button",
    submit: "button",
  };
  const ROLE_BY_TAG: Record<string, string | ((el: Element) => string | null)> = {
    A: (el) => (el.hasAttribute("href") ? "link" : null),
    AREA: (el) => (el.hasAttribute("href") ? "link" : null),
    ARTICLE: "article",
    ASIDE: "complementary",
    BLOCKQUOTE: "blockquote",
    BUTTON: "button",
    CAPTION: "caption",
    CODE: "code",
    DATALIST: "listbox",
    DD: "definition",
    DEL: "deletion",
    DETAILS: "group",
    DFN: "term",
    DIALOG: "dialog",
    DT: "term",
    EM: "emphasis",
    FIELDSET: "group",
    FIGURE: "figure",
    FOOTER: (el) => (el.closest(LANDMARK_BLOCKERS) ? null : "contentinfo"),
    FORM: (el) => (named(el) ? "form" : null),
    H1: "heading",
    H2: "heading",
    H3: "heading",
    H4: "heading",
    H5: "heading",
    H6: "heading",
    HEADER: (el) => (el.closest(LANDMARK_BLOCKERS) ? null : "banner"),
    HR: "separator",
    HTML: "document",
    IMG: (el) =>
      el.getAttribute("alt") === "" && !el.getAttribute("title") ? "presentation" : "img",
    INPUT: (el) => {
      const input = el as HTMLInputElement;
      const type = input.type.toLowerCase();
      // A search field is a searchbox, not a textbox: getByRole("textbox") does not find one.
      if (["email", "search", "tel", "text", "url", ""].includes(type))
        return input.list ? "combobox" : type === "search" ? "searchbox" : "textbox";
      if (type === "hidden") return null;
      return INPUT_ROLES[type] ?? "textbox";
    },
    INS: "insertion",
    LI: "listitem",
    MAIN: "main",
    MARK: "mark",
    MATH: "math",
    MENU: "list",
    METER: "meter",
    NAV: "navigation",
    OL: "list",
    OPTGROUP: "group",
    OPTION: "option",
    OUTPUT: "status",
    P: "paragraph",
    PROGRESS: "progressbar",
    SEARCH: "search",
    SECTION: (el) => (named(el) ? "region" : null),
    SELECT: (el) =>
      (el as HTMLSelectElement).multiple || (el as HTMLSelectElement).size > 1
        ? "listbox"
        : "combobox",
    STRONG: "strong",
    SUB: "subscript",
    SUP: "superscript",
    SVG: "img",
    TABLE: "table",
    TBODY: "rowgroup",
    TD: "cell",
    TEXTAREA: "textbox",
    TFOOT: "rowgroup",
    TH: "columnheader",
    THEAD: "rowgroup",
    TIME: "time",
    TR: "row",
    UL: "list",
  };
  /** The element's role as Playwright reads it: its role attribute, or the one its tag implies. */
  const roleOf = (el: Element): string | null => {
    const explicit = (el.getAttribute("role") || "").trim().split(/\s+/)[0];
    if (explicit) return explicit;
    const byTag = ROLE_BY_TAG[tagOf(el)];
    return typeof byTag === "function" ? byTag(el) : (byTag ?? null);
  };
  // A <summary> has no role for Playwright, but a person reads it as a button. It is addressed by its text.
  const listedRole = (el: Element): string | null =>
    roleOf(el) ?? (tagOf(el) === "SUMMARY" ? "button" : null);

  const idRefs = (el: Element, attr: string): Element[] => {
    const root = el.getRootNode() as Document | ShadowRoot;
    const out: Element[] = [];
    for (const id of (el.getAttribute(attr) || "").split(/\s+/).filter(Boolean)) {
      const ref = root.getElementById?.(id) ?? null;
      if (ref && !out.includes(ref)) out.push(ref);
    }
    return out;
  };
  const NAME_FROM_CONTENT = new Set([
    "button",
    "cell",
    "checkbox",
    "columnheader",
    "gridcell",
    "heading",
    "link",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "radio",
    "row",
    "rowheader",
    "switch",
    "tab",
    "tooltip",
    "treeitem",
  ]);
  // Inside an element named by its content, these also lend it their text. A nav, a dialog or an
  // svg inside a link does not.
  const CONTENT_INSIDE = new Set([
    "",
    "caption",
    "code",
    "contentinfo",
    "definition",
    "deletion",
    "emphasis",
    "insertion",
    "list",
    "listitem",
    "mark",
    "none",
    "paragraph",
    "presentation",
    "region",
    "row",
    "rowgroup",
    "section",
    "strong",
    "subscript",
    "superscript",
    "table",
    "term",
    "time",
  ]);
  const NEVER_NAMED = new Set([
    "caption",
    "code",
    "definition",
    "deletion",
    "emphasis",
    "generic",
    "insertion",
    "mark",
    "paragraph",
    "presentation",
    "strong",
    "subscript",
    "suggestion",
    "superscript",
    "term",
    "time",
  ]);

  const pseudoContent = new Map<string, Map<Element, string | undefined>>([
    ["::before", new Map()],
    ["::after", new Map()],
  ]);
  /** The text of a CSS `content` value, which is part of a name when it is plain strings. */
  const cssContent = (el: Element, pseudo: "::before" | "::after" | null): string | undefined => {
    // Nested names (a row, then the button in it) read the same elements again.
    const seen = pseudo ? pseudoContent.get(pseudo)! : undefined;
    if (seen?.has(el)) return seen.get(el);
    const text = readContent(el, pseudo);
    seen?.set(el, text);
    return text;
  };
  const readContent = (el: Element, pseudo: "::before" | "::after" | null): string | undefined => {
    const cs = pseudo ? getComputedStyle(el, pseudo) : styleOf(el);
    const value = cs.content;
    if (
      !value ||
      value === "none" ||
      value === "normal" ||
      cs.display === "none" ||
      cs.visibility === "hidden"
    )
      return undefined;
    let tokens: string[] =
      value.match(
        /"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|attr\(\s*[\w-]+\s*\)|\/|[^\s"'/]+/g,
      ) ?? [];
    // Text after a slash is the alternative text of an image or icon. Without one, only a
    // pseudo-element's content is read.
    const slash = tokens.indexOf("/");
    if (slash >= 0) tokens = tokens.slice(slash + 1);
    else if (!pseudo) return undefined;
    const parts: string[] = [];
    for (const t of tokens) {
      const attr = /^attr\(\s*([\w-]+)\s*\)$/.exec(t);
      if (attr) parts.push(el.getAttribute(attr[1]) || "");
      else if (/^["']/.test(t))
        parts.push(
          t
            .slice(1, -1)
            .replace(/\\([0-9a-fA-F]{1,6})\s?|\\([\s\S])/g, (_, hex: string, ch: string) =>
              hex ? String.fromCodePoint(parseInt(hex, 16)) : ch === "\n" ? "" : ch,
            ),
        );
      else return undefined;
    }
    const text = parts.join("");
    return pseudo && (cs.display || "inline") !== "inline" ? ` ${text} ` : text;
  };

  /**
   * One step of the name computation. `inTarget` is "self" for the element being named and
   * "descendant" inside it; `viaLabel`, `viaLabelledBy` and `viaNative` mark text borrowed from
   * a label, an aria-labelledby reference, or a legend or caption, and `hiddenRef` a borrowed
   * element that is hidden itself, whose hidden text then counts. `from` records what the name
   * of the element itself came from.
   */
  type Walk = {
    visited: Set<Element>;
    inTarget?: "self" | "descendant";
    viaLabel?: boolean;
    viaLabelledBy?: boolean;
    viaNative?: boolean;
    hiddenRef?: boolean;
    from?: string;
  };
  const said = (w: Walk, from: string, text: string) => {
    if (w.inTarget === "self") w.from = from;
    return text;
  };
  const fromLabels = (labels: ArrayLike<Element>, w: Walk) =>
    Array.from(labels)
      .map((l) => textAlt(l, { visited: w.visited, viaLabel: true, hiddenRef: hiddenForAria(l) }))
      .filter(Boolean)
      .join(" ");
  const contentText = (el: Element, w: Walk): string => {
    const parts = [cssContent(el, "::before") ?? ""];
    const own = cssContent(el, null);
    if (own !== undefined) parts.push(own);
    else {
      const visit = (n: Node, skipSlotted: boolean) => {
        if (skipSlotted && (n as Element | Text).assignedSlot) return;
        if (n.nodeType === 1) {
          const child = n as Element;
          const text = textAlt(child, w);
          parts.push(
            (styleOf(child).display || "inline") !== "inline" || child.nodeName === "BR"
              ? ` ${text} `
              : text,
          );
        } else if (n.nodeType === 3) parts.push(n.textContent || "");
      };
      const slotted = el.nodeName === "SLOT" ? (el as HTMLSlotElement).assignedNodes() : [];
      if (slotted.length) for (const n of slotted) visit(n, false);
      else {
        for (let c = el.firstChild; c; c = c.nextSibling) visit(c, true);
        if (el.shadowRoot)
          for (let c = el.shadowRoot.firstChild; c; c = c.nextSibling) visit(c, true);
      }
    }
    parts.push(cssContent(el, "::after") ?? "");
    return parts.join("");
  };
  /** What a label, an alt or a caption says for this element, or undefined to read on. */
  const nativeText = (
    el: Element,
    tag: string,
    labelled: boolean,
    w: Walk,
    inner: Walk,
  ): string | undefined => {
    const input = el as HTMLInputElement;
    const title = el.getAttribute("title") || "";
    if (tag === "INPUT" && ["button", "submit", "reset"].includes(input.type)) {
      w.visited.add(el);
      if (input.value.trim()) return said(w, "value", input.value);
      return input.type === "submit"
        ? said(w, "value", "Submit")
        : input.type === "reset"
          ? said(w, "value", "Reset")
          : said(w, "title", title);
    }
    if (tag === "INPUT" && (input.type === "file" || input.type === "image")) {
      w.visited.add(el);
      if (input.labels?.length && !w.viaLabelledBy)
        return said(w, "label", fromLabels(input.labels, w));
      if (input.type === "file") return said(w, "value", "Choose File");
      const alt = el.getAttribute("alt") || "";
      return alt.trim()
        ? said(w, "img-alt", alt)
        : title.trim()
          ? said(w, "title", title)
          : said(w, "value", "Submit");
    }
    if (
      !labelled &&
      ["BUTTON", "OUTPUT", "TEXTAREA", "SELECT", "INPUT", "METER", "PROGRESS"].includes(tag)
    ) {
      w.visited.add(el);
      const labels = (el as HTMLInputElement).labels;
      if (labels?.length) return said(w, "label", fromLabels(labels, w));
      if (tag === "BUTTON") return undefined;
      if (tag === "OUTPUT") return said(w, "title", title);
      const placeholder = el.getAttribute("placeholder") || "";
      const takesPlaceholder =
        (tag === "INPUT" &&
          ["text", "password", "number", "search", "tel", "email", "url"].includes(input.type)) ||
        tag === "TEXTAREA";
      return !takesPlaceholder || title
        ? said(w, "title", title)
        : said(w, "placeholder", placeholder);
    }
    const caption = { FIELDSET: "LEGEND", FIGURE: "FIGCAPTION", TABLE: "CAPTION" }[tag];
    if (caption && (tag === "TABLE" || !labelled)) {
      w.visited.add(el);
      const cap = Array.from(el.children).find((c) => tagOf(c) === caption);
      if (cap)
        return said(
          w,
          "label",
          textAlt(cap, { ...inner, viaNative: true, hiddenRef: w.hiddenRef || hiddenForAria(cap) }),
        );
      if (tag !== "TABLE") return said(w, "title", title);
      const summary = el.getAttribute("summary") || "";
      if (summary) return said(w, "title", summary);
      return undefined;
    }
    if (tag === "IMG" || tag === "AREA") {
      w.visited.add(el);
      const alt = el.getAttribute("alt") || "";
      return alt.trim() ? said(w, "img-alt", alt) : said(w, "title", title);
    }
    if (tag === "SVG" || (el as SVGElement).ownerSVGElement) {
      w.visited.add(el);
      const svgTitle = Array.from(el.children).find((c) => tagOf(c) === "TITLE");
      if (svgTitle)
        return said(
          w,
          "title",
          textAlt(svgTitle, { ...inner, viaLabelledBy: true, hiddenRef: hiddenForAria(svgTitle) }),
        );
    }
    return undefined;
  };
  const textAlt = (el: Element, w: Walk): string => {
    if (w.visited.has(el)) return "";
    const inner: Walk = {
      ...w,
      inTarget: w.inTarget === "self" ? "descendant" : w.inTarget,
      from: undefined,
    };
    if (IGNORED.has(tagOf(el)) || (!w.hiddenRef && hiddenForAria(el))) {
      w.visited.add(el);
      return "";
    }
    const labelledBy = idRefs(el, "aria-labelledby");
    if (!w.viaLabelledBy) {
      const text = labelledBy
        .map((ref) =>
          textAlt(ref, { visited: w.visited, viaLabelledBy: true, hiddenRef: hiddenForAria(ref) }),
        )
        .join(" ");
      if (text) return said(w, "aria-labelledby", text);
    }
    const role = roleOf(el) ?? "";
    const tag = tagOf(el);
    // A control inside a label or a name lends it its value, not its own name.
    if (
      (w.viaLabel || w.viaLabelledBy || w.inTarget === "descendant") &&
      !labelledBy.includes(el)
    ) {
      if (role === "textbox" || role === "searchbox") {
        w.visited.add(el);
        return tag === "INPUT" || tag === "TEXTAREA"
          ? (el as HTMLInputElement).value
          : el.textContent || "";
      }
      if (role === "combobox" || role === "listbox") {
        w.visited.add(el);
        let options: Element[];
        if (tag === "SELECT") {
          const select = el as HTMLSelectElement;
          options = Array.from(select.selectedOptions);
          if (!options.length && select.options.length) options.push(select.options[0]);
        } else {
          const listbox =
            role === "combobox"
              ? Array.from(el.querySelectorAll("*")).find((e) => roleOf(e) === "listbox")
              : el;
          options = listbox
            ? Array.from(listbox.querySelectorAll('[aria-selected="true"]')).filter(
                (e) => roleOf(e) === "option",
              )
            : [];
        }
        if (!options.length && tag === "INPUT") return (el as HTMLInputElement).value;
        return options.map((o) => textAlt(o, inner)).join(" ");
      }
      if (["progressbar", "scrollbar", "slider", "spinbutton", "meter"].includes(role)) {
        w.visited.add(el);
        return (
          el.getAttribute("aria-valuetext") ??
          el.getAttribute("aria-valuenow") ??
          el.getAttribute("value") ??
          ""
        );
      }
      if (role === "menu") {
        w.visited.add(el);
        return "";
      }
    }
    const ariaLabel = el.getAttribute("aria-label") || "";
    if (ariaLabel.trim()) {
      w.visited.add(el);
      return said(w, "aria-label", ariaLabel);
    }
    const presentational = role === "presentation" || role === "none";
    if (!presentational) {
      const native = nativeText(el, tag, labelledBy.length > 0, w, inner);
      if (native !== undefined) return native;
    }
    const fromContent =
      NAME_FROM_CONTENT.has(role) ||
      (w.inTarget === "descendant" && CONTENT_INSIDE.has(role)) ||
      (tag === "SUMMARY" && !presentational) ||
      w.viaLabel ||
      w.viaLabelledBy ||
      w.viaNative;
    if (fromContent) {
      w.visited.add(el);
      const text = contentText(el, inner);
      if (w.inTarget === "self" ? text.trim() : text) return said(w, "text", text);
    }
    w.visited.add(el);
    const title = el.getAttribute("title") || "";
    if ((!presentational || tag === "IFRAME") && title.trim()) return said(w, "title", title);
    return "";
  };
  const flat = (s: string) => s.replace(/[​­]/g, "").replace(/\s+/g, " ").trim();
  /** The accessible name getByRole matches, and what it came from: aria-labelledby, aria-label, label, text, … */
  const accessibleName = (el: Element): { name: string; from: string } => {
    if (NEVER_NAMED.has(roleOf(el) ?? "")) return { name: "", from: "text" };
    const w: Walk = { visited: new Set(), inTarget: "self", from: "text" };
    const name = flat(textAlt(el, w));
    return { name, from: w.from ?? "text" };
  };

  const nameOf = (el: Element): { name: string; from: string } => {
    const acc = accessibleName(el);
    if (acc.name)
      return { name: acc.from === "text" ? acc.name.slice(0, 80) : acc.name, from: acc.from };
    // A role that takes no name from its content (a status or alert region) is read, and
    // addressed, by its text, which getByText matches whole, hidden parts and all.
    const txt = ((el as HTMLElement).innerText || el.textContent || "").replace(/\s+/g, " ").trim();
    return { name: txt.slice(0, 80), from: "text" };
  };

  /**
   * Status and alert regions take their name from live content. An empty one has no name
   * yet, which is a normal transient state rather than a failure.
   */
  const isLiveRegion = (el: Element): boolean => {
    const role = (el.getAttribute("role") || "").toLowerCase();
    if (["status", "alert", "log", "marquee", "timer"].includes(role)) return true;
    return el.hasAttribute("aria-live");
  };

  const stableOf = (el: Element): { kind: string; value: string } | undefined => {
    if (el.id && !/^radix-|^headlessui-|^:r/.test(el.id)) return { kind: "id", value: el.id };
    for (const a of [
      "data-testid",
      "data-test-id",
      "data-test",
      "data-cy",
      "name",
      "aria-label",
      "placeholder",
    ]) {
      const v = el.getAttribute(a);
      if (v && v.trim()) return { kind: a, value: v.trim() };
    }
    return undefined;
  };

  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return null;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none" || Number(cs.opacity) === 0)
      return null;
    return r;
  };

  /**
   * The label that draws a checkbox, radio or file input whose input is hidden, transparent or a
   * few pixels wide, a common way to style one. The control is shown where the label is: that is
   * where a viewer sees it, and a click there sets it. `labelBoxOffset` below is the same rule,
   * for code outside this function.
   */
  const drawingLabel = (el: Element): Element | null => {
    if (
      tagOf(el) !== "INPUT" ||
      !["checkbox", "radio", "file"].includes((el as HTMLInputElement).type)
    )
      return null;
    const r = el.getBoundingClientRect();
    if (Number(styleOf(el).opacity) !== 0 && r.width >= 4 && r.height >= 4) return null;
    return (
      Array.from((el as HTMLInputElement).labels ?? []).find((l) => {
        const lr = visible(l);
        return !!lr && lr.width >= 4 && lr.height >= 4;
      }) ?? null
    );
  };

  // Everything below reads markup only. Nothing is clicked, hovered or focused to learn it.
  const clean = (s: string | null | undefined, n = 40) =>
    (s || "").replace(/\s+/g, " ").trim().slice(0, n);
  const headingName = (el: Element) => {
    const h = el.querySelector("h1, h2, h3, [role=heading]");
    return h ? accessibleName(h).name : "";
  };

  const REGION =
    'dialog, [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], nav, [role="navigation"], aside, [role="complementary"], [data-sidebar="sidebar"], main, [role="main"], header, [role="banner"], footer, [role="contentinfo"]';
  const regionOf = (el: Element): string => {
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (!p.matches(REGION)) continue;
      const tag = p.tagName.toLowerCase();
      const role = p.getAttribute("role");
      // A header or footer inside an article or card is part of that content, not the page chrome.
      if (
        (tag === "header" || tag === "footer") &&
        !role &&
        p.parentElement?.closest("main, article, section, aside, nav, dialog, [role=dialog]")
      )
        continue;
      const kind =
        tag === "nav" || role === "navigation"
          ? "nav"
          : tag === "aside" || role === "complementary" || p.hasAttribute("data-sidebar")
            ? "sidebar"
            : tag === "main" || role === "main"
              ? "main"
              : tag === "header" || role === "banner"
                ? "header"
                : tag === "footer" || role === "contentinfo"
                  ? "footer"
                  : role === "menu"
                    ? "menu"
                    : role === "listbox"
                      ? "listbox"
                      : "dialog";
      const label =
        clean(accessibleName(p).name) ||
        (kind === "dialog" || kind === "sidebar" ? clean(headingName(p)) : "");
      return label ? `${kind} "${label}"` : kind;
    }
    return "page";
  };

  const hrefOf = (el: Element): string | undefined => {
    const a = el.closest("a[href]") as HTMLAnchorElement | null;
    if (!a || !a.href || a.href.startsWith("javascript:")) return undefined;
    try {
      const u = new URL(a.href);
      return u.origin === location.origin ? u.pathname + u.search + u.hash : u.href;
    } catch {
      return undefined;
    }
  };

  const opensOf = (el: Element): string | undefined => {
    const hp = el.getAttribute("aria-haspopup");
    if (hp && hp !== "false") return hp === "true" ? "menu" : hp;
    return undefined;
  };

  const stateOf = (el: Element, role: string): string | undefined => {
    const parts: string[] = [];
    const checked =
      el.getAttribute("aria-checked") ??
      ((el as HTMLInputElement).type === "checkbox" || (el as HTMLInputElement).type === "radio"
        ? String((el as HTMLInputElement).checked)
        : null);
    if (checked === "true") parts.push("on");
    else if (
      checked === "false" &&
      ["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"].includes(role)
    )
      parts.push("off");
    else if (checked === "mixed") parts.push("mixed");
    if (el.getAttribute("aria-selected") === "true") parts.push("selected");
    const cur = el.getAttribute("aria-current");
    if (cur && cur !== "false") parts.push("current");
    if (el.getAttribute("aria-pressed") === "true") parts.push("pressed");
    const exp = el.getAttribute("aria-expanded");
    if (exp === "true") parts.push("expanded");
    else if (exp === "false") parts.push("collapsed");
    const tag = el.tagName.toLowerCase();
    if (
      (tag === "input" || tag === "textarea") &&
      !["checkbox", "radio", "button", "submit", "file"].includes((el as HTMLInputElement).type)
    ) {
      const v = (el as HTMLInputElement).value;
      if (v)
        parts.push(
          (el as HTMLInputElement).type === "password"
            ? "= ••••"
            : `= ${JSON.stringify(clean(v, 30))}`,
        );
    } else if (tag === "select") {
      const o = (el as HTMLSelectElement).selectedOptions?.[0];
      if (o) parts.push(`= ${JSON.stringify(clean(o.textContent, 30))}`);
    }
    return parts.length ? parts.join(", ") : undefined;
  };

  /** Does the element set files: a file input, its label, a dropzone with one inside, or a control whose aria-controls names one? The same rule as `fileInputOf` in runner/forms.ts. */
  const uploadOf = (el: Element): true | undefined => {
    const isFile = (e: Element | null | undefined) =>
      !!e && tagOf(e) === "INPUT" && (e as HTMLInputElement).type === "file";
    if (
      isFile(el) ||
      isFile(el.querySelector("input[type=file]")) ||
      isFile(el.closest("label")?.control)
    )
      return true;
    return (
      (el.getAttribute("aria-controls") ?? "")
        .split(/\s+/)
        .some((id) => id && isFile(document.getElementById(id))) || undefined
    );
  };

  const ICON =
    /(?:^|\s)(?:lucide-|icon-|octicon-|tabler-icon-|heroicon-[a-z]+-|mdi-|ph-|bi-|ri-|fa-)([a-z0-9-]+)/;
  const FA_STYLE =
    /^(solid|regular|light|thin|duotone|brands|sharp|lg|xs|sm|xl|[0-9]x|fw|spin|pulse)$/;
  const iconOf = (el: Element): string | undefined => {
    for (const c of [
      el,
      ...Array.from(el.querySelectorAll("svg, i, span[class*=icon], [data-icon], img")).slice(0, 6),
    ]) {
      const di = c.getAttribute("data-icon") || c.getAttribute("data-lucide");
      if (di) return di;
      const cls =
        typeof (c as HTMLElement).className === "string"
          ? (c as HTMLElement).className
          : c.getAttribute("class") || "";
      for (const tok of cls.split(/\s+/)) {
        const m = ICON.exec(` ${tok}`);
        if (m && !FA_STYLE.test(m[1]) && m[1] !== "wrapper" && m[1] !== "button") return m[1];
      }
      if (c.tagName.toLowerCase() === "svg") {
        const t = clean(c.querySelector("title")?.textContent);
        if (t) return t;
      }
      if (/material-(icons|symbols)/.test(cls)) return clean(c.textContent);
    }
    return undefined;
  };

  const leadOf = (el: Element, name: string): string | undefined => {
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      // Hidden text is no part of the name, so it cannot lead it.
      if (n.parentElement && hiddenForAria(n.parentElement)) continue;
      const t = clean(n.textContent, 80);
      if (!t) continue;
      return t.length < name.length && name.startsWith(t) ? t : undefined;
    }
    return undefined;
  };

  const describeTop = (t: Element): string => {
    const role = listedRole(t) || t.tagName.toLowerCase();
    const name = clean(nameOf(t).name, 40);
    return name
      ? `${role} ${JSON.stringify(name)}`
      : `<${t.tagName.toLowerCase()}${t.className && typeof t.className === "string" ? ` class="${clean(t.className, 40)}"` : ""}>`;
  };
  const vw = window.innerWidth,
    vh = window.innerHeight;
  /** Where `el` is, judged at `box`: the element itself, or the label that draws it. */
  const placement = (
    el: Element,
    box: Element,
  ): { offscreen?: "above" | "below" | "left" | "right"; covered?: string } => {
    const r = box.getBoundingClientRect();
    const cx = r.left + r.width / 2,
      cy = r.top + r.height / 2;
    if (cy < 0) return { offscreen: "above" };
    if (cy > vh) return { offscreen: "below" };
    if (cx < 0) return { offscreen: "left" };
    if (cx > vw) return { offscreen: "right" };
    const top = document.elementFromPoint(cx, cy);
    // Nothing there, the element itself, or an ancestor (a visually hidden heading, a
    // pointer-events:none label): none of these is something else in the way.
    if (!top || el === top || el.contains(top) || top.contains(el)) return {};
    // A label that forwards its click to this control is not in the way.
    const lab = top.closest("label");
    if (lab && (lab.contains(el) || (el.id && lab.htmlFor === el.id))) return {};
    return { covered: describeTop(top) };
  };

  // The layout log also keeps what a zoom or a spotlight frames: landmarks, groups, tables, images.
  const viewSelector = "a[href], button, input, select, textarea, [role], summary, h1, h2, h3";
  const selector = layout
    ? `${viewSelector}, h4, h5, h6, section, fieldset, details, dialog, nav, main, aside, header, footer, form, article, figure, table, tr, img, svg, ul, ol`
    : viewSelector;
  const onScreen = (r: DOMRect) =>
    r.right > 0 && r.bottom > 0 && r.left < window.innerWidth && r.top < window.innerHeight;
  const seen = new Set<Element>();
  const found: {
    el: Element;
    box: Element;
    r: DOMRect;
    role: string;
    name: string;
    nameFrom: string;
  }[] = [];

  const scan = () => {
    // A table row off screen holds nothing on screen, so what is inside it is not measured.
    let offRow: Element | null = null;
    for (const el of Array.from(document.querySelectorAll(selector))) {
      if (seen.has(el)) continue;
      if (offRow?.contains(el)) continue;
      const box = drawingLabel(el) ?? el;
      // Off screen is the cheaper test, and most of a long page is off screen.
      if (layout && !onScreen(box.getBoundingClientRect())) {
        if (tagOf(el) === "TR" || el.getAttribute("role") === "row") offRow = el;
        continue;
      }
      const r = visible(box);
      if (!r) continue;
      const role = listedRole(el);
      if (!role) continue;
      seen.add(el);
      // The log finds an element by name: one the view would not list goes by its accessible
      // name alone, not by all of its text. An input hidden outright has no accessible name of
      // its own; the label that draws it says what it is.
      const own = layout && !el.matches(viewSelector) ? accessibleName(el) : nameOf(el);
      const { name, from } =
        !own.name && box !== el ? { name: clean(box.textContent, 80), from: "label" } : own;
      if (layout && !name) continue;
      const live = isLiveRegion(el);
      found.push({
        el,
        box,
        r,
        role,
        name,
        nameFrom: live && from === "text" ? "live-text" : from,
      });
    }
  };

  // Walk the page so off-screen elements are included, then restore scroll.
  const restoreY = window.scrollY;
  scan();
  if (scroll) {
    const step = Math.round(window.innerHeight * 0.8);
    const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    for (let y = step; y <= maxY; y += step) {
      window.scrollTo(0, y);
      scan();
    }
    window.scrollTo(0, restoreY);
  }

  const pageRect = { top: window.scrollY, left: window.scrollX };
  found.sort((a, b) => {
    const ay = a.r.top + pageRect.top,
      by = b.r.top + pageRect.top;
    if (Math.abs(ay - by) > 8) return ay - by;
    return a.r.left - b.r.left;
  });

  if (layout) {
    const box = (r: {
      left?: number;
      top?: number;
      x?: number;
      y?: number;
      width: number;
      height: number;
    }) => ({
      x: Math.round(r.left ?? r.x ?? 0),
      y: Math.round(r.top ?? r.y ?? 0),
      width: Math.round(r.width),
      height: Math.round(r.height),
    });
    return {
      url: location.href,
      title: document.title,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollHeight: document.documentElement.scrollHeight,
      elements: found.slice(0, max).map((f, i): InventoryElement => {
        const b = box(f.r);
        // One bigger than the screen is never framed whole, and measuring what of it is drawn
        // walks all of it.
        const drawn =
          f.r.width <= window.innerWidth && f.r.height <= window.innerHeight ? ink?.(f.box) : null;
        const d = drawn ? box(drawn) : null;
        const differs =
          d &&
          Math.abs(d.x - b.x) +
            Math.abs(d.y - b.y) +
            Math.abs(d.width - b.width) +
            Math.abs(d.height - b.height) >
            2;
        return {
          handle: `@e${i + 1}`,
          tag: f.el.tagName.toLowerCase(),
          role: f.role,
          name: f.name.slice(0, 80),
          nameFrom: f.nameFrom,
          disabled: false,
          ...b,
          ...(differs ? { ink: d } : {}),
        };
      }),
      ambiguous: [],
      truncated: found.length > max,
    };
  }

  const counts = new Map<string, number>();
  for (const f of found) {
    const k = `${f.role}::${f.name.toLowerCase()}`;
    counts.set(k, (counts.get(k) || 0) + 1);
  }

  // The dialog on top: the last visible one in document order. While it is open, what is behind it
  // cannot be reached, so it is marked: outside the dialog, and covered (by the dialog or its
  // backdrop), out of view, or inert. What is outside it but on top (a listbox the dialog opened,
  // a toast) can be reached and is not marked. Judged from where elements are now, so not on a
  // scrolled walk of the page.
  let dialog: Element | undefined;
  let dialogBox: DOMRect | undefined;
  for (const d of Array.from(
    document.querySelectorAll(
      'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]',
    ),
  )) {
    const r = visible(d);
    if (r) [dialog, dialogBox] = [d, r];
  }
  // A dialog with nothing interactive inside it is more likely a mis-detected wrapper.
  const hidesBehind =
    !scroll && !!dialog && found.some((f) => f.el !== dialog && dialog!.contains(f.el));

  const elements = found.slice(0, max).map((f, i) => {
    const handle = `@e${i + 1}`;
    const k = `${f.role}::${f.name.toLowerCase()}`;
    const count = counts.get(k) || 1;
    const stable = stableOf(f.el);
    const r = scroll ? f.r : f.box.getBoundingClientRect();
    const where = scroll ? {} : placement(f.el, f.box);
    const behind =
      hidesBehind &&
      !dialog!.contains(f.el) &&
      (!!where.covered || !!where.offscreen || !!f.el.closest("[inert]"));
    return {
      handle,
      tag: f.el.tagName.toLowerCase(),
      role: f.role,
      name: f.name,
      nameFrom: f.nameFrom,
      disabled:
        (f.el as HTMLButtonElement).disabled === true ||
        f.el.getAttribute("aria-disabled") === "true",
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
      stable,
      ambiguousWith: count > 1 ? [`${count} elements share role+name`] : undefined,
      region: regionOf(f.el),
      href: f.role === "link" ? hrefOf(f.el) : undefined,
      opens: opensOf(f.el),
      state: stateOf(f.el, f.role),
      lead:
        f.nameFrom === "text" || f.nameFrom === "label"
          ? leadOf(f.el, f.name)
          : f.nameFrom === "aria-labelledby"
            ? leadOf(
                document.getElementById(
                  (f.el.getAttribute("aria-labelledby") || "").split(/\s+/)[0],
                ) ?? f.el,
                f.name,
              )
            : undefined,
      icon:
        f.name.length <= 2 || f.nameFrom === "title" || f.nameFrom === "aria-label"
          ? iconOf(f.el)
          : undefined,
      options: tagOf(f.el) === "SELECT" ? (f.el as HTMLSelectElement).options.length : undefined,
      upload: uploadOf(f.el),
      ...where,
      behind: behind || undefined,
    };
  });

  const nthOf = new Map<string, number>();
  const ambiguous = elements
    .filter((e) => e.ambiguousWith)
    .map((e) => {
      const key = `${e.role}::${e.name.toLowerCase()}`;
      const n = (nthOf.get(key) ?? 0) + 1;
      nthOf.set(key, n);
      const howMany = counts.get(key) || 1;
      const suggestion =
        `{"role":"${e.role}","name":"${e.name}","nth":${n}}` +
        (e.stable ? `  (or ${e.stable.kind}=${e.stable.value})` : "") +
        `  — ${howMany} share this role+name`;
      return { handle: e.handle, role: e.role, name: e.name, count: howMany, suggestion };
    });

  return {
    url: location.href,
    title: document.title,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    scrollHeight: document.documentElement.scrollHeight,
    elements,
    ambiguous,
    truncated: found.length > max,
    dialog:
      dialog && dialogBox
        ? {
            name: clean(accessibleName(dialog).name, 80) || clean(headingName(dialog), 80),
            x: Math.round(dialogBox.left),
            y: Math.round(dialogBox.top),
            width: Math.round(dialogBox.width),
            height: Math.round(dialogBox.height),
          }
        : undefined,
  };
};

/**
 * Runs inside the page. For a checkbox, radio or file input its label draws (the input hidden,
 * transparent or a few pixels wide), the label's box, as an offset from the input's: where a viewer sees the control,
 * and where a click sets it. Null for any other element. The same rule as `drawingLabel` in
 * collectInventory, which runs on its own in the page and so cannot share it.
 */
export const labelBoxOffset = (
  el: Element,
): { dx: number; dy: number; width: number; height: number } | null => {
  if (
    el.tagName !== "INPUT" ||
    !["checkbox", "radio", "file"].includes((el as HTMLInputElement).type)
  )
    return null;
  const r = el.getBoundingClientRect();
  if (Number(getComputedStyle(el).opacity) !== 0 && r.width >= 4 && r.height >= 4) return null;
  for (const label of Array.from((el as HTMLInputElement).labels ?? [])) {
    const lr = label.getBoundingClientRect();
    const cs = getComputedStyle(label);
    if (
      lr.width >= 4 &&
      lr.height >= 4 &&
      cs.visibility !== "hidden" &&
      cs.display !== "none" &&
      Number(cs.opacity) !== 0
    )
      return { dx: lr.left - r.left, dy: lr.top - r.top, width: lr.width, height: lr.height };
  }
  return null;
};

/**
 * Build the disambiguation advice. Exported so the resolver can reuse the same wording
 * when an agent's target turns out to be ambiguous at run time.
 */
export function ambiguityHint(
  role: string,
  name: string,
  matches: { handle?: string; x: number; y: number }[],
): string {
  if (matches.length <= 1) return "";
  const listed = matches
    .slice(0, 5)
    .map((m) => `${m.handle ?? "?"} at (${m.x},${m.y})`)
    .join(", ");
  return `"${role}" named "${name}" matched ${matches.length} elements: ${listed}. Add "nth" to pick one.`;
}
