import type { Page } from "playwright";
import type { TerminalCell, TerminalSnapshot } from "./vt-emulator.js";

export const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
export const monospace = 'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace';

export async function mountTerminal(page: Page, theme = "dark") {
  const light = theme === "light";
  if (page.url() !== "about:blank") await page.goto("about:blank");
  await page.setContent(`<!doctype html><meta charset="utf-8"><style>
  body {margin:0;overflow:hidden;background:${light ? "#fafbfc" : "#111520"};color:${light ? "#242838" : "#dbe3f2"};font-family:${monospace};font-variant-ligatures:none;letter-spacing:calc(.62em - 1ch)}
  span,b {position:absolute;white-space:pre;transform-origin:left center}
  b {background:currentColor;opacity:.52}
  </style><main id="screenplay-terminal"></main>`);
}

// Group adjacent plain cells. Keeping one element per glyph would turn an
// 80-column terminal repaint into thousands of layout nodes per frame.
function sameStyle(a: TerminalCell, b: TerminalCell) {
  return (
    a.fg === b.fg &&
    a.bg === b.bg &&
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.inverse === b.inverse
  );
}

// Only the masked projection crosses the browser boundary. A stale PTY update
// after navigation cannot replace the next surface.
export async function paintTerminal(page: Page, snapshot: TerminalSnapshot) {
  const { cells, cursor, fontSize } = snapshot;
  const html: string[] = [];
  for (const row of cells)
    for (let i = 0; i < row.length; i++) {
      const c = row[i];
      if (!c.text) continue;
      let text = c.text;
      const { x, y, height } = c.box;
      let width = c.box.width;
      const glyphs = Array.from(text).length;
      if (glyphs === 1)
        while (
          i + 1 < row.length &&
          sameStyle(c, row[i + 1]) &&
          Array.from(row[i + 1].text).length === 1
        ) {
          const next = row[++i];
          text += next.text;
          width += next.box.width;
        }
      if (!c.bg && !c.inverse && !c.underline) text = text.trimEnd();
      if (!text) continue;
      const fg = c.inverse ? (c.bg ?? "Canvas") : c.fg;
      const bg = c.inverse ? (c.fg ?? "CanvasText") : c.bg;
      const scale = Math.min(1, c.span / glyphs);
      html.push(
        `<span style="left:${x}px;top:${y}px;width:${width / scale}px;line-height:${height}px;font-size:${fontSize}px;transform:scaleX(${scale});color:${fg ?? "inherit"};background:${bg ?? "transparent"};${c.bold ? "font-weight:bold;" : ""}${c.italic ? "font-style:italic;" : ""}${c.underline ? "text-decoration:underline;" : ""}">${escapeHtml(text)}</span>`,
      );
    }
  if (cursor.visible) {
    const { x, y, width, height } = cells[cursor.row][cursor.col].box;
    html.push(`<b style="left:${x}px;top:${y}px;width:${width}px;height:${height}px"></b>`);
  }
  await page.evaluate((content) => {
    const root = document.getElementById("screenplay-terminal");
    if (root) root.innerHTML = content;
  }, html.join(""));
}
