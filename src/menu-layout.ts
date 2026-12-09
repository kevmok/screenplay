/**
 * Native menus as screenplay shows them. An Electron app's context menus are never on screen in a
 * hidden take, so the compositor draws them, and a scenario's cursor moves through them to the item
 * it picks. Both read the same layout here, so the cursor always lands on the item drawn under it.
 *
 * Everything is in viewport CSS px. Text is not measured, because the session has no canvas: a
 * width per character stands in for it, and the compositor fits the text into the box this gives.
 */
import type { MenuItemInfo, Point } from "./types.js";

/** The menu's proportions, at the page's scale. A light, platform-neutral menu. */
export const MENU_LOOK = {
  rowHeight: 24,
  separatorHeight: 9,
  /** Inside the panel, above the first row and below the last, and either side of every row. */
  padding: 5,
  minWidth: 180,
  maxWidth: 440,
  /** Room for a check mark, before every label. */
  gutter: 22,
  charWidth: 7,
  /** Between a label and its shortcut. */
  shortcutGap: 28,
  /** Room for a submenu's arrow, after everything else. */
  arrowWidth: 16,
  fontSize: 13,
  radius: 7,
  /** How far a submenu overlaps its parent, as on macOS and Windows. */
  overlap: 4,
  /** The least room kept between a menu and the viewport's edge. */
  margin: 4,
} as const;

export interface MenuRow {
  /** Its place among the menu's items, separators included: what a pick's path counts. */
  index: number;
  item: MenuItemInfo;
  /** Its top edge, and its height. */
  y: number;
  height: number;
}

export interface MenuPanel {
  x: number;
  y: number;
  width: number;
  height: number;
  rows: MenuRow[];
}

export interface Size {
  width: number;
  height: number;
}

/** A label as it reads: an `&` mnemonic is shown as an underline on Windows, never as itself. */
export const displayLabel = (label: string): string =>
  label.replace(/&(&?)/g, (_, kept: string) => kept);

/**
 * What a label is matched by. Mnemonics, a trailing ellipsis (`…` or `...`), case and runs of
 * spaces don't count, so "Command Palette" finds "Command Palette...".
 */
export const menuLabelKey = (label: string): string =>
  displayLabel(label)
    .replace(/(…|\.\.\.)\s*$/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** An ARIA menu item's name can include a shortcut after the label. */
export const rendererMenuName = (label: string): RegExp => {
  const name = menuLabelKey(label)
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/ /g, "\\s+");
  return new RegExp(`^${name}(?:…|\\.\\.\\.)?(?:\\s|$)`, "i");
};

/** `"File > Save"` as labels: `>` or `›` between them. A list is taken as it is. */
export const parseMenuLabels = (labels: string | ReadonlyArray<string>): string[] =>
  (typeof labels === "string" ? labels.split(/\s*[>›]\s*/) : [...labels])
    .map((l) => l.trim())
    .filter(Boolean);

const MAC_KEYS: Record<string, string> = {
  cmd: "⌘",
  command: "⌘",
  cmdorctrl: "⌘",
  commandorcontrol: "⌘",
  super: "⌘",
  meta: "⌘",
  ctrl: "⌃",
  control: "⌃",
  alt: "⌥",
  option: "⌥",
  altgr: "⌥",
  shift: "⇧",
  enter: "↩",
  return: "↩",
  backspace: "⌫",
  delete: "⌦",
  tab: "⇥",
  escape: "⎋",
  esc: "⎋",
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
  plus: "+",
  space: "Space",
};
const WINDOWS_KEYS: Record<string, string> = {
  cmd: "Win",
  command: "Win",
  cmdorctrl: "Ctrl",
  commandorcontrol: "Ctrl",
  super: "Win",
  meta: "Win",
  ctrl: "Ctrl",
  control: "Ctrl",
  alt: "Alt",
  option: "Alt",
  altgr: "AltGr",
  shift: "Shift",
  return: "Enter",
  escape: "Esc",
  plus: "+",
};
const MAC_ORDER = ["⌃", "⌥", "⇧", "⌘"];

/** An Electron accelerator as a menu shows it: `CmdOrCtrl+Shift+P` is ⇧⌘P on a Mac, Ctrl+Shift+P on Windows. */
export function formatAccelerator(accelerator: string, platform: "mac" | "windows"): string {
  const parts = accelerator.split(/\+(?!$)/).map((p) => p.trim());
  const keys = platform === "mac" ? MAC_KEYS : WINDOWS_KEYS;
  const shown = parts.map((p) => keys[p.toLowerCase()] ?? (p.length === 1 ? p.toUpperCase() : p));
  if (platform === "windows") return shown.join("+");
  const mods = shown.slice(0, -1).sort((a, b) => MAC_ORDER.indexOf(a) - MAC_ORDER.indexOf(b));
  return [...mods, shown.at(-1) ?? ""].join("");
}

const textWidth = (text: string) => Array.from(text).length * MENU_LOOK.charWidth;

/**
 * The panel's width: its longest label and shortcut, within the look's limits. A shortcut counts as
 * the longer of how macOS and Windows write it, so the layout is the same whichever the video shows.
 */
function panelWidth(items: ReadonlyArray<MenuItemInfo>): number {
  const L = MENU_LOOK;
  let label = 0,
    shortcut = 0;
  for (const it of items) {
    if (it.type === "separator") continue;
    label = Math.max(label, textWidth(displayLabel(it.label)));
    if (it.accelerator)
      shortcut = Math.max(
        shortcut,
        textWidth(formatAccelerator(it.accelerator, "mac")),
        textWidth(formatAccelerator(it.accelerator, "windows")),
      );
  }
  const arrow = items.some((it) => it.type === "submenu") ? L.arrowWidth : 0;
  const w =
    2 * L.padding + L.gutter + label + (shortcut ? L.shortcutGap + shortcut : 0) + arrow + 12;
  return Math.round(Math.min(L.maxWidth, Math.max(L.minWidth, w)));
}

/** A menu's rows, top to bottom, from `top`. */
function rowsFrom(items: ReadonlyArray<MenuItemInfo>, top: number): MenuRow[] {
  let y = top + MENU_LOOK.padding;
  return items.map((item, index) => {
    const height = item.type === "separator" ? MENU_LOOK.separatorHeight : MENU_LOOK.rowHeight;
    const row = { index, item, y, height };
    y += height;
    return row;
  });
}

const panelHeight = (items: ReadonlyArray<MenuItemInfo>) =>
  2 * MENU_LOOK.padding +
  items.reduce(
    (h, it) => h + (it.type === "separator" ? MENU_LOOK.separatorHeight : MENU_LOOK.rowHeight),
    0,
  );

/** Keep `start` so that `size` fits inside `limit`, margins included. */
const fit = (start: number, size: number, limit: number) =>
  Math.max(MENU_LOOK.margin, Math.min(start, limit - MENU_LOOK.margin - size));

/**
 * A context menu opened at `at`, its top-left corner there as on screen. One that would run off
 * the right edge opens to the left of the point instead, and one that would run off the bottom
 * moves up, as macOS and Windows place them.
 */
export function layoutMenu(
  items: ReadonlyArray<MenuItemInfo>,
  at: Point,
  viewport: Size,
): MenuPanel {
  const width = panelWidth(items);
  const height = panelHeight(items);
  const x = fit(
    at.x + width > viewport.width - MENU_LOOK.margin ? at.x - width : at.x,
    width,
    viewport.width,
  );
  const y = fit(at.y, height, viewport.height);
  return { x, y, width, height, rows: rowsFrom(items, y) };
}

/** The submenu of `row`, beside its parent, its first row level with `row`. */
export function layoutSubmenu(parent: MenuPanel, row: MenuRow, viewport: Size): MenuPanel {
  const items = row.item.submenu ?? [];
  const width = panelWidth(items);
  const height = panelHeight(items);
  const right = parent.x + parent.width - MENU_LOOK.overlap;
  const x = fit(
    right + width > viewport.width - MENU_LOOK.margin
      ? parent.x - width + MENU_LOOK.overlap
      : right,
    width,
    viewport.width,
  );
  const y = fit(row.y - MENU_LOOK.padding, height, viewport.height);
  return { x, y, width, height, rows: rowsFrom(items, y) };
}

/** Where the cursor goes to pick a row: into its label, a little way in from the left. */
export const rowPoint = (panel: MenuPanel, row: MenuRow): Point => ({
  x: panel.x + Math.min(panel.width * 0.4, 64),
  y: row.y + row.height / 2,
});

/** The row under `p`, if it is one that can be hovered. */
export const rowAt = (panel: MenuPanel, p: Point): MenuRow | undefined =>
  p.x < panel.x || p.x > panel.x + panel.width
    ? undefined
    : panel.rows.find((r) => r.item.type !== "separator" && p.y >= r.y && p.y < r.y + r.height);

/**
 * Follow `labels` down a menu: each names an item of the one before's submenu. The path is each
 * item's index among its menu's items. A label that is missing fails with the ones there are, and
 * so does a disabled item, or a list that stops on a submenu.
 */
export function resolveMenuPath(
  items: ReadonlyArray<MenuItemInfo>,
  labels: ReadonlyArray<string>,
  menuName = "The menu",
): { path: number[]; labels: string[] } | { error: string } {
  if (!labels.length) return { error: "Name the item to pick, such as File > Save." };
  const path: number[] = [];
  const names: string[] = [];
  let level = items;
  for (let i = 0; i < labels.length; i++) {
    const where = i === 0 ? menuName : `The ${JSON.stringify(names.join(" › "))} submenu`;
    const want = menuLabelKey(labels[i]);
    const index = level.findIndex(
      (it) => it.type !== "separator" && menuLabelKey(it.label) === want,
    );
    const listed = level
      .filter((it) => it.type !== "separator")
      .map((it) => JSON.stringify(displayLabel(it.label)))
      .join(", ");
    if (index < 0)
      return {
        error: `${where} has no item ${JSON.stringify(labels[i])}. ${listed ? `Its items: ${listed}.` : "It has no items."}`,
      };
    const item = level[index];
    const label = displayLabel(item.label);
    if (!item.enabled)
      return {
        error: `${JSON.stringify(label)} is disabled in ${where.replace(/^The/, "the")}, so it can't be picked. The app turns it on when it applies.`,
      };
    path.push(index);
    names.push(label);
    const sub = item.submenu ?? [];
    if (i < labels.length - 1 && item.type !== "submenu")
      return {
        error: `${JSON.stringify(label)} opens no submenu, so ${JSON.stringify(labels[i + 1])} can't be in it.`,
      };
    if (i === labels.length - 1 && item.type === "submenu")
      return {
        error: `${JSON.stringify(label)} opens a submenu: name one of its items too. Its items: ${sub
          .filter((it) => it.type !== "separator")
          .map((it) => JSON.stringify(displayLabel(it.label)))
          .join(", ")}.`,
      };
    level = sub;
  }
  return { path, labels: names };
}

/**
 * The panels a pick opens, from the menu down to the item's own, and the point in each where the
 * cursor stops: the row it picks, or the row that opens the next submenu.
 */
export function pickRoute(
  items: ReadonlyArray<MenuItemInfo>,
  at: Point,
  path: ReadonlyArray<number>,
  viewport: Size,
): { panels: MenuPanel[]; points: Point[] } {
  const panels: MenuPanel[] = [layoutMenu(items, at, viewport)];
  const points: Point[] = [];
  path.forEach((index, depth) => {
    const panel = panels[depth];
    const row = panel.rows[index];
    points.push(rowPoint(panel, row));
    if (depth < path.length - 1) panels.push(layoutSubmenu(panel, row, viewport));
  });
  return { panels, points };
}

/**
 * A native menu as a rehearsal's reply lists it, one item a line: nothing shows on screen, so the
 * agent reads the menu here.
 */
export function menuLines(
  items: ReadonlyArray<MenuItemInfo>,
  platform: "mac" | "windows",
): string[] {
  return items.map((it) => {
    if (it.type === "separator") return "  ───";
    const label = displayLabel(it.label);
    const marks = [
      it.checked ? "✓" : "",
      it.type === "submenu"
        ? `› ${(it.submenu ?? [])
            .filter((s) => s.type !== "separator")
            .map((s) => displayLabel(s.label))
            .join(" | ")}`
        : "",
      it.accelerator ? formatAccelerator(it.accelerator, platform) : "",
      it.enabled ? "" : "(disabled)",
    ].filter(Boolean);
    return `  ${JSON.stringify(label)}${marks.length ? ` ${marks.join("  ")}` : ""}`;
  });
}
