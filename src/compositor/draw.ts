/** Drawing one output frame on a Skia canvas, in a render worker. */
import type { Image, SKRSContext2D } from "@napi-rs/canvas";
import type { ResolvedPip } from "../config.js";
import { drawCallouts, type CalloutDraw } from "./callouts.js";
import {
  drawComposableCard,
  hasComposableCardFields,
  type CardDrawPayload,
} from "../brand/cards.js";
import { drawDevice, type DeviceSetup } from "./device.js";
import { drawMenus, type MenuDraw } from "./menus.js";
import { clip, drawPatch, makePatch, type Patch } from "./redact-pixels.js";
import type { LabelLook } from "./theme.js";
import { wrapText } from "../i18n/segmenter.js";
import type { Tilt } from "./tilt.js";

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LogoSetup {
  path: string;
  x: number;
  y: number;
  w: number;
  h: number;
  opacity: number;
}

export interface OverlaySpriteSetup {
  key: string;
  path: string;
  at: number;
  until: number;
  rect: Box;
  opacity: number;
}

export interface OverlaySpriteDraw {
  key: string;
  x: number;
  y: number;
  w: number;
  h: number;
  opacity: number;
}

export interface CursorSpriteSetup {
  path: string;
  hotspot: { x: number; y: number };
  width?: number;
  height?: number;
}

export interface CursorPackSetup {
  arrow: CursorSpriteSetup;
  pointer?: CursorSpriteSetup;
  ibeam?: CursorSpriteSetup;
  grab?: CursorSpriteSetup;
}

export interface ProgressSegment {
  label: string;
  start: number;
  end: number;
}

export interface ProgressBarSetup {
  position: "top" | "bottom";
  height: number;
  color: string;
  trackColor: string;
  labels: boolean;
  segments: ProgressSegment[];
}

/** Everything about the look that is the same for every frame. */
export interface CompositorSetup {
  width: number;
  height: number;
  /** The page area, in composition px (output px at camera scale 1). */
  content: Box;
  /** The whole window, page plus title bar. Equal to `content` without a window frame. */
  window: Box;
  /** Title bar, when the frame draws a browser window. */
  bar: { height: number; style: "macos" | "minimal"; dark: boolean; url: boolean } | null;
  borderRadius: number;
  /** Output px per page CSS px at camera scale 1. Overlay sizes are given at this scale. */
  uiBase: number;
  shadow: { blur: number; offsetY: number; color: string } | false;
  /** A phone or tablet around the page, instead of the window. `content` is then the page on its screen. */
  device?: DeviceSetup | null;
  /** Picture-in-picture geometry stays fixed in output pixels as the camera moves. */
  pip?: Pick<ResolvedPip, "size" | "shape" | "border" | "borderColor" | "shadow"> & {
    x: number;
    y: number;
  };
  cursor: { size: number; style: "arrow" | "dot" | "touch"; color: string; clickScale: boolean };
  keys: { fontSize: number; position: "bottom" | "top"; offset: number };
  captions: { fontSize: number; position: "bottom" | "top"; offset: number; maxWidth: number };
  /** Callout labels: font size and the widest a label gets, output px, and the arrow's colour. */
  callouts?: { fontSize: number; color: string; maxWidth: number };
  /** CSS font family list for every overlay. */
  font: string;
  /** The theme's look for callout, caption and key labels. What it leaves out stays each overlay's own. */
  label?: LabelLook;
  /** Corner logo or watermark, sized and positioned in output px. Omitted when unset. */
  logo?: LogoSetup;
  /** Preloaded title-card logo paths keyed by card logo path string. Omitted when unset. */
  cardLogos?: Record<string, string>;
  /** Brand styling for composable CTA title cards. */
  cardStyle?: { accent: string; text?: string; radius?: number };
  /** Segmented chapter progress bar along the top or bottom edge. Omitted when disabled. */
  progressBar?: ProgressBarSetup;
  /** Pre-rasterized plugin overlay sprites composited deterministically across Skia and GPU. */
  overlaySprites?: OverlaySpriteSetup[];
  /** Custom cursor sprite pack contributed by a plugin. */
  cursorPack?: CursorPackSetup;
}

export interface CursorDraw {
  x: number;
  y: number;
  pressed: boolean;
  visible: boolean;
  /** How far a touch indicator has faded in, 0..1. Default 1. */
  alpha?: number;
  /** Earlier positions within the shutter, for a motion trail. */
  trail?: { x: number; y: number }[];
}

export interface TouchIndicatorDraw {
  id: number;
  x: number;
  y: number;
  pressed: boolean;
  alpha: number;
  /** Earlier contact positions within the trailing window, for a velocity trail. */
  trail?: { x: number; y: number }[];
  /** Optional expanding contact ring progress 0..1. */
  ripple?: number | null;
}

export interface FrameInstruction {
  file: string;
  /** Absolute path of the square picture-in-picture frame while the clip is playing. */
  pipFile?: string;
  cam: { px: number; py: number; scale: number; tilt?: Tilt };
  cursor: CursorDraw | null;
  /** Simultaneous multi-finger touch indicators with velocity trails and ring ripples. */
  touches?: TouchIndicatorDraw[];
  ripples: { x: number; y: number; p: number }[];
  uiScale: number;
  hud: { kind: "shortcut" | "text"; alpha: number; groups: string[][] } | null;
  /** Page URL for the title bar. */
  url?: string;
  /** Dim everything but this box (composition px), at this strength 0..1. */
  spotlight?: { x: number; y: number; w: number; h: number; alpha: number } | null;
  caption?: { text: string; alpha: number } | null;
  /**
   * Boxes of the page to hide, in composition px, worked out from the source frame and drawn with
   * the page under the camera. `amount` is in composition px.
   */
  redact?: {
    x: number;
    y: number;
    w: number;
    h: number;
    style: "blur" | "pixelate" | "solid";
    amount: number;
  }[];
  /** Labels pointing at elements, their boxes in output px. */
  callouts?: CalloutDraw[];
  /** An Electron app's open context menus, in composition px, drawn with the page under the camera. */
  menus?: MenuDraw[];
  /** A title card over the frame: alpha 1 hides the composition entirely. */
  card?: CardDrawPayload | null;
  /** Camera positions to average for motion blur, when the camera moves fast enough to need it. */
  blur?: (FrameInstruction["cam"] & { cursor: CursorDraw | null })[];
  /** A crossfade from another frame, drawn whole under this one: alpha 0 shows only `from`. */
  fade?: { from: FrameInstruction; alpha: number };
  /** Video progress 0..1 when `chapters.progressBar` is enabled. Omitted otherwise. */
  progress?: number;
  /** Active pre-rasterized plugin overlay sprites for this frame. */
  overlaySprites?: OverlaySpriteDraw[];
}

/** What the drawing needs from its host: the canvas context, decoded images, and a way to make canvases. */
export interface DrawEnv {
  ctx: any;
  /** The canvas `ctx` draws on. */
  canvas: any;
  setup: CompositorSetup;
  /** The source frame, decoded. */
  img: any;
  loadPip?: (file: string) => Image;
  /** The background, already rasterised at output size. */
  bg: any;
  /** Preloaded corner logo image, when `setup.logo` is set. */
  logo?: any;
  /** Preloaded title-card logo images keyed by path, when `setup.cardLogos` is set. */
  cardLogos?: Record<string, any>;
  /** Preloaded plugin overlay sprite images keyed by `OverlaySpriteSetup.key`. */
  overlayImages?: Record<string, any>;
  /** Preloaded custom cursor sprite images keyed by cursor kind (`arrow`, `pointer`, `ibeam`, `grab`). */
  cursorImages?: Record<string, any>;
  makeCanvas: (w: number, h: number) => any;
  makePath: (d?: string) => any;
  /** Lazily built, cached between frames. */
  cache: Record<string, any>;
}

interface Plane extends Box {
  pixels: Uint8Array;
  scale: number;
}

/** Inverse of Ry * Rx and perspective, as in composite_fs. Sample at pixel centres. */
function warpPlane(
  plane: Plane,
  cam: FrameInstruction["cam"],
  { rx, ry, perspective }: Tilt,
  out: Uint8ClampedArray,
  W: number,
  H: number,
) {
  const { pixels, w, h, scale } = plane;
  const sx = Math.sin(rx),
    cx = Math.cos(rx);
  const sy = Math.sin(ry),
    cy = Math.cos(ry);
  const dx = (cx * sy) / perspective,
    dy = -sx / perspective;
  const k = scale / cam.scale;
  const ox = cam.px * scale + plane.x - 0.5;
  const oy = cam.py * scale + plane.y - 0.5;
  let at = 0;
  for (let j = 0; j < H; j++) {
    const y = j + 0.5 - H / 2;
    const d = cx * cy + dy * y;
    for (let i = 0; i < W; i++) {
      const x = i + 0.5 - W / 2;
      const t = k / Math.max(1e-6, d + dx * x);
      const u = Math.max(0, Math.min(w - 1, ox + (cx * x - sx * sy * y) * t));
      const v = Math.max(0, Math.min(h - 1, oy + cy * y * t));
      const x0 = Math.floor(u),
        y0 = Math.floor(v);
      const fx = u - x0,
        fy = v - y0;
      const a = (y0 * w + x0) * 4,
        b = a + (x0 + 1 < w ? 4 : 0);
      const stride = y0 + 1 < h ? w * 4 : 0;
      for (let c = 0; c < 3; c++) {
        const top = pixels[a + c] * (1 - fx) + pixels[b + c] * fx;
        const bottom = pixels[a + stride + c] * (1 - fx) + pixels[b + stride + c] * fx;
        out[at++] = top * (1 - fy) + bottom * fy;
      }
      out[at++] = 255;
    }
  }
}

function drawPip(ctx: SKRSContext2D, pip: NonNullable<CompositorSetup["pip"]>, image: Image) {
  const { x, y, size, shape, border, borderColor, shadow } = pip;
  ctx.save();
  ctx.beginPath();
  if (shape === "circle") ctx.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2);
  else ctx.roundRect(x, y, size, size, size * 0.24);
  if (shadow) {
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,0.28)";
    ctx.shadowBlur = size * 0.1;
    ctx.shadowOffsetY = size * 0.035;
    ctx.fillStyle = "#000";
    ctx.fill();
    ctx.restore();
  }
  ctx.save();
  ctx.clip();
  ctx.drawImage(image, x, y, size, size);
  ctx.restore();
  if (border > 0) {
    ctx.lineWidth = border;
    ctx.strokeStyle = borderColor;
    ctx.stroke();
  }
  ctx.restore();
}

export function drawComposite(env: DrawEnv, f: FrameInstruction) {
  const { ctx, setup: cfg, img } = env;
  const label = cfg.label ?? {};
  const W = cfg.width,
    H = cfg.height;
  const C = cfg.content,
    Wn = cfg.window;

  const roundRect = (c: any, x: number, y: number, w: number, h: number, r: number | number[]) => {
    const [tl, tr, br, bl] = typeof r === "number" ? [r, r, r, r] : r;
    c.beginPath();
    c.moveTo(x + tl, y);
    c.lineTo(x + w - tr, y);
    c.quadraticCurveTo(x + w, y, x + w, y + tr);
    c.lineTo(x + w, y + h - br);
    c.quadraticCurveTo(x + w, y + h, x + w - br, y + h);
    c.lineTo(x + bl, y + h);
    c.quadraticCurveTo(x, y + h, x, y + h - bl);
    c.lineTo(x, y + tl);
    c.quadraticCurveTo(x, y, x + tl, y);
    c.closePath();
  };

  // The background with the window's shadow on it, drawn once per worker and look: the camera moves
  // the two together, so every sample of a blurred frame draws one layer instead of two.
  if (cfg.shadow && !cfg.device && !env.cache.backdrop) {
    const layer = env.makeCanvas(W, H);
    const sc = layer.getContext("2d");
    if (env.bg) sc.drawImage(env.bg, 0, 0, W, H);
    sc.shadowBlur = cfg.shadow.blur;
    sc.shadowOffsetY = cfg.shadow.offsetY;
    sc.shadowColor = cfg.shadow.color;
    sc.fillStyle = "#000";
    roundRect(sc, Wn.x, Wn.y, Wn.w, Wn.h, cfg.borderRadius);
    sc.fill();
    env.cache.backdrop = layer;
  }
  if (!env.cache.arrow)
    env.cache.arrow = env.makePath("M0 0 L0 17 L4.5 13 L7.5 19.5 L10 18.5 L7 12.5 L12.5 12.5 Z");
  const arrow = env.cache.arrow;
  const ARROW_H = 19.5;

  const drawCursor = (cur: CursorDraw, alpha: number) => {
    // The configured size is the cursor's height at camera scale 1; zooming grows it a little.
    const grow = f.uiScale / cfg.uiBase;
    const s =
      (cfg.cursor.size / ARROW_H) * grow * (cur.pressed && cfg.cursor.clickScale ? 0.86 : 1);
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(cur.x, cur.y);
    if (cfg.cursorPack && env.cursorImages?.arrow) {
      const sprite = cfg.cursorPack.arrow;
      const im = env.cursorImages.arrow;
      const targetH = cfg.cursor.size * grow * (cur.pressed && cfg.cursor.clickScale ? 0.86 : 1);
      const natW = sprite.width ?? im.width ?? targetH;
      const natH = sprite.height ?? im.height ?? targetH;
      const scale = natH > 0 ? targetH / natH : 1;
      const drawW = natW * scale;
      const drawH = natH * scale;
      ctx.drawImage(im, -sprite.hotspot.x * scale, -sprite.hotspot.y * scale, drawW, drawH);
    } else if (cfg.cursor.style === "touch") {
      // A fingertip: grey enough to show on a white page, ringed in white to show on a dark one.
      const r = cfg.cursor.size * 0.62 * grow * (cur.pressed && cfg.cursor.clickScale ? 0.9 : 1);
      ctx.globalAlpha = alpha * (cur.alpha ?? 1);
      ctx.shadowBlur = r * 0.35;
      ctx.shadowOffsetY = r * 0.08;
      ctx.shadowColor = "rgba(0,0,0,0.28)";
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(120,120,128,0.42)";
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.lineWidth = Math.max(1.5, r * 0.09);
      ctx.strokeStyle = "rgba(255,255,255,0.9)";
      ctx.stroke();
    } else if (cfg.cursor.style === "dot") {
      ctx.shadowBlur = 6;
      ctx.shadowColor = "rgba(0,0,0,0.5)";
      ctx.beginPath();
      ctx.arc(0, 0, cfg.cursor.size * 0.35 * grow, 0, Math.PI * 2);
      ctx.fillStyle = cfg.cursor.color;
      ctx.globalAlpha = 0.9 * alpha;
      ctx.fill();
    } else {
      ctx.scale(s, s);
      ctx.shadowBlur = 4 / s;
      ctx.shadowOffsetY = 2 / s;
      ctx.shadowColor = "rgba(0,0,0,0.55)";
      ctx.fillStyle = "#000";
      ctx.fill(arrow);
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = "#fff";
      ctx.lineJoin = "round";
      ctx.stroke(arrow);
    }
    ctx.restore();
  };

  const drawBar = (ctx: any) => {
    const bar = cfg.bar!;
    const bh = bar.height;
    const r = cfg.borderRadius;
    ctx.save();
    roundRect(ctx, Wn.x, Wn.y, Wn.w, bh, [r, r, 0, 0]);
    ctx.fillStyle = bar.dark ? "#2a2a2e" : "#ececee";
    ctx.fill();
    ctx.fillStyle = bar.dark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.1)";
    ctx.fillRect(Wn.x, Wn.y + bh - 1, Wn.w, 1);
    if (bar.style === "macos") {
      const lr = bh * 0.14,
        gap = bh * 0.42;
      const colors = ["#ff5f57", "#febc2e", "#28c840"];
      for (let i = 0; i < 3; i++) {
        ctx.beginPath();
        ctx.arc(Wn.x + bh * 0.55 + i * gap, Wn.y + bh / 2, lr, 0, Math.PI * 2);
        ctx.fillStyle = colors[i];
        ctx.fill();
      }
    }
    if (bar.url && f.url) {
      const pw = Math.min(Wn.w * 0.46, Wn.w - bh * 5),
        ph = bh * 0.62;
      const px = Wn.x + (Wn.w - pw) / 2,
        py = Wn.y + (bh - ph) / 2;
      roundRect(ctx, px, py, pw, ph, ph * 0.3);
      ctx.fillStyle = bar.dark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)";
      ctx.fill();
      ctx.font = `500 ${Math.round(bh * 0.32)}px ${cfg.font}`;
      ctx.textBaseline = "middle";
      ctx.textAlign = "center";
      ctx.fillStyle = bar.dark ? "rgba(255,255,255,0.72)" : "rgba(0,0,0,0.62)";
      let text = f.url;
      const maxW = pw - ph;
      if (ctx.measureText(text).width > maxW) {
        while (text.length > 4 && ctx.measureText(text + "…").width > maxW)
          text = text.slice(0, -1);
        text += "…";
      }
      ctx.fillText(text, px + pw / 2, py + ph / 2 + 1);
      ctx.textAlign = "left";
    }
    ctx.restore();
  };

  // What the frame hides, worked out once from the source frame: motion blur draws the scene many times.
  const hidden: { patch: Patch; x: number; y: number; w: number; h: number }[] = [];
  if (img && f.redact?.length) {
    const fx = img.width / C.w,
      fy = img.height / C.h;
    for (const r of f.redact) {
      const src = clip(
        { x: (r.x - C.x) * fx, y: (r.y - C.y) * fy, w: r.w * fx, h: r.h * fy },
        img.width,
        img.height,
      );
      if (!src) continue;
      const patch = makePatch(img, src, r.style, r.amount * fx, env.makeCanvas);
      if (patch)
        hidden.push({
          patch,
          x: C.x + src.x / fx,
          y: C.y + src.y / fy,
          w: src.w / fx,
          h: src.h / fy,
        });
    }
  }

  // The background and shadow under the camera. Most of the frame is then covered by something solid,
  // and drawing the layer there would change nothing, so that part is clipped out, on whole output
  // pixels so no edge is blended. With a shadow it is the whole window: the solid black window that
  // cast it is in the layer, and the scene starts from black. Without one it is the page alone, as
  // the seam between the title bar and the page lets the background through. Only a JPEG frame is
  // sure to have no transparency; a PNG may, and the background shows through it.
  const solid = env.cache.backdrop ? Wn : img && /\.jpe?g$/i.test(f.file) ? C : null;
  const drawBackdrop = (ctx: any, cam: FrameInstruction["cam"], toView: () => void) => {
    const layer = env.cache.backdrop ?? env.bg;
    if (!layer) return;
    const s = cam.scale;
    ctx.save();
    if (solid && s >= 1 && ctx === env.ctx) {
      // Clear of the window's rounded corners, and of the pixels at an edge that scaling mixes.
      const edge = 2,
        corner = cfg.borderRadius + edge;
      const outX = (x: number) => Math.min(W, Math.max(0, W / 2 + (x - cam.px) * s));
      const outY = (y: number) => Math.min(H, Math.max(0, H / 2 + (y - cam.py) * s));
      const x0 = Math.ceil(outX(Math.max(Wn.x + corner, solid.x + edge))),
        y0 = Math.ceil(outY(Math.max(Wn.y + corner, solid.y + edge))),
        x1 = Math.floor(outX(Math.min(Wn.x + Wn.w - corner, solid.x + solid.w - edge))),
        y1 = Math.floor(outY(Math.min(Wn.y + Wn.h - corner, solid.y + solid.h - edge)));
      if (x1 > x0 && y1 > y0) {
        ctx.beginPath();
        ctx.rect(0, 0, W, H);
        ctx.rect(x0, y0, x1 - x0, y1 - y0);
        ctx.clip("evenodd");
      }
    }
    toView();
    ctx.drawImage(layer, 0, 0, W, H);
    ctx.restore();
  };

  // The camera-space composition: background, shadow, window, page, redaction, spotlight. The
  // camera's view fills the output, or with a device only the screen's page box, so the body stays still.
  const drawPlane = (ctx: any, cam: FrameInstruction["cam"], V: Box) => {
    const s = cam.scale;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, cfg.device ? W : V.w, cfg.device ? H : V.h);
    const toView = () =>
      ctx.setTransform(s, 0, 0, s, V.x + V.w / 2 - cam.px * s, V.y + V.h / 2 - cam.py * s);
    const drawPage = () => {
      if (!img) return;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      // Only the visible part of the source is drawn, to keep the raster cost bounded.
      const visX0 = cam.px - V.w / (2 * s),
        visY0 = cam.py - V.h / (2 * s);
      const x0 = Math.max(C.x, visX0),
        y0 = Math.max(C.y, visY0);
      const x1 = Math.min(C.x + C.w, visX0 + V.w / s),
        y1 = Math.min(C.y + C.h, visY0 + V.h / s);
      if (x1 > x0 && y1 > y0) {
        const fx = img.width / C.w,
          fy = img.height / C.h;
        ctx.drawImage(
          img,
          (x0 - C.x) * fx,
          (y0 - C.y) * fy,
          (x1 - x0) * fx,
          (y1 - y0) * fy,
          x0,
          y0,
          x1 - x0,
          y1 - y0,
        );
      }
      for (const h of hidden) drawPatch(ctx, h.patch, h, 4 * cfg.uiBase);
    };
    if (cfg.device) {
      drawDevice(env, f, cfg.device, () => {
        toView();
        drawPage();
        drawSpotlight(ctx);
        if (f.menus?.length) drawMenus(ctx, f.menus, cfg.font);
      });
      return;
    }
    drawBackdrop(ctx, cam, toView);
    toView();
    ctx.save();
    roundRect(ctx, Wn.x, Wn.y, Wn.w, Wn.h, cfg.borderRadius);
    ctx.clip();
    if (cfg.bar) drawBar(ctx);
    drawPage();
    ctx.restore();
    drawSpotlight(ctx);
    if (f.menus?.length) drawMenus(ctx, f.menus, cfg.font);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  };

  // The tilted plane is independent of the camera. Rasterise it once per frame, at source
  // density where possible, so every shutter sample has the full scene beyond its flat crop.
  let plane: Plane | undefined;
  const drawScene = (cam: FrameInstruction["cam"]) => {
    if (!cam.tilt || (!cam.tilt.rx && !cam.tilt.ry)) {
      drawPlane(ctx, cam, cfg.device ? cfg.device.page : { x: 0, y: 0, w: W, h: H });
      return;
    }
    if (!plane) {
      // Bound scratch storage per worker even for a large capture or a narrow page.
      const scale = Math.max(1, Math.min(img ? img.width / C.w : 1, Math.sqrt(12e6 / (W * H))));
      // Align the page to the texel grid. A fractional inset would filter text twice.
      const x = Math.floor(C.x * scale) - C.x * scale;
      const y = Math.floor(C.y * scale) - C.y * scale;
      const w = Math.floor(W * scale + x),
        h = Math.floor(H * scale + y);
      let canvas = env.cache.plane;
      if (canvas?.width !== w || canvas?.height !== h) {
        canvas = env.cache.plane = env.makeCanvas(w, h);
      }
      const centre = { px: (w / 2 - x) / scale, py: (h / 2 - y) / scale, scale };
      drawPlane(canvas.getContext("2d"), centre, { x: 0, y: 0, w, h });
      plane = { pixels: canvas.data(), x, y, w, h, scale };
    }
    const output = (env.cache.warp ??= ctx.createImageData(W, H));
    warpPlane(plane, cam, cam.tilt, output.data, W, H);
    ctx.putImageData(output, 0, 0);
  };

  const drawSpotlight = (ctx: any) => {
    const sp = f.spotlight;
    if (sp && sp.alpha > 0.001) {
      const pad = 10 * cfg.uiBase,
        r = 12 * cfg.uiBase;
      ctx.save();
      ctx.beginPath();
      ctx.rect(-W, -H, W * 3, H * 3);
      // Cut the hole as a separate sub-path; even-odd leaves it undimmed.
      const x = sp.x - pad,
        y = sp.y - pad,
        w = sp.w + 2 * pad,
        h = sp.h + 2 * pad;
      ctx.moveTo(x + r, y);
      ctx.lineTo(x + w - r, y);
      ctx.quadraticCurveTo(x + w, y, x + w, y + r);
      ctx.lineTo(x + w, y + h - r);
      ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
      ctx.lineTo(x + r, y + h);
      ctx.quadraticCurveTo(x, y + h, x, y + h - r);
      ctx.lineTo(x, y + r);
      ctx.quadraticCurveTo(x, y, x + r, y);
      ctx.closePath();
      ctx.fillStyle = `rgba(0,0,0,${0.55 * sp.alpha})`;
      ctx.fill("evenodd");
      ctx.restore();
    }
  };

  const wrap = (text: string, maxW: number): string[] =>
    wrapText((s) => ctx.measureText(s).width, text, maxW);

  /** Draws the caption and returns the top edge it occupies, so the key pill can sit above it. */
  const drawCaption = (): number | null => {
    const cap = f.caption;
    if (!cap || cap.alpha <= 0.001 || !cap.text) return null;
    const fs = cfg.captions.fontSize,
      padX = fs * 0.8,
      padY = fs * 0.5,
      lh = fs * 1.3;
    ctx.save();
    ctx.globalAlpha = Math.min(1, cap.alpha);
    ctx.font = `600 ${fs}px ${cfg.font}`;
    ctx.textBaseline = "middle";
    const lines = wrap(cap.text, W * cfg.captions.maxWidth - 2 * padX);
    const bw = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 2 * padX;
    const bh = lines.length * lh + 2 * padY;
    const x = (W - bw) / 2;
    const y =
      cfg.captions.position === "top" ? H * cfg.captions.offset : H - H * cfg.captions.offset - bh;
    ctx.shadowBlur = fs * 0.8;
    ctx.shadowColor = "rgba(0,0,0,0.35)";
    ctx.shadowOffsetY = fs * 0.15;
    roundRect(ctx, x, y, bw, bh, Math.min(bh / 2, label.radius ?? fs * 0.6));
    ctx.fillStyle = label.surface ?? "rgba(14,14,18,0.82)";
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.fillStyle = label.text ?? "#fff";
    ctx.textAlign = "center";
    lines.forEach((l, i) => ctx.fillText(l, W / 2, y + padY + lh * (i + 0.5) + fs * 0.05));
    ctx.restore();
    return cfg.captions.position === "bottom" ? y : null;
  };

  // Screen Studio style key pill, fixed on screen (not affected by the camera).
  const drawHud = (above: number | null) => {
    const h = f.hud!;
    const fs = cfg.keys.fontSize,
      pad = fs * 0.8,
      capPad = fs * 0.65,
      gapKeys = fs * 0.3,
      gapGroups = fs * 0.8,
      r = fs * 0.4;
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, h.alpha));
    ctx.font = `600 ${fs}px ${cfg.font}`;
    ctx.textBaseline = "middle";
    const capH = fs * 1.7;
    const groups = h.groups.map((g) =>
      g.map((label) => ({ label, w: ctx.measureText(label).width + capPad * 2 })),
    );
    let total = 0;
    groups.forEach((g, gi) => {
      g.forEach((k, ki) => {
        total += k.w + (ki ? gapKeys : 0);
      });
      if (gi) total += gapGroups;
    });
    const pillW = total + pad * 2,
      pillH = capH + pad * 2;
    const x = (W - pillW) / 2;
    let y = cfg.keys.position === "top" ? H * cfg.keys.offset : H - H * cfg.keys.offset - pillH;
    if (above !== null && cfg.keys.position === "bottom") y = Math.min(y, above - pillH - fs * 0.5);
    ctx.shadowBlur = fs * 0.8;
    ctx.shadowColor = "rgba(0,0,0,0.35)";
    ctx.shadowOffsetY = fs * 0.15;
    ctx.fillStyle = label.surface ?? "rgba(18,18,22,0.82)";
    roundRect(ctx, x, y, pillW, pillH, Math.min(pillH / 2, label.radius ?? pillH / 2));
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    const alpha = ctx.globalAlpha;
    let cx = x + pad;
    for (const g of groups) {
      for (let ki = 0; ki < g.length; ki++) {
        const k = g[ki];
        if (h.kind === "shortcut") {
          // A cap is a wash of the text's colour, so it shows on a light surface as on a dark one.
          roundRect(ctx, cx, y + pad, k.w, capH, Math.min(r, label.radius ?? r));
          if (label.text) {
            ctx.fillStyle = label.text;
            ctx.globalAlpha = alpha * 0.14;
            ctx.fill();
            ctx.strokeStyle = label.text;
            ctx.globalAlpha = alpha * 0.18;
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.globalAlpha = alpha;
          } else {
            ctx.fillStyle = "rgba(255,255,255,0.14)";
            ctx.fill();
            ctx.strokeStyle = "rgba(255,255,255,0.18)";
            ctx.lineWidth = 1;
            ctx.stroke();
          }
        }
        ctx.fillStyle = label.text ?? "#fff";
        ctx.fillText(k.label, cx + capPad, y + pad + capH / 2 + fs * 0.05);
        cx += k.w + gapKeys;
      }
      cx += gapGroups - gapKeys;
    }
    ctx.restore();
  };

  const drawLogo = () => {
    const logo = cfg.logo;
    if (!logo || !env.logo || logo.opacity <= 0.001) return;
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, logo.opacity));
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(env.logo, logo.x, logo.y, logo.w, logo.h);
    ctx.restore();
  };

  const drawProgressBar = () => {
    const pb = cfg.progressBar;
    if (!pb || f.progress === undefined || pb.segments.length === 0) return;
    const progress = Math.max(0, Math.min(1, f.progress));
    const padX = 8 * cfg.uiBase;
    const padY = 6 * cfg.uiBase;
    const gap = 4 * cfg.uiBase;
    const barH = pb.height;
    const trackX = padX;
    const trackW = Math.max(0, W - 2 * padX);
    if (trackW <= 0 || barH <= 0) return;
    const y = pb.position === "top" ? padY : H - padY - barH;
    const r = barH / 2;
    const segs = pb.segments;
    const n = segs.length;

    let activeIdx = 0;
    let activeSx0 = trackX;
    for (let i = 0; i < n; i++) {
      const seg = segs[i];
      const sx0 = trackX + seg.start * trackW + (i > 0 ? gap / 2 : 0);
      const sx1 = trackX + seg.end * trackW - (i < n - 1 ? gap / 2 : 0);
      const sw = sx1 - sx0;
      if (progress >= seg.start) {
        activeIdx = i;
        activeSx0 = sx0;
      }
      if (sw <= 0) continue;
      const sr = Math.min(r, sw / 2, barH / 2);
      ctx.save();
      roundRect(ctx, sx0, y, sw, barH, sr);
      ctx.fillStyle = pb.trackColor;
      ctx.fill();
      const span = seg.end - seg.start;
      const segP =
        span <= 0
          ? progress >= seg.end
            ? 1
            : 0
          : Math.max(0, Math.min(1, (progress - seg.start) / span));
      if (segP > 0.001) {
        const fw = sw * segP;
        ctx.clip();
        ctx.fillStyle = pb.color;
        roundRect(ctx, sx0, y, fw, barH, Math.min(sr, fw / 2));
        ctx.fill();
      }
      ctx.restore();
    }

    const activeLabel = pb.labels ? segs[activeIdx]?.label : "";
    if (activeLabel) {
      const fs = Math.max(10, Math.round(16 * (H / 1080)));
      const lpX = fs * 0.65;
      const lpY = fs * 0.32;
      ctx.save();
      ctx.font = `600 ${fs}px ${cfg.font}`;
      ctx.textBaseline = "middle";
      ctx.textAlign = "center";
      const lw = ctx.measureText(activeLabel).width + 2 * lpX;
      const lh = fs * 1.2 + 2 * lpY;
      const lx = Math.max(trackX, Math.min(activeSx0, Math.max(trackX, trackX + trackW - lw)));
      const labelGap = Math.max(4, 6 * cfg.uiBase);
      const ly = pb.position === "top" ? y + barH + labelGap : y - lh - labelGap;
      roundRect(ctx, lx, ly, lw, lh, Math.min(lh / 2, label.radius ?? lh / 2));
      ctx.fillStyle = label.surface ?? "rgba(14,14,18,0.82)";
      ctx.fill();
      ctx.fillStyle = label.text ?? "#fff";
      ctx.fillText(activeLabel, lx + lw / 2, ly + lh / 2 + fs * 0.05);
      ctx.restore();
    }
  };

  const drawCard = () => {
    const card = f.card!;
    if (hasComposableCardFields(card)) {
      drawComposableCard(
        ctx,
        {
          bg: env.bg,
          width: W,
          height: H,
          font: cfg.font,
          accent: cfg.cardStyle?.accent ?? cfg.callouts?.color ?? "#ffb020",
          text: cfg.cardStyle?.text ?? label.text,
          radius: cfg.cardStyle?.radius,
          cardLogo: card.logo ? env.cardLogos?.[card.logo] : undefined,
        },
        card,
      );
      return;
    }
    ctx.save();
    ctx.globalAlpha = Math.min(1, card.alpha);
    if (env.bg) ctx.drawImage(env.bg, 0, 0, W, H);
    else {
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, W, H);
    }
    const ts = Math.round(H * 0.07),
      ss = Math.round(H * 0.032);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "#fff";
    ctx.font = `700 ${ts}px ${cfg.font}`;
    const titleLines = wrap(card.title, W * 0.8);
    const subLines = card.subtitle
      ? ((ctx.font = `500 ${ss}px ${cfg.font}`), wrap(card.subtitle, W * 0.7))
      : [];
    const total =
      titleLines.length * ts * 1.15 +
      (subLines.length ? ss * 0.9 + subLines.length * ss * 1.35 : 0);
    let y = H / 2 - total / 2;
    ctx.font = `700 ${ts}px ${cfg.font}`;
    for (const l of titleLines) {
      ctx.fillText(l, W / 2, y + ts * 0.575);
      y += ts * 1.15;
    }
    if (subLines.length) {
      y += ss * 0.9;
      ctx.font = `500 ${ss}px ${cfg.font}`;
      ctx.fillStyle = "rgba(255,255,255,0.78)";
      for (const l of subLines) {
        ctx.fillText(l, W / 2, y + ss * 0.675);
        y += ss * 1.35;
      }
    }
    ctx.restore();
  };

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (!(f.card && f.card.alpha >= 0.999)) {
    if (f.blur && f.blur.length > 1) {
      // Motion blur: average the scene over the shutter. Each sample is drawn over the running
      // mean with weight 1/(n+1), so the result is their average.
      const acc = env.cache.acc ?? (env.cache.acc = env.makeCanvas(W, H));
      const actx = acc.getContext("2d");
      for (let i = 0; i < f.blur.length; i++) {
        const b = f.blur[i];
        drawScene(b);
        if (b.cursor && b.cursor.visible) drawCursor(b.cursor, 1);
        actx.globalAlpha = 1 / (i + 1);
        actx.drawImage(env.canvas, 0, 0);
      }
      ctx.globalAlpha = 1;
      ctx.drawImage(acc, 0, 0);
      actx.globalAlpha = 1;
    } else {
      drawScene(f.cam);
      if (f.cursor && f.cursor.visible) {
        const trail = f.cursor.trail ?? [];
        for (const p of trail)
          drawCursor({ ...f.cursor, x: p.x, y: p.y }, 0.6 / (trail.length + 1));
      }
    }
    for (const r of f.ripples || []) {
      const p = r.p;
      const radius = (10 + 34 * p) * f.uiScale;
      ctx.beginPath();
      ctx.arc(r.x, r.y, radius, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(255,255,255,${0.85 * (1 - p)})`;
      ctx.lineWidth = 3 * f.uiScale * (1 - p * 0.6);
      ctx.stroke();
      ctx.fillStyle = `rgba(255,255,255,${0.25 * (1 - p)})`;
      ctx.fill();
    }
    if (f.touches?.length) {
      const grow = f.uiScale / cfg.uiBase;
      for (const touch of f.touches) {
        if (touch.alpha <= 0.001) continue;
        // Velocity trail showing sweep direction and momentum behind each moving finger.
        const trail = touch.trail ?? [];
        if (trail.length > 0) {
          for (let ti = 0; ti < trail.length; ti++) {
            const tp = trail[ti];
            const ratio = (ti + 1) / (trail.length + 1);
            const tr = cfg.cursor.size * 0.44 * grow * (0.45 + 0.55 * ratio);
            ctx.save();
            ctx.globalAlpha = touch.alpha * 0.34 * ratio;
            ctx.beginPath();
            ctx.arc(tp.x, tp.y, tr, 0, Math.PI * 2);
            ctx.fillStyle = "rgba(255,255,255,0.85)";
            ctx.fill();
            ctx.restore();
          }
          if (trail.length >= 1) {
            ctx.save();
            ctx.globalAlpha = touch.alpha * 0.32;
            ctx.beginPath();
            ctx.moveTo(trail[0].x, trail[0].y);
            for (let ti = 1; ti < trail.length; ti++) ctx.lineTo(trail[ti].x, trail[ti].y);
            ctx.lineTo(touch.x, touch.y);
            ctx.lineCap = "round";
            ctx.lineJoin = "round";
            ctx.lineWidth = Math.max(2, cfg.cursor.size * 0.24 * grow);
            ctx.strokeStyle = "rgba(255,255,255,0.8)";
            ctx.stroke();
            ctx.restore();
          }
        }
        // Contact ring ripple per finger.
        if (touch.ripple !== undefined && touch.ripple !== null && touch.ripple < 1) {
          const p = touch.ripple;
          const radius = (10 + 36 * p) * f.uiScale;
          ctx.save();
          ctx.globalAlpha = touch.alpha;
          ctx.beginPath();
          ctx.arc(touch.x, touch.y, radius, 0, Math.PI * 2);
          ctx.strokeStyle = `rgba(255,255,255,${0.85 * (1 - p)})`;
          ctx.lineWidth = 3 * f.uiScale * (1 - p * 0.6);
          ctx.stroke();
          ctx.fillStyle = `rgba(255,255,255,${0.22 * (1 - p)})`;
          ctx.fill();
          ctx.restore();
        }
        // Fingertip contact disc with crisp rim ring.
        const r =
          cfg.cursor.size * 0.62 * grow * (touch.pressed && cfg.cursor.clickScale ? 0.9 : 1);
        ctx.save();
        ctx.globalAlpha = touch.alpha;
        ctx.translate(touch.x, touch.y);
        ctx.shadowBlur = r * 0.35;
        ctx.shadowOffsetY = r * 0.08;
        ctx.shadowColor = "rgba(0,0,0,0.28)";
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(120,120,128,0.42)";
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
        ctx.lineWidth = Math.max(1.5, r * 0.09);
        ctx.strokeStyle = "rgba(255,255,255,0.9)";
        ctx.stroke();
        ctx.restore();
      }
    }
    const drawOverlaySprites = () => {
      const sprites = f.overlaySprites;
      if (!sprites?.length || !env.overlayImages) return;
      for (const sp of sprites) {
        const im = env.overlayImages[sp.key];
        if (!im || sp.opacity <= 0.001) continue;
        ctx.save();
        ctx.globalAlpha = Math.max(0, Math.min(1, sp.opacity));
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(im, sp.x, sp.y, sp.w, sp.h);
        ctx.restore();
      }
    };

    if (f.callouts?.length && cfg.callouts)
      drawCallouts(ctx, f.callouts, cfg.callouts, W, H, cfg.font, label);
    drawOverlaySprites();
    // Cursor on top, unclipped, so it can sit on the frame edge. Blurred frames drew theirs per sample.
    if (!(f.blur && f.blur.length > 1) && f.cursor && f.cursor.visible) drawCursor(f.cursor, 1);
    if (cfg.pip && f.pipFile && env.loadPip) drawPip(ctx, cfg.pip, env.loadPip(f.pipFile));
    const capTop = drawCaption();
    if (f.hud) drawHud(capTop);
    drawLogo();
    drawProgressBar();
  }
  if (f.card && f.card.alpha > 0.001) drawCard();
}

/**
 * One output frame, its source image loaded by `load`. In a crossfade between chapters, the frame
 * it fades from is drawn whole first and laid over this one, so the two dissolve into each other.
 */
export function drawFrame(env: DrawEnv, f: FrameInstruction, load: (file: string) => any) {
  if (!f.fade) {
    env.img = load(f.file);
    drawComposite(env, f);
    return;
  }
  const { width: W, height: H } = env.setup;
  env.img = load(f.fade.from.file);
  drawComposite(env, f.fade.from);
  const under = env.cache.fadeFrom ?? (env.cache.fadeFrom = env.makeCanvas(W, H));
  const uctx = under.getContext("2d");
  uctx.globalAlpha = 1;
  uctx.drawImage(env.canvas, 0, 0);
  env.img = load(f.file);
  drawComposite(env, f);
  const { ctx } = env;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1 - f.fade.alpha;
  ctx.drawImage(under, 0, 0);
  ctx.restore();
}
