/**
 * Native menus in the video. An Electron app's context menus are never on screen in a hidden take,
 * so the compositor draws each one from its `menuOpen` until its pick or close: a light, rounded
 * panel in the theme's font, at the place the session's cursor moved through, with the row under
 * the cursor lit. A submenu opens when the cursor reaches its row and stays open until another
 * submenu row of the same menu is reached, as on macOS and Windows. A pick from the app's menu bar
 * is a short label instead, "File › Save", drawn like the key overlay.
 */
import type { MenuItemInfo, Point, RecordedEvent } from "../types.js";
import {
  MENU_LOOK,
  displayLabel,
  formatAccelerator,
  layoutMenu,
  layoutSubmenu,
  rowAt,
  type MenuPanel,
  type Size,
} from "../menu-layout.js";
import type { CursorSample, KeyToast } from "./plan.js";

/** A context menu's time on screen. */
export interface MenuSpan {
  id: number;
  open: number;
  /** When it was picked from or closed; Infinity while it was still open as the take ended. */
  end: number;
  at: Point;
  items: MenuItemInfo[];
}

/** One panel of an open menu on one frame, in composition px. */
export interface MenuDraw {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Composition px per page CSS px, which the panel's text and corners scale with. */
  scale: number;
  alpha: number;
  rows: {
    label: string;
    type: MenuItemInfo["type"];
    enabled: boolean;
    checked?: boolean;
    shortcut?: string;
    y: number;
    h: number;
    lit: boolean;
  }[];
}

const FADE_IN = 90,
  FADE_OUT = 140;

/** The take's context menus, from open to pick or close. */
export function planMenus(events: RecordedEvent[]): MenuSpan[] {
  const spans: MenuSpan[] = [];
  for (const e of events) {
    if (e.type === "menuOpen" && !e.renderer)
      spans.push({ id: e.id, open: e.t, end: Infinity, at: { x: e.x, y: e.y }, items: e.items });
    else if ((e.type === "menuPick" && e.id !== undefined) || e.type === "menuClose") {
      const span = spans.find((s) => s.id === e.id && s.end === Infinity);
      if (span) span.end = e.t;
    }
  }
  return spans;
}

/** The submenu row of `panel` the cursor reached last, by `t`: the one whose submenu is open. */
function openedRow(panel: MenuPanel, samples: CursorSample[], from: number, t: number) {
  let opened: number | undefined;
  for (const s of samples) {
    if (s.t < from) continue;
    if (s.t > t) break;
    const row = rowAt(panel, s);
    if (row?.item.type === "submenu") opened = row.index;
  }
  return opened;
}

/**
 * The panels of the menus open at `t`, as the viewer sees them, in page CSS px: each menu and the
 * submenus the cursor opened, with the row under the cursor, and each open submenu's row, lit.
 */
export function menuPanelsAt(
  span: MenuSpan,
  samples: CursorSample[],
  cursor: Point,
  t: number,
  viewport: Size,
): { panel: MenuPanel; lit: Set<number> }[] {
  const out: { panel: MenuPanel; lit: Set<number> }[] = [];
  let panel: MenuPanel | undefined = layoutMenu(span.items, span.at, viewport);
  while (panel && out.length < 6) {
    const lit = new Set<number>();
    const opened = openedRow(panel, samples, span.open, t);
    const under = rowAt(panel, cursor);
    if (under?.item.enabled) lit.add(under.index);
    if (opened !== undefined) lit.add(opened);
    out.push({ panel, lit });
    panel =
      opened === undefined
        ? undefined
        : layoutSubmenu(out.at(-1)!.panel, out.at(-1)!.panel.rows[opened], viewport);
  }
  // Only the deepest panel the cursor is in shows its row under the cursor; the others show the
  // rows that opened their submenus.
  let deepest = -1;
  out.forEach(({ panel: p }, i) => {
    if (
      cursor.x >= p.x &&
      cursor.x <= p.x + p.width &&
      cursor.y >= p.y &&
      cursor.y <= p.y + p.height
    )
      deepest = i;
  });
  out.forEach(({ panel: p, lit }, i) => {
    if (i === deepest || deepest < 0) return;
    for (const index of lit) if (p.rows[index]?.item.type !== "submenu") lit.delete(index);
  });
  return out;
}

/** The menus to draw at `t`, in composition px. */
export function menusAt(
  spans: MenuSpan[],
  samples: CursorSample[],
  cursor: Point,
  t: number,
  viewport: Size,
  platform: "mac" | "windows",
  toComp: (p: Point) => Point,
  scale: number,
): MenuDraw[] {
  const out: MenuDraw[] = [];
  for (const span of spans) {
    if (t < span.open || t > span.end + FADE_OUT) continue;
    const alpha =
      t > span.end ? 1 - (t - span.end) / FADE_OUT : Math.min(1, (t - span.open) / FADE_IN);
    // A menu fading out holds the cursor's rows as they were when it closed.
    const at = Math.min(t, span.end);
    for (const { panel, lit } of menuPanelsAt(span, samples, cursor, at, viewport)) {
      const p = toComp(panel);
      out.push({
        x: p.x,
        y: p.y,
        w: panel.width * scale,
        h: panel.height * scale,
        scale,
        alpha,
        rows: panel.rows.map((r) => ({
          label: displayLabel(r.item.label),
          type: r.item.type,
          enabled: r.item.enabled,
          ...(r.item.checked !== undefined ? { checked: r.item.checked } : {}),
          ...(r.item.accelerator
            ? { shortcut: formatAccelerator(r.item.accelerator, platform) }
            : {}),
          y: toComp({ x: 0, y: r.y }).y,
          h: r.height * scale,
          lit: lit.has(r.index),
        })),
      });
    }
  }
  return out;
}

/** How long an app-menu pick's label stays up, ms. */
const PICK_HOLD = 1600;

/**
 * The key overlay's pills with a label for each pick from the app's menu bar in among them. A take
 * without one keeps its pills exactly, so it renders as it always did.
 */
export function withMenuPicks(toasts: KeyToast[], events: RecordedEvent[]): KeyToast[] {
  const picks = events.filter(
    (e): e is Extract<RecordedEvent, { type: "menuPick" }> =>
      e.type === "menuPick" && e.id === undefined,
  );
  if (!picks.length) return toasts;
  const all: KeyToast[] = [
    ...toasts.map((t) => ({ ...t })),
    ...picks.map((e): KeyToast => ({
      kind: "text",
      start: e.t,
      end: e.t + PICK_HOLD,
      chars: [{ t: e.t, ch: e.labels.map(displayLabel).join(" › ") }],
    })),
  ].sort((a, b) => a.start - b.start);
  // A new pill replaces the one on screen, as the key overlay's own do.
  for (let i = 1; i < all.length; i++)
    if (all[i - 1].end > all[i].start) all[i - 1].end = all[i].start;
  return all;
}

/** Characters the menus draw, for the font check. */
export const menuText = (menus: MenuDraw[] | undefined): string =>
  (menus ?? []).flatMap((m) => m.rows.flatMap((r) => [r.label, r.shortcut ?? ""])).join("") +
  (menus?.length ? "✓›…" : "");

const PANEL = "rgba(250,250,251,0.98)";
const BORDER = "rgba(0,0,0,0.13)";
const TEXT = "#1d1d1f";
const DIM = "rgba(29,29,31,0.38)";
const SHORTCUT = "rgba(29,29,31,0.5)";
const LIT = "#2f6feb";

/** Draw the open menus, in camera space: they sit on the page and zoom with it. */
export function drawMenus(ctx: any, menus: MenuDraw[], font: string) {
  const L = MENU_LOOK;
  for (const m of menus) {
    const s = m.scale;
    const r = L.radius * s;
    const path = () => {
      ctx.beginPath();
      ctx.roundRect(m.x, m.y, m.w, m.h, r);
    };
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, m.alpha));
    ctx.shadowColor = "rgba(0,0,0,0.22)";
    ctx.shadowBlur = 18 * s;
    ctx.shadowOffsetY = 6 * s;
    path();
    ctx.fillStyle = PANEL;
    ctx.fill();
    ctx.shadowColor = "transparent";
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.lineWidth = Math.max(1, 0.75 * s);
    ctx.strokeStyle = BORDER;
    ctx.stroke();
    ctx.textBaseline = "middle";
    const fontPx = L.fontSize * s;
    const left = m.x + L.padding * s;
    const right = m.x + m.w - L.padding * s;
    for (const row of m.rows) {
      const mid = row.y + row.h / 2;
      if (row.type === "separator") {
        ctx.fillStyle = "rgba(0,0,0,0.1)";
        ctx.fillRect(left + 6 * s, Math.round(mid), right - left - 12 * s, Math.max(1, 0.75 * s));
        continue;
      }
      const lit = row.lit && row.enabled;
      if (lit) {
        ctx.beginPath();
        ctx.roundRect(left, row.y + 1 * s, right - left, row.h - 2 * s, 4 * s);
        ctx.fillStyle = LIT;
        ctx.fill();
      }
      const ink = lit ? "#ffffff" : row.enabled ? TEXT : DIM;
      ctx.font = `400 ${fontPx}px ${font}`;
      ctx.textAlign = "left";
      ctx.fillStyle = ink;
      if (row.checked) ctx.fillText("✓", left + 6 * s, mid);
      let end = right - 8 * s;
      if (row.type === "submenu") {
        ctx.textAlign = "right";
        ctx.fillText("›", end, mid);
        end -= L.arrowWidth * s;
      }
      if (row.shortcut) {
        ctx.textAlign = "right";
        ctx.fillStyle = lit ? "rgba(255,255,255,0.85)" : SHORTCUT;
        ctx.fillText(row.shortcut, end, mid);
        end -= ctx.measureText(row.shortcut).width + 16 * s;
        ctx.fillStyle = ink;
      }
      ctx.textAlign = "left";
      const x = left + L.gutter * s;
      let label = row.label;
      const room = Math.max(0, end - x);
      if (ctx.measureText(label).width > room) {
        while (label.length > 1 && ctx.measureText(label + "…").width > room)
          label = label.slice(0, -1);
        label += "…";
      }
      ctx.fillText(label, x, mid);
    }
    ctx.restore();
  }
}
