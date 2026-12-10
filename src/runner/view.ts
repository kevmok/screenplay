/**
 * The view: a screenshot of the session page with every numbered element boxed and labelled,
 * so an agent can look once and act by number. The labels are drawn in a throwaway tab over
 * a plain screenshot. The app's own page is never touched, so its DOM, focus and observers
 * see nothing.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Layer } from "effect";
import type { BrowserContext, Page } from "playwright";
import { BrowserError as BrowserErrorCtor, type BrowserError } from "../errors.js";
import type { RedactRect } from "../compositor/redact.js";
import type { Observation } from "../observe.js";
import { browserCall } from "./browser-call.js";

/** Width of the view image. Wide enough to read UI text, small enough to stay cheap to look at. */
const VIEW_WIDTH = 1280;
/** Views kept on disk; older ones are deleted as new ones are written. */
const KEEP = 12;

const PALETTE = [
  "#e11d48",
  "#2563eb",
  "#16a34a",
  "#d97706",
  "#9333ea",
  "#0891b2",
  "#db2777",
  "#4d7c0f",
];

/** The labelled screenshot page for an observation. */
function viewHtml(
  obs: Observation,
  raw: Buffer,
  vp: { width: number; height: number },
): { html: string; height: number } {
  const k = VIEW_WIDTH / vp.width;
  const H = Math.round(vp.height * k);
  const regions = [...new Set(obs.elements.map((e) => e.region ?? "page"))];
  const marks = obs.elements
    .filter((e) => e.label && !e.offscreen && e.width > 0 && e.height > 0)
    .map((e) => {
      const color = PALETTE[regions.indexOf(e.region ?? "page") % PALETTE.length];
      const x = Math.max(0, e.x * k),
        y = Math.max(0, e.y * k),
        w = e.width * k,
        h = e.height * k;
      // The badge sits just outside the box so it never hides the element's own text:
      // above it, else to its left, else inside the corner as a last resort.
      const bw = 7 * String(e.label).length + 6;
      const [bx, by, pos] =
        y >= 15 ? [x, y - 15, "top"] : x >= bw + 1 ? [x - bw - 1, y, "left"] : [x, y, "in"];
      return (
        `<div style="left:${x}px;top:${y}px;width:${w}px;height:${h}px;border:1.5px solid ${color}${e.covered ? ";border-style:dashed" : ""}" class="b"></div>` +
        `<div style="left:${bx}px;top:${by}px;background:${color}" class="n ${pos}">${e.label}</div>`
      );
    })
    .join("");
  const html = `<!doctype html><html><head><style>
      html,body{margin:0;background:#000}
      .v{position:relative;width:${VIEW_WIDTH}px;height:${H}px;overflow:hidden}
      .v img{width:100%;height:100%;display:block}
      .b{position:absolute;box-sizing:border-box;border-radius:3px}
      .n{position:absolute;color:#fff;font:700 11px/15px ui-monospace,Menlo,Consolas,monospace;padding:0 3px;border-radius:3px;opacity:.92}
      </style></head><body><div class="v"><img src="data:image/jpeg;base64,${raw.toString("base64")}">${marks}</div></body></html>`;
  return { html, height: H };
}

/**
 * The same labelled screenshot drawn on a canvas, for an app's session: an Electron app's DevTools
 * can't open the throwaway tab the labels are drawn in otherwise.
 */
const drawOnCanvas = Effect.fnUntraced(function* (
  obs: Observation,
  raw: Buffer,
  vp: { width: number; height: number },
  file: string,
) {
  const { nativeCanvas } = yield* Effect.promise(() => import("../compositor/canvas.js"));
  const canvas = yield* nativeCanvas.pipe(
    Effect.mapError(
      (e) => new BrowserErrorCtor({ message: `The view was not drawn: ${e.message}` }),
    ),
  );
  const k = VIEW_WIDTH / vp.width;
  const H = Math.round(vp.height * k);
  const c = canvas.createCanvas(VIEW_WIDTH, H);
  const ctx = c.getContext("2d");
  const img = yield* Effect.tryPromise({
    try: () => canvas.loadImage(raw),
    catch: (cause) =>
      new BrowserErrorCtor({ message: `The view's screenshot did not decode.`, cause }),
  });
  ctx.drawImage(img, 0, 0, VIEW_WIDTH, H);
  const regions = [...new Set(obs.elements.map((e) => e.region ?? "page"))];
  ctx.font = "700 11px Menlo, Consolas, monospace";
  ctx.textBaseline = "middle";
  for (const e of obs.elements) {
    if (!e.label || e.offscreen || e.width <= 0 || e.height <= 0) continue;
    const color = PALETTE[regions.indexOf(e.region ?? "page") % PALETTE.length];
    const x = Math.max(0, e.x * k),
      y = Math.max(0, e.y * k),
      w = e.width * k,
      h = e.height * k;
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = color;
    ctx.setLineDash(e.covered ? [4, 3] : []);
    ctx.strokeRect(x, y, w, h);
    ctx.setLineDash([]);
    // As in the HTML view: above the box, else to its left, else in its corner.
    const bw = 7 * String(e.label).length + 6;
    const [bx, by] = y >= 15 ? [x, y - 15] : x >= bw + 1 ? [x - bw - 1, y] : [x, y];
    ctx.globalAlpha = 0.92;
    ctx.fillStyle = color;
    ctx.fillRect(bx, by, bw, 15);
    ctx.globalAlpha = 1;
    ctx.fillStyle = "#fff";
    ctx.fillText(String(e.label), bx + 3, by + 8);
  }
  writeFileSync(file, c.toBuffer("image/jpeg", 75));
});

/** The views of one session, in a folder of their own that lasts as long as the session. */
export class Views extends Context.Service<
  Views,
  {
    readonly dir: string;
    /**
     * Screenshot the page and draw the observation's numbers on it. Succeeds with the file path.
     * `redact` hides what the session redacts, in page CSS px, before anything is drawn on it.
     */
    readonly write: (
      context: BrowserContext,
      page: Page,
      obs: Observation,
      name: string,
      redact?: RedactRect[],
      /** Draw the labels on a canvas rather than in a tab, for an app, whose DevTools opens none. */
      onCanvas?: boolean,
    ) => Effect.Effect<string, BrowserError>;
    /** Draw the observation's numbers directly onto a raw JPEG buffer (for native desktop apps). */
    readonly writeBuffer: (
      raw: Buffer,
      vp: { width: number; height: number },
      obs: Observation,
      name: string,
      redact?: RedactRect[],
    ) => Effect.Effect<string, BrowserError>;
  }
>()("screenplay/runner/view/Views") {
  static readonly layer = (port: number): Layer.Layer<Views> =>
    Layer.effect(
      Views,
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const dir = join(tmpdir(), `screenplay-view-${port}`);
            rmSync(dir, { recursive: true, force: true });
            mkdirSync(dir, { recursive: true });
            return dir;
          }),
          (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
        );
        let seq = 0;
        const prune = () => {
          const files = readdirSync(dir)
            .filter((f) => f.endsWith(".jpg"))
            .sort();
          for (const f of files.slice(0, Math.max(0, files.length - KEEP)))
            rmSync(join(dir, f), { force: true });
        };
        const write = Effect.fnUntraced(function* (
          context: BrowserContext,
          page: Page,
          obs: Observation,
          name: string,
          redact: RedactRect[] = [],
          onCanvas = false,
        ) {
          // An app's window has no emulated viewport: it is the window's own size.
          const vp =
            page.viewportSize() ??
            (yield* browserCall(() =>
              page.evaluate(() => ({ width: innerWidth, height: innerHeight })),
            ));
          let raw = yield* browserCall(() =>
            page.screenshot({ type: "jpeg", quality: 80, scale: "css", timeout: 5000 }),
          );
          if (redact.length) {
            const { nativeCanvas } = yield* Effect.promise(() => import("../compositor/canvas.js"));
            const { redactJpeg } = yield* Effect.promise(
              () => import("../compositor/redact-pixels.js"),
            );
            const native = yield* nativeCanvas.pipe(
              // A view the canvas cannot redact is not shown at all: it would show what is meant to be hidden.
              Effect.mapError(
                (e) =>
                  new BrowserErrorCtor({
                    message: `The view was not drawn, because the redaction could not be: ${e.message}`,
                  }),
              ),
            );
            raw = redactJpeg(native, raw, redact, vp.width);
          }
          const file = join(dir, `${String(++seq).padStart(3, "0")}-${name}.jpg`);
          if (onCanvas) {
            yield* drawOnCanvas(obs, raw, vp, file);
            prune();
            return file;
          }
          const { html, height } = viewHtml(obs, raw, vp);
          yield* Effect.acquireUseRelease(
            browserCall(() => context.newPage()),
            (tab) =>
              Effect.gen(function* () {
                yield* browserCall(() => tab.setViewportSize({ width: VIEW_WIDTH, height }));
                yield* browserCall(() => tab.setContent(html, { waitUntil: "load" }));
                yield* browserCall(() =>
                  tab.screenshot({ path: file, type: "jpeg", quality: 75, scale: "css" }),
                );
              }),
            (tab) =>
              browserCall(() => tab.close()).pipe(
                // A throwaway tab that will not close went with its browser; there is nothing left to tidy.
                Effect.catchTag("BrowserError", () => Effect.void),
              ),
          );
          prune();
          return file;
        });
        const writeBuffer = Effect.fnUntraced(function* (
          rawInput: Buffer,
          vp: { width: number; height: number },
          obs: Observation,
          name: string,
          redact: RedactRect[] = [],
        ) {
          let raw = rawInput;
          if (redact.length) {
            const { nativeCanvas } = yield* Effect.promise(() => import("../compositor/canvas.js"));
            const { redactJpeg } = yield* Effect.promise(
              () => import("../compositor/redact-pixels.js"),
            );
            const native = yield* nativeCanvas.pipe(
              Effect.mapError(
                (e) =>
                  new BrowserErrorCtor({
                    message: `The view was not drawn, because the redaction could not be: ${e.message}`,
                  }),
              ),
            );
            raw = redactJpeg(native, raw, redact, vp.width);
          }
          const file = join(dir, `${String(++seq).padStart(3, "0")}-${name}.jpg`);
          yield* drawOnCanvas(obs, raw, vp, file);
          prune();
          return file;
        });
        return Views.of({ dir, write, writeBuffer });
      }),
    );
}
