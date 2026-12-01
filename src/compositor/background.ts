/**
 * Paint a frame background (a CSS colour, gradient, or layered gradients) onto a 2D canvas.
 * Covers what people write for a video backdrop: colours, linear-gradient and radial-gradient,
 * with angles, side keywords and stop positions. Anything else returns false, and the caller
 * rasterises it in Chromium instead, so an exotic background still works, only slower.
 */

type Stop = { color: string; pos?: number };

/** Split on commas that are not inside parentheses. */
function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0, cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** "#fff 20%" -> { color: "#fff", pos: 0.2 }. Positions in px are not supported. */
function parseStop(s: string): Stop | null {
  const m = s.match(/^(.*?)(?:\s+(-?[\d.]+)%)?$/);
  if (!m) return null;
  const color = m[1].trim();
  if (!color) return null;
  return { color, pos: m[2] !== undefined ? Number(m[2]) / 100 : undefined };
}

/** Fill in missing stop positions the way CSS does: ends at 0 and 1, gaps spread evenly. */
function resolveStops(stops: Stop[]): { color: string; pos: number }[] {
  const out = stops.map((s) => ({ ...s }));
  if (out[0].pos === undefined) out[0].pos = 0;
  if (out[out.length - 1].pos === undefined) out[out.length - 1].pos = 1;
  for (let i = 1; i < out.length; i++) {
    if (out[i].pos !== undefined) {
      out[i].pos = Math.max(out[i].pos!, out[i - 1].pos!);
      continue;
    }
    let j = i;
    while (out[j].pos === undefined) j++;
    const a = out[i - 1].pos!, b = out[j].pos!;
    for (let k = i; k < j; k++) out[k].pos = a + ((b - a) * (k - i + 1)) / (j - i + 1);
  }
  return out.map((s) => ({ color: s.color, pos: Math.min(1, Math.max(0, s.pos!)) }));
}

const sideAngles: Record<string, number> = {
  "to top": 0, "to right": 90, "to bottom": 180, "to left": 270,
  "to top right": 45, "to right top": 45, "to bottom right": 135, "to right bottom": 135,
  "to bottom left": 225, "to left bottom": 225, "to top left": 315, "to left top": 315,
};

function angleOf(s: string): number | null {
  const m = s.match(/^(-?[\d.]+)(deg|turn|rad)$/);
  if (m) {
    const v = Number(m[1]);
    return m[2] === "deg" ? v : m[2] === "turn" ? v * 360 : (v * 180) / Math.PI;
  }
  return sideAngles[s.replace(/\s+/g, " ")] ?? null;
}

function linear(ctx: any, args: string[], W: number, H: number): boolean {
  let angle = 180;
  const first = angleOf(args[0]);
  if (first !== null) { angle = first; args = args.slice(1); }
  const stops = args.map(parseStop);
  if (stops.length < 2 || stops.some((s) => !s)) return false;
  // CSS: the gradient line passes through the centre, long enough that the corners get the end colours.
  const a = (angle * Math.PI) / 180;
  const len = Math.abs(W * Math.sin(a)) + Math.abs(H * Math.cos(a));
  const dx = (Math.sin(a) * len) / 2, dy = (-Math.cos(a) * len) / 2;
  const g = ctx.createLinearGradient(W / 2 - dx, H / 2 - dy, W / 2 + dx, H / 2 + dy);
  for (const s of resolveStops(stops as Stop[])) g.addColorStop(s.pos, s.color);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  return true;
}

function radial(ctx: any, args: string[], W: number, H: number): boolean {
  let cx = W / 2, cy = H / 2;
  let circle = false;
  const shape = args[0];
  if (/^(circle|ellipse|closest|farthest|at\s)/.test(shape)) {
    circle = /circle/.test(shape);
    const at = shape.match(/at\s+(-?[\d.]+)%\s+(-?[\d.]+)%/);
    if (at) { cx = (Number(at[1]) / 100) * W; cy = (Number(at[2]) / 100) * H; }
    else if (/at\s/.test(shape) && !/at\s+center/.test(shape)) return false;
    if (/closest/.test(shape)) return false;
    args = args.slice(1);
  }
  const stops = args.map(parseStop);
  if (stops.length < 2 || stops.some((s) => !s)) return false;
  // farthest-corner, the CSS default.
  const rx = Math.max(cx, W - cx), ry = Math.max(cy, H - cy);
  const r = circle ? Math.hypot(rx, ry) : Math.hypot(rx, ry);
  ctx.save();
  if (!circle) {
    // An ellipse is a circle squashed to the box's proportions.
    ctx.translate(cx, cy);
    ctx.scale(1, ry / rx);
    ctx.translate(-cx, -cy);
  }
  const radius = circle ? r : rx * Math.SQRT2;
  const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
  for (const s of resolveStops(stops as Stop[])) g.addColorStop(s.pos, s.color);
  ctx.fillStyle = g;
  ctx.fillRect(-W, -H * 4, W * 3, H * 9);
  ctx.restore();
  return true;
}

/** Paint `css` over the whole canvas. Returns false when it is not something this can draw. */
export function paintBackground(ctx: any, css: string, W: number, H: number): boolean {
  const layers = splitTop(css.trim());
  // CSS draws the first layer on top.
  for (const layer of layers.reverse()) {
    const m = layer.match(/^(linear|radial)-gradient\((.*)\)$/s);
    if (m) {
      const args = splitTop(m[2]);
      const ok = m[1] === "linear" ? linear(ctx, args, W, H) : radial(ctx, args, W, H);
      if (!ok) return false;
      continue;
    }
    if (/\(/.test(layer) && !/^(rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\(/.test(layer)) return false;
    ctx.fillStyle = "#000";
    ctx.fillStyle = layer;
    // An unknown colour leaves the fill unchanged; a black that was not asked for is a parse failure.
    if (ctx.fillStyle === "#000000" && !/^(#000(000)?|black|rgba?\(\s*0\s*,\s*0\s*,\s*0\s*(,\s*1\s*)?\))$/i.test(layer)) return false;
    ctx.fillRect(0, 0, W, H);
  }
  return true;
}

/** Draw an image to cover or fit the canvas, centred. */
export function paintImage(ctx: any, img: any, fit: "cover" | "contain" | undefined, W: number, H: number) {
  const iw = img.width, ih = img.height;
  const k = (fit ?? "cover") === "cover" ? Math.max(W / iw, H / ih) : Math.min(W / iw, H / ih);
  const w = iw * k, h = ih * k;
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, W, H);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, (W - w) / 2, (H - h) / 2, w, h);
}
