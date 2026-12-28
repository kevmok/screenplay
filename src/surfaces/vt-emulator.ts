import type { Rect } from "../types.js";
import type { TerminalConfig } from "./config.js";
import { secretMask } from "./secret-mask.js";

interface Style {
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
}
interface Cell extends Style {
  text: string;
}
interface Line {
  cells: Cell[];
  wrapped: boolean;
  complete: boolean;
}
export interface TerminalCell extends Cell {
  box: Rect;
  span: number;
}
export interface TerminalSnapshot {
  cols: number;
  rows: number;
  alternate: boolean;
  cursor: { row: number; col: number; visible: boolean };
  cells: TerminalCell[][];
  lines: string[];
  scrollback: string[];
  fontSize: number;
}
const palette = [
  "#202331",
  "#ed6671",
  "#80ce98",
  "#efc673",
  "#75a5ff",
  "#ce93ee",
  "#65c7ce",
  "#d6deeb",
  "#697386",
  "#ff8992",
  "#a3e6b4",
  "#ffdb91",
  "#9ebfff",
  "#e2adff",
  "#97e3ec",
  "#ffffff",
];
const rgb = (...v: number[]) => `rgb(${v.join(", ")})`;
function indexed(n: number) {
  if (n < 16) return palette[n];
  if (n >= 232) {
    const v = 8 + 10 * (n - 232);
    return rgb(v, v, v);
  }
  const levels = [0, 95, 135, 175, 215, 255];
  n -= 16;
  return rgb(levels[Math.floor(n / 36)], levels[Math.floor(n / 6) % 6], levels[n % 6]);
}

function screen(rows: number) {
  return { lines: Array.from({ length: rows }, blank), row: 0, col: 0, saved: [0, 0] };
}
const blank = (): Line => ({ cells: [], wrapped: false, complete: false });
const clamp = (n: number, max: number) => Math.max(0, Math.min(n, max));

export class VTEmulator {
  private main;
  private alt?: ReturnType<typeof screen>;
  private get active() {
    return this.alt ?? this.main;
  }
  private history: Line[] = [];
  private style: Style = {};
  private visible = true;
  private state: "text" | "esc" | "csi" | "string" | "stringEsc" | "charset" = "text";
  private params = "";
  private mask;
  private marked = new WeakMap<Cell, string>();
  private past = new WeakMap<Line, string>();
  private cols;
  private rows;
  constructor(
    private config: TerminalConfig = {},
    private viewport = { width: 1920, height: 1080 },
  ) {
    this.mask = secretMask(config);
    this.cols = config.cols ?? 80;
    this.rows = config.rows ?? 24;
    this.main = screen(this.rows);
  }

  resize(cols: number, rows: number) {
    for (const s of [this.main, this.alt]) {
      if (!s) continue;
      for (const line of s.lines) line.cells.splice(cols);
      while (s.lines.length < rows) s.lines.push(blank());
      while (s.lines.length > rows) {
        if (s.row >= rows) {
          const line = s.lines.shift()!;
          if (s === this.main) this.remember(line);
          s.row--;
        } else s.lines.pop();
      }
      s.col = clamp(s.col, cols - 1);
    }
    this.cols = cols;
    this.rows = rows;
  }
  private remember(line: Line) {
    this.history.push(line);
    if (this.history.length > 1000) this.history.shift();
  }
  private down(wrap = false) {
    const s = this.active;
    s.lines[s.row].complete = !wrap;
    if (++s.row === this.rows) {
      const line = s.lines.shift()!;
      if (!this.alt) this.remember(line);
      s.lines.push(blank());
      s.row--;
    }
    s.lines[s.row].wrapped = wrap;
    s.col = wrap ? 0 : Math.min(s.col, this.cols - 1);
  }

  write(chunk: string) {
    for (const ch of chunk) {
      const s = this.active;
      if (this.state === "string" || this.state === "stringEsc") {
        if (ch === "\x07" || (this.state === "stringEsc" && ch === "\\")) this.state = "text";
        else this.state = ch === "\x1b" ? "stringEsc" : "string";
        continue;
      }
      if (ch === "\x1b") {
        this.state = "esc";
        continue;
      }
      if (this.state === "charset") {
        this.state = "text";
        continue;
      }
      if (this.state === "esc") {
        this.state = "text";
        if (ch === "[") {
          this.state = "csi";
          this.params = "";
        } else if ("]P^_X".includes(ch)) this.state = "string";
        else if ("()*+".includes(ch)) this.state = "charset";
        else if (ch === "7") s.saved = [s.row, s.col];
        else if (ch === "8") this.csi("u", "");
        else if (ch === "D") this.down();
        else if (ch === "c") {
          this.main = screen(this.rows);
          this.alt = undefined;
          this.style = {};
          this.visible = true;
        }
        continue;
      }
      if (this.state === "csi") {
        if (ch >= "@" && ch <= "~") {
          this.state = "text";
          this.csi(ch, this.params);
        } else if (this.params.length < 128) this.params += ch;
        continue;
      }
      if (ch === "\r") s.col = 0;
      else if (ch === "\n" || ch === "\v" || ch === "\f") this.down();
      else if (ch === "\b") s.col = Math.max(0, s.col - 1);
      else if (ch === "\t") s.col = Math.min(this.cols - 1, (Math.floor(s.col / 8) + 1) * 8);
      else if (ch >= " " && ch !== "\x7f") {
        if (s.col >= this.cols) this.down(true);
        const line = s.lines[s.row];
        line.complete = false;
        while (line.cells.length < s.col) line.cells.push({ text: " " });
        line.cells[s.col++] = { ...this.style, text: ch };
      }
    }
  }

  private csi(op: string, params: string) {
    const s = this.active;
    if (params.startsWith("?")) {
      if (op !== "h" && op !== "l") return;
      for (const mode of params.slice(1).split(";")) {
        if (["1049", "1047", "47"].includes(mode))
          this.alt = op === "h" ? screen(this.rows) : undefined;
        if (mode === "25") this.visible = op === "h";
      }
      return;
    }
    if (!/^[\d;]*$/.test(params)) return;
    const p = params.split(";").map(Number);
    const n = p[0] || 1;
    const line = s.lines[s.row];
    switch (op) {
      case "m":
        this.sgr(p);
        return;
      case "A":
        s.row -= n;
        break;
      case "B":
        s.row += n;
        break;
      case "C":
        s.col += n;
        break;
      case "D":
        s.col -= n;
        break;
      case "E":
        s.row += n;
        s.col = 0;
        break;
      case "F":
        s.row -= n;
        s.col = 0;
        break;
      case "G":
      case "`":
        s.col = n - 1;
        break;
      case "d":
        s.row = n - 1;
        break;
      case "H":
      case "f":
        s.row = n - 1;
        s.col = (p[1] || 1) - 1;
        break;
      case "s":
        s.saved = [s.row, s.col];
        break;
      case "u":
        [s.row, s.col] = s.saved;
        break;
      case "P":
        line.cells.splice(s.col, n);
        break;
      case "J":
        if (p[0] === 3) {
          this.history = [];
          return;
        }
        for (let i = 0; i < this.rows; i++)
          if (p[0] === 2 || (p[0] === 0 && i > s.row) || (p[0] === 1 && i < s.row))
            s.lines[i] = blank();
        if (p[0] !== 2) this.csi("K", params);
        break;
      case "K":
        if (p[0] === 0) line.cells.splice(s.col);
        if (p[0] === 1) for (let i = 0; i <= s.col; i++) line.cells[i] = { text: " " };
        if (p[0] === 2) s.lines[s.row] = blank();
        break;
    }
    s.row = clamp(s.row, this.rows - 1);
    s.col = clamp(s.col, this.cols - 1);
  }
  private sgr(p: number[]) {
    for (let i = 0; i < p.length; i++) {
      const n = p[i];
      if (n === 0) this.style = {};
      else if (n === 1 || n === 22) this.style.bold = n === 1;
      else if (n === 3 || n === 23) this.style.italic = n === 3;
      else if (n === 4 || n === 24) this.style.underline = n === 4;
      else if (n === 7 || n === 27) this.style.inverse = n === 7;
      else if (n === 39) delete this.style.fg;
      else if (n === 49) delete this.style.bg;
      else if (n === 38 || n === 48) {
        const key = n === 38 ? "fg" : "bg";
        const mode = p[++i];
        if (mode === 5 && p[i + 1] <= 255) this.style[key] = indexed(p[++i]);
        else if (mode === 2 && i + 3 < p.length) {
          this.style[key] = rgb(...p.slice(i + 1, i + 4).map((v) => clamp(v, 255)));
          i += 3;
        }
      } else if ((n >= 30 && n <= 37) || (n >= 90 && n <= 97))
        this.style.fg = indexed(n >= 90 ? n - 82 : n - 30);
      else if ((n >= 40 && n <= 47) || (n >= 100 && n <= 107))
        this.style.bg = indexed(n >= 100 ? n - 92 : n - 40);
    }
  }

  snapshot(ended = false): TerminalSnapshot {
    const { cols, rows, viewport } = this;
    const fontSize = Math.min(
      this.config.fontSize ?? 32,
      (viewport.width - 32) / cols / 0.62,
      (viewport.height - 32) / rows / 1.36,
    );
    const width = fontSize * 0.62,
      height = fontSize * 1.36;
    const x = (viewport.width - cols * width) / 2,
      y = (viewport.height - rows * height) / 2;
    const s = this.active;
    const lines = this.alt ? s.lines : [...this.history, ...s.lines];
    const start = lines.length - rows;
    const cells: TerminalCell[][] = [],
      scrollback: string[] = [];
    for (let i = 0; i < lines.length;) {
      let end = i + 1;
      while (lines[end]?.wrapped) end++;
      // History cannot be edited. Reuse finished logical lines once the
      // entire soft-wrapped group is above the viewport.
      if (end <= start && this.past.has(lines[i])) {
        for (; i < end; i++) scrollback.push(this.past.get(lines[i])!);
        continue;
      }
      const group = lines.slice(i, end).flatMap((l) => l.cells);
      const text = group.map((c) => c.text).join("");
      const open = !ended && !lines[end - 1].complete;
      // If the head of a wrapped line was evicted, there is no safe
      // context in which to evaluate its trailing cells.
      const hits =
        i === 0 && lines[i].wrapped
          ? [{ id: "pending", index: 0, value: text, provisional: true }]
          : this.mask(text, open);
      let offset = 0,
        hit = 0;
      const names = new Map<Cell, string>();
      for (const c of group) {
        while (hits[hit] && hits[hit].index + hits[hit].value.length <= offset) hit++;
        const match = hits[hit];
        if (match && match.index <= offset) {
          const id = this.marked.get(c) ?? match.id;
          names.set(c, id);
          if (!match.provisional) this.marked.set(c, id);
        } else if (this.marked.has(c)) names.set(c, this.marked.get(c)!);
        offset += c.text.length;
      }
      let last: string | undefined;
      for (; i < end; i++) {
        const row = i - start;
        const raw = lines[i].cells;
        const result: TerminalCell[] = [];
        let content = "";
        for (let col = 0; col < (row < 0 ? raw.length : cols); col++) {
          const c = raw[col] ?? { text: " " };
          const id = names.get(c);
          const value = id ? (id === last ? "" : `[secret:${id}]`) : c.text;
          content += value;
          if (row >= 0) {
            let span = 1;
            if (id && id !== last)
              while (col + span < raw.length && names.get(raw[col + span]) === id) span++;
            result.push({
              ...c,
              text: value,
              span,
              box: { x: x + col * width, y: y + row * height, width: width * span, height },
            });
          }
          last = id;
        }
        if (row < 0) {
          scrollback.push(content);
          if (end <= start && !open) this.past.set(lines[i], content);
        } else cells.push(result);
      }
    }
    return {
      cols,
      rows,
      cells,
      scrollback,
      fontSize,
      alternate: !!this.alt,
      lines: cells.map((row) =>
        row
          .map((c) => c.text)
          .join("")
          .trimEnd(),
      ),
      cursor: { row: s.row, col: Math.min(cols - 1, s.col), visible: this.visible },
    };
  }
}
