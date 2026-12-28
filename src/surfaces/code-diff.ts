import { readFile } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { StepError } from "../errors.js";
import type { SurfaceHost } from "./terminal.js";
import { escapeHtml, monospace } from "./vt-page.js";

export interface CodeOptions {
  file?: string;
  code?: string;
  diff?: string;
  lang?: string;
  title?: string;
  highlightLines?: readonly number[];
  highlightWords?: readonly string[];
  /** Milliseconds per line, or true for 90 ms per line. */
  reveal?: boolean | number;
  /** One-based line in the displayed text. */
  scrollToLine?: number;
  theme?: "light" | "dark";
}
const keywords = new Set(
  (
    "abstract as async await break case catch class const continue default do else enum export extends false finally for from function if implements import in instanceof interface let new null of private public readonly return static switch this throw true try type undefined var void while yield " +
    "crate dyn extern fn impl match mod move mut pub ref self struct trait unsafe use where effect handle with data record union linear pure " +
    "and assert def del elif except False global is lambda None nonlocal not or pass raise True print " +
    "alias cd done echo esac exit fi local printf set then until"
  ).split(" "),
);
const lex =
  /\/\/.*|\/\*.*?\*\/|<!--.*?-->|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|#[\da-fA-F]{3,8}\b|\$\w+|[a-zA-Z_][\w]*|\b\d+(?:\.\d+)?\b|\s+|./gu;
const span = (kind: string, text: string) => `<span class="${kind}">${escapeHtml(text)}</span>`;
export function highlight(source: string, lang: string, words: readonly string[] = []) {
  const hash = /^(py|python|bash|sh|shell|zsh)$/.test(lang);
  const html = /^(html|xml|jsx|tsx)$/.test(lang);
  let result = "";
  for (const m of source.matchAll(lex)) {
    const token = m[0],
      tail = source.slice(m.index + token.length);
    if (hash && token.startsWith("#")) return result + span("comment", source.slice(m.index));
    let kind = "";
    if (/^(\/\/|\/\*|<!--)/.test(token)) kind = "comment";
    else if (/^["'`]/.test(token))
      kind = lang === "json" && /^\s*:/.test(tail) ? "property" : "string";
    else if (/^\d|^#[\da-f]+$/i.test(token)) kind = "number";
    else if (html && /<\/?$/.test(source.slice(0, m.index))) kind = "tag";
    else if ((lang === "css" && /^\s*:/.test(tail)) || (html && /^\s*=/.test(tail)))
      kind = "property";
    else if (keywords.has(token)) kind = "keyword";
    else if (token.startsWith("$") || /^[A-Z]/.test(token)) kind = "type";
    else if (/^\w/.test(token) && /^\s*\(/.test(tail)) kind = "call";
    const htmlToken = kind ? span(kind, token) : escapeHtml(token);
    result += words.includes(token) ? `<mark>${htmlToken}</mark>` : htmlToken;
  }
  return result;
}

export function codeHtml(options: CodeOptions, source = options.diff ?? options.code ?? "") {
  const lang = (options.lang ?? extname(options.file ?? "").slice(1)).toLowerCase();
  const diff = options.diff !== undefined || lang === "diff" || lang === "patch";
  const lines = source.replace(/\r?\n$/, "").split(/\r?\n/);
  const title =
    options.title ?? (options.file ? basename(options.file) : diff ? "Changes" : lang || "Source");
  const emphasized = new Set(options.highlightLines);
  const light = options.theme === "light";
  const rows = lines.map((line, index) => {
    const meta = diff && /^(diff |index |--- |\+\+\+ |@@)/.test(line);
    const kind = meta
      ? "meta"
      : diff && line.startsWith("+")
        ? "added"
        : diff && line.startsWith("-")
          ? "removed"
          : "";
    const content = meta ? escapeHtml(line) : highlight(line, lang, options.highlightWords);
    return `<div class="line ${kind} ${emphasized.has(index + 1) ? "focus" : ""}" data-line="${index + 1}"><i>${index + 1}</i><code>${content}</code></div>`;
  });
  const colors = light
    ? ["#fafbfc", "#273043", "#69768b", "#853fbd", "#176442", "#135cad", "#99541a", "#9e2b42"]
    : ["#111520", "#e0e6f0", "#8996ac", "#d1a1ff", "#99dfb5", "#8bbdff", "#f6c882", "#ff929e"];
  const [bg, fg, muted, purple, green, blue, gold, red] = colors;
  return {
    count: lines.length,
    html: `<!doctype html><meta charset="utf-8"><style>
  *{box-sizing:border-box}body{margin:0;background:${bg};color:${fg};font:clamp(14px,1.65vw,40px)/1.55 ${monospace};font-variant-ligatures:none}
  header{height:3.2em;display:flex;align-items:center;gap:1em;padding:0 1.5em;border-bottom:1px solid ${muted}44;font-weight:600}
  small{margin-left:auto;color:${muted};font-weight:400}main{height:calc(100vh - 3.2em);overflow:hidden;padding:1em 0}
  .line{white-space:pre;display:flex;border-left:.18em solid transparent;${options.reveal ? "visibility:hidden" : ""}}
  i{width:4em;flex:none;padding-right:1.2em;text-align:right;color:${muted};font-style:normal;user-select:none}
  code{font:inherit;tab-size:4}.comment{color:${muted};font-style:italic}.keyword{color:${purple}}.string,.tag{color:${green}}.number,.type{color:${gold}}.call,.property,.meta{color:${blue}}
  .added{background:${green}20;border-color:${green}}.removed{background:${red}20;border-color:${red}}.meta{background:${blue}12}
  .focus{box-shadow:inset 0 0 0 1px ${gold}66;background-color:${gold}20}mark{border-radius:.15em;background:${gold}50;color:inherit}
  </style><header>${escapeHtml(title)}<small>${escapeHtml(diff ? "diff" : lang)}</small></header><main>${rows.join("")}</main>`,
  };
}

export async function showCode(host: SurfaceHost, options: CodeOptions) {
  const { file, code, diff, scrollToLine, reveal } = options;
  if (
    !host.page ||
    (code === undefined && diff === undefined && !file) ||
    (code !== undefined && diff !== undefined)
  )
    throw new StepError({
      step: "code",
      message: "Supply a source file, code or unified diff on a Chromium page.",
    });
  const source = diff ?? code ?? (await readFile(resolve(host.baseDir ?? "", file!), "utf8"));
  const mask = host.mask ?? ((value: string) => value);
  const { html, count } = codeHtml(
    {
      ...options,
      title:
        options.title !== undefined ? mask(options.title) : file ? mask(basename(file)) : undefined,
      lang: mask(options.lang ?? extname(file ?? "").slice(1)),
    },
    mask(source),
  );
  if (host.page.url() !== "about:blank") await host.page.goto("about:blank");
  await host.page.setContent(html);
  if (reveal) {
    const interval = typeof reveal === "number" ? reveal : 90;
    for (let i = 0; i < count; i++) {
      await host.page.evaluate((index) => {
        const row = document.querySelectorAll<HTMLElement>(".line")[index];
        row.style.visibility = "visible";
        row.scrollIntoView({ block: "nearest" });
      }, i);
      await host.wait(interval);
    }
  }
  if (scrollToLine !== undefined) {
    const { from, to } = await host.page.evaluate(
      (n) => {
        const main = document.querySelector("main")!;
        const row = main.children[n];
        const delta =
          row.getBoundingClientRect().top -
          main.getBoundingClientRect().top -
          (main.clientHeight - row.clientHeight) / 2;
        return {
          from: main.scrollTop,
          to: Math.max(0, Math.min(main.scrollHeight - main.clientHeight, main.scrollTop + delta)),
        };
      },
      Math.max(0, Math.min(count - 1, Math.round(scrollToLine) - 1)),
    );
    if (from !== to)
      for (let frame = 1; frame <= 18; frame++) {
        const t = frame / 18;
        await host.page.evaluate(
          (top) => {
            document.querySelector("main")!.scrollTop = top;
          },
          from + (to - from) * t * t * (3 - 2 * t),
        );
        await host.wait(1000 / 45);
      }
  }
  if (host.emit) {
    const rect = await host.page.evaluate(() => {
      const row =
        document.querySelector(".line.focus") ??
        document.querySelector(".added") ??
        document.querySelector(".line");
      if (!row) return;
      const { x, y, width, height } = row.getBoundingClientRect();
      return { x, y, width, height };
    });
    host.emit("code.reveal", { rect });
  }
  await host.step("code");
}
