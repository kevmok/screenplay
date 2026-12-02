/**
 * What `s.select` and `s.upload` need to know about the page: which kind of select a target is,
 * which option a choice means, and which file input a visible control owns. Each function here
 * runs inside the page, on its own, so none of them shares code with another.
 */

/**
 * Which option of a select: its value or its label as a string (a native select tries the value
 * first, as Playwright's selectOption does), or by label, by value, or by place from 0.
 */
export type SelectOption =
  | string
  | { readonly label: string }
  | { readonly value: string }
  | { readonly index: number };

/** The option as a reader of a step sees it: "Europe", label "Europe", index 2. */
export const describeOption = (o: SelectOption): string =>
  typeof o === "string"
    ? JSON.stringify(o)
    : "label" in o
      ? `label ${JSON.stringify(o.label)}`
      : "value" in o
        ? `value ${JSON.stringify(o.value)}`
        : `index ${o.index}`;

/**
 * Runs inside the page. What a select target is: a native `<select>`, a listbox whose options
 * show already, or a control that opens one (a combobox, or a button with aria-haspopup=listbox).
 * Null for anything else.
 */
export const selectKind = (el: Element): "native" | "listbox" | "popup" | null => {
  if (el.tagName === "SELECT") return "native";
  const role = el.getAttribute("role");
  if (role === "listbox") return "listbox";
  if (role === "combobox" || el.getAttribute("aria-haspopup") === "listbox") return "popup";
  // A label or wrapper around a native select, as a { text } target finds it.
  const inner =
    el.tagName === "LABEL" ? (el as HTMLLabelElement).control : el.querySelector("select");
  return inner?.tagName === "SELECT" ? "native" : null;
};

/**
 * Runs inside the page. The option a choice means in a native select, as the index
 * `selectOption` takes, or the options there are when none matches: a choice that matches nothing
 * would otherwise wait out the whole timeout.
 */
export const nativeOptionIndex = (
  el: Element,
  o: SelectOption,
): { index: number } | { options: string[] } => {
  const select = (
    el.tagName === "SELECT"
      ? el
      : el.tagName === "LABEL"
        ? (el as HTMLLabelElement).control
        : el.querySelector("select")
  ) as HTMLSelectElement;
  const options = Array.from(select.options);
  const label = (opt: HTMLOptionElement) => opt.label || (opt.textContent ?? "").trim();
  const index =
    typeof o === "string"
      ? ([
          options.findIndex((opt) => opt.value === o),
          options.findIndex((opt) => label(opt) === o),
        ].find((i) => i >= 0) ?? -1)
      : "label" in o
        ? options.findIndex((opt) => label(opt) === o.label)
        : "value" in o
          ? options.findIndex((opt) => opt.value === o.value)
          : o.index < options.length
            ? o.index
            : -1;
  return index >= 0 ? { index } : { options: options.map(label) };
};

/**
 * Runs inside the page. The listbox a control opened: the one it names in aria-controls or
 * aria-owns, one inside it, or else the last one showing on the page, which is where a popup
 * rendered at the end of the body lands. Null while none shows.
 */
export const openedListbox = (el: Element): Element | null => {
  const shows = (e: Element | null): e is Element => {
    if (!e) return false;
    const r = e.getBoundingClientRect();
    const cs = getComputedStyle(e);
    return r.width >= 1 && r.height >= 1 && cs.visibility !== "hidden" && cs.display !== "none";
  };
  if (el.getAttribute("role") === "listbox") return el;
  for (const attr of ["aria-controls", "aria-owns"]) {
    for (const id of (el.getAttribute(attr) ?? "").split(/\s+/).filter(Boolean)) {
      const named = document.getElementById(id);
      const box =
        named?.getAttribute("role") === "listbox" ? named : named?.querySelector("[role=listbox]");
      if (shows(box ?? null)) return box!;
    }
  }
  const inside = el.querySelector("[role=listbox]");
  if (shows(inside)) return inside;
  const all = Array.from(document.querySelectorAll("[role=listbox]")).filter(shows);
  return all.at(-1) ?? null;
};

/**
 * Runs inside the page, on a listbox. The option a choice means: an exact name first, then one
 * that starts with it, then one that contains it, in any case. Or the options there are, when
 * none matches. A value matches an option's data-value or value attribute.
 */
export const listboxOptionIndex = (
  listbox: Element,
  o: SelectOption,
): { index: number } | { options: string[] } => {
  const options = Array.from(listbox.querySelectorAll("[role=option]"));
  const name = (e: Element) =>
    (e.getAttribute("aria-label") ?? e.textContent ?? "").replace(/\s+/g, " ").trim();
  const byName = (want: string) => {
    const w = want.trim().toLowerCase();
    const names = options.map((e) => name(e).toLowerCase());
    return (
      [
        names.indexOf(w),
        names.findIndex((n) => n.startsWith(w)),
        names.findIndex((n) => n.includes(w)),
      ].find((i) => i >= 0) ?? -1
    );
  };
  const byValue = (want: string) =>
    options.findIndex((e) => (e.getAttribute("data-value") ?? e.getAttribute("value")) === want);
  const index =
    typeof o === "string"
      ? ([byName(o), byValue(o)].find((i) => i >= 0) ?? -1)
      : "label" in o
        ? byName(o.label)
        : "value" in o
          ? byValue(o.value)
          : o.index < options.length
            ? o.index
            : -1;
  return index >= 0 ? { index } : { options: options.map(name) };
};

/**
 * Runs inside the page. The file input a target sets: the input itself, the one a label is for,
 * the one named in aria-controls, one inside it (a dropzone), or the one of the label it sits in.
 * Null when the target owns none, as a button that opens a file chooser from script does.
 */
export const fileInputOf = (el: Element): HTMLInputElement | null => {
  const isFile = (e: Element | null | undefined): e is HTMLInputElement =>
    !!e && e.tagName === "INPUT" && (e as HTMLInputElement).type === "file";
  if (isFile(el)) return el;
  if (el.tagName === "LABEL" && isFile((el as HTMLLabelElement).control))
    return (el as HTMLLabelElement).control as HTMLInputElement;
  for (const id of (el.getAttribute("aria-controls") ?? "").split(/\s+/).filter(Boolean)) {
    const named = document.getElementById(id);
    if (isFile(named)) return named;
  }
  const inside = el.querySelector("input[type=file]");
  if (isFile(inside)) return inside;
  const label = el.closest("label");
  return label && isFile(label.control) ? (label.control as HTMLInputElement) : null;
};

/**
 * Runs inside the page, on the target of an upload. Where the viewer sees the control: the
 * target itself when it shows; for a hidden input, its label, found by its id when it has one, or
 * else the nearest ancestor that shows, as a count of levels up. Null when nothing shows.
 */
export const uploadControl = (
  el: Element,
):
  | { readonly via: "self" }
  | { readonly via: "label"; readonly id?: string }
  | { readonly via: "ancestor"; readonly up: number }
  | null => {
  const shows = (e: Element) => {
    const r = e.getBoundingClientRect();
    const cs = getComputedStyle(e);
    return (
      r.width >= 4 &&
      r.height >= 4 &&
      cs.visibility !== "hidden" &&
      cs.display !== "none" &&
      Number(cs.opacity) !== 0
    );
  };
  if (shows(el)) return { via: "self" };
  const input = el.tagName === "INPUT" ? (el as HTMLInputElement) : null;
  const label = Array.from(input?.labels ?? []).find(shows);
  // A label is the input's either by wrapping it or by naming its id.
  if (label) return label.contains(el) ? { via: "label" } : { via: "label", id: input!.id };
  let up = 0;
  for (let p = el.parentElement; p && up < 6; p = p.parentElement) {
    up++;
    if (shows(p)) return { via: "ancestor", up };
  }
  return null;
};
