/**
 * Device frames: the page on the screen of a generic phone or tablet, drawn with Skia paths.
 *
 * The design is our own: a rounded body with a thin rim and a bezel, a screen with concentric
 * corners, a round or pill camera cutout, side buttons, a status bar and a home indicator. Every
 * size is a fraction of the screen's short side, so one frame looks the same at 1080x1920 and in
 * a 540 px GIF. The body is drawn once per worker; each frame draws only the screen.
 */
import type { Box, DrawEnv, FrameInstruction } from "./draw.js";
import type { DeviceConfig, ScenarioConfig, ViewportConfig } from "../types.js";
import { resolveDevice, viewports } from "../config.js";

/** Where everything of a device sits in the output, in output px. */
export interface DeviceSetup {
  kind: DeviceConfig["kind"];
  color: DeviceConfig["color"];
  /** The screen's short side, the unit every other size is a fraction of. */
  unit: number;
  body: Box;
  bodyRadius: number;
  /** The rim's width, from the body's edge to the bezel. */
  rim: number;
  screen: Box;
  screenRadius: number;
  /** The page, on the screen below the status bar. */
  page: Box;
  /** The status bar's strip at the top of the screen, above or overlaid on the page. */
  status: { box: Box; fontSize: number; time: string } | null;
  /** Whether the status bar sits above the page or overlays a full-screen safe-area page. */
  statusBarMode: "above" | "overlay";
  /** Chrome icon style: iOS (default) or Android. */
  platform: "ios" | "android";
  /** Battery fill percentage, 0..100. */
  battery: number;
  /** A hole or pill on the screen, or a phone's lens in a tablet's bezel. Centred on x, y. */
  camera: { shape: "hole" | "pill" | "lens"; x: number; y: number; w: number; h: number };
  /** Side buttons, drawn behind the body so only their outer edge shows. */
  buttons: Box[];
  home: Box | null;
  shadow: { blur: number; offsetY: number; color: string } | false;
}

/**
 * Proportions, as fractions of the screen's short side. A phone has a thin rim, a narrow bezel and
 * round screen corners; a tablet a wider bezel and tighter corners, as the two kinds are made.
 */
const KINDS = {
  phone: {
    rim: 0.02,
    bezel: 0.034,
    screenRadius: 0.13,
    status: 0.12,
    font: 0.04,
    protrude: 0.008,
    home: { w: 0.34, wSide: 0.56, h: 0.012, gap: 0.02 },
  },
  tablet: {
    rim: 0.012,
    bezel: 0.05,
    screenRadius: 0.028,
    status: 0.034,
    font: 0.0165,
    protrude: 0.005,
    home: { w: 0.24, wSide: 0.24, h: 0.0065, gap: 0.011 },
  },
} as const;

/**
 * Buttons on the body standing upright, as [side, start, end] with start and end fractions of
 * that side's length. On its side, the body turns a quarter anticlockwise and the buttons with it.
 */
const BUTTONS: Record<
  DeviceConfig["kind"],
  ReadonlyArray<readonly ["left" | "right" | "top", number, number]>
> = {
  phone: [
    ["left", 0.19, 0.225],
    ["left", 0.26, 0.33],
    ["left", 0.355, 0.425],
    ["right", 0.29, 0.4],
  ],
  tablet: [
    ["top", 0.78, 0.87],
    ["right", 0.09, 0.15],
    ["right", 0.17, 0.23],
  ],
};

/**
 * The device's geometry for a page of `vw` x `vh` CSS px in a `W` x `H` output, with `pad` around
 * the body. The screen takes the page's shape plus the status bar; a page wider than tall turns
 * the device on its side.
 */
export function deviceLayout(
  look: DeviceConfig,
  W: number,
  H: number,
  pad: number,
  vw: number,
  vh: number,
  shadow: DeviceSetup["shadow"],
): DeviceSetup {
  const p = KINDS[look.kind];
  const side = vw > vh;
  const aspect = vw / vh;
  const statusBarMode = look.statusBarMode ?? "above";
  const platform = look.platform ?? "ios";
  const battery = look.battery ?? 80;
  // A phone on its side hides its status bar, as phones do in landscape.
  const hasStatus = look.statusBar && !(look.kind === "phone" && side);
  const strip = hasStatus ? p.status : 0;
  // In "above" mode the status bar reserves its own strip; in "overlay" mode the page fills the
  // entire screen so CSS env(safe-area-inset-*) clears the overlaid chrome.
  const reserve = statusBarMode === "overlay" ? 0 : strip;
  // The screen and page at a short side of 1.
  const page = side ? { w: (1 - reserve) * aspect, h: 1 - reserve } : { w: 1, h: 1 / aspect };
  const screen = { w: page.w, h: page.h + reserve };
  const edge = p.rim + p.bezel;
  const bw = screen.w + 2 * edge,
    bh = screen.h + 2 * edge;
  const k = Math.max(
    1e-6,
    Math.min((W - 2 * pad) / (bw + 2 * p.protrude), (H - 2 * pad) / (bh + 2 * p.protrude)),
  );

  const body = { x: (W - bw * k) / 2, y: (H - bh * k) / 2, w: bw * k, h: bh * k };
  const scr = { x: body.x + edge * k, y: body.y + edge * k, w: screen.w * k, h: screen.h * k };
  const screenRadius = p.screenRadius * k;

  // The camera, placed as on the upright device (u across, v down from the screen's top), then
  // turned with the body: upright top becomes the left edge.
  const upright = (u: number, v: number) =>
    side ? { x: scr.x + v * k, y: scr.y + (1 - u) * k } : { x: scr.x + u * k, y: scr.y + v * k };
  let camera: DeviceSetup["camera"];
  if (look.kind === "tablet") {
    const d = 0.014 * k;
    camera = { shape: "lens", ...upright(0.5, -p.bezel / 2), w: d, h: d };
  } else if (look.camera === "pill") {
    const w = 0.25 * k,
      h = 0.072 * k;
    camera = {
      shape: "pill",
      ...upright(0.5, strip ? strip / 2 : 0.014 + 0.036),
      w: side ? h : w,
      h: side ? w : h,
    };
  } else {
    const d = 0.032 * k;
    camera = { shape: "hole", ...upright(0.5, strip ? strip / 2 : 0.045), w: d, h: d };
  }

  // Buttons on the upright body, then turned: (u, v) -> (v, width - u).
  const uprightW = side ? bh : bw,
    uprightH = side ? bw : bh;
  const out = p.protrude,
    depth = 3 * p.protrude;
  const buttons = BUTTONS[look.kind].map(([at, a, b]) => {
    const box =
      at === "top"
        ? { u: a * uprightW, v: -out, du: (b - a) * uprightW, dv: depth }
        : {
            u: at === "left" ? -out : uprightW + out - depth,
            v: a * uprightH,
            du: depth,
            dv: (b - a) * uprightH,
          };
    const turned = side
      ? { x: box.v, y: uprightW - box.u - box.du, w: box.dv, h: box.du }
      : { x: box.u, y: box.v, w: box.du, h: box.dv };
    return { x: body.x + turned.x * k, y: body.y + turned.y * k, w: turned.w * k, h: turned.h * k };
  });

  const hw = (side ? p.home.wSide : p.home.w) * k,
    hh = p.home.h * k;
  const home = look.homeIndicator
    ? { x: scr.x + (scr.w - hw) / 2, y: scr.y + scr.h - p.home.gap * k - hh, w: hw, h: hh }
    : null;

  return {
    kind: look.kind,
    color: look.color,
    unit: k,
    body,
    bodyRadius: screenRadius + edge * k,
    rim: p.rim * k,
    screen: scr,
    screenRadius,
    page: { x: scr.x, y: scr.y + reserve * k, w: page.w * k, h: page.h * k },
    status: strip
      ? {
          box: { x: scr.x, y: scr.y, w: scr.w, h: strip * k },
          fontSize: p.font * k,
          time: look.time,
        }
      : null,
    statusBarMode,
    platform,
    battery,
    camera,
    buttons,
    home,
    shadow,
  };
}

/** A take's short side above which it is a desktop page, not this device's: in CSS px. */
const DESKTOP_SHORT_SIDE = { phone: 600, tablet: 1100 } as const;

/**
 * A note when a device frames a take recorded at a desktop size: it renders, but the device shows
 * a shrunken desktop layout with text too small to read. Or when a fill crop leaves the device out.
 */
export function deviceWarning(
  cfg: ScenarioConfig,
  viewport: Pick<ViewportConfig, "width" | "height">,
): string | undefined {
  if (cfg.frame.device && cfg.frame.fit === "fill") {
    return `frame.fit "fill" crops the page edge to edge, so frame.device is not drawn. --preset phone puts a phone take on a phone's screen at 9:16.`;
  }
  const look = resolveDevice(cfg.frame);
  if (!look) return undefined;
  const { width: vw, height: vh } = viewport;
  if (Math.min(vw, vh) <= DESKTOP_SHORT_SIDE[look.kind]) return undefined;
  const v = viewports[look.kind];
  return (
    `frame.device "${look.kind}" frames a take recorded at ${vw}x${vh}, a desktop-sized page, so its screen shows the desktop layout shrunk. ` +
    `Record the take with --viewport ${look.kind} (${v.width}x${v.height} at ${v.deviceScaleFactor}x, mobile, touch) so the page lays itself out for a ${look.kind}.`
  );
}

/** The colours of each body. Light is a silver rim with a white bezel; dark a graphite rim with a black one. */
const BODY = {
  dark: {
    rim: ["#4a4b52", "#2a2b30", "#1d1e22", "#2f3035"],
    button: ["#3d3e44", "#222327"],
    bezel: "#050506",
    mask: "#050506",
    edge: "rgba(0,0,0,0.55)",
    shine: ["rgba(255,255,255,0.34)", "rgba(255,255,255,0.05)"],
    lens: "#11131a",
  },
  light: {
    rim: ["#fbfbfc", "#dcdde2", "#c9cad0", "#e4e5e9"],
    button: ["#e6e7eb", "#b9bac1"],
    bezel: "#f7f7f8",
    mask: "#17181b",
    edge: "rgba(0,0,0,0.22)",
    shine: ["rgba(255,255,255,0.95)", "rgba(255,255,255,0.25)"],
    lens: "#2a2d35",
  },
} as const;

/** A rounded rectangle with circular corners, as a path on `c`. */
function rounded(c: any, b: Box, r: number) {
  const rr = Math.max(0, Math.min(r, b.w / 2, b.h / 2));
  c.beginPath();
  c.moveTo(b.x + rr, b.y);
  c.arcTo(b.x + b.w, b.y, b.x + b.w, b.y + b.h, rr);
  c.arcTo(b.x + b.w, b.y + b.h, b.x, b.y + b.h, rr);
  c.arcTo(b.x, b.y + b.h, b.x, b.y, rr);
  c.arcTo(b.x, b.y, b.x + b.w, b.y, rr);
  c.closePath();
}

const inset = (b: Box, d: number): Box => ({
  x: b.x + d,
  y: b.y + d,
  w: b.w - 2 * d,
  h: b.h - 2 * d,
});

/** The background and the body, which stay still for the whole take, drawn once. */
function bodyLayer(env: DrawEnv, d: DeviceSetup) {
  const { width: W, height: H } = env.setup;
  const layer = env.makeCanvas(W, H);
  const c = layer.getContext("2d");
  const col = BODY[d.color];
  const u = d.unit;
  if (env.bg) c.drawImage(env.bg, 0, 0, W, H);

  // Two shadows: the frame's soft one, and a tight contact shadow that seats the body on the background.
  if (d.shadow) {
    c.save();
    c.shadowBlur = d.shadow.blur;
    c.shadowOffsetY = d.shadow.offsetY;
    c.shadowColor = d.shadow.color;
    c.fillStyle = "#000";
    rounded(c, d.body, d.bodyRadius);
    c.fill();
    c.restore();
  }
  c.save();
  c.shadowBlur = 0.025 * u;
  c.shadowOffsetY = 0.008 * u;
  c.shadowColor = "rgba(0,0,0,0.35)";
  c.fillStyle = "#000";
  rounded(c, d.body, d.bodyRadius);
  c.fill();
  c.restore();

  // Buttons first, so the body covers all but their outer edge.
  for (const b of d.buttons) {
    const g =
      b.w < b.h
        ? c.createLinearGradient(b.x, 0, b.x + b.w, 0)
        : c.createLinearGradient(0, b.y, 0, b.y + b.h);
    const outward =
      b.x + b.w / 2 < d.body.x + d.body.w / 2 && b.w < b.h
        ? [col.button[0], col.button[1]]
        : [col.button[1], col.button[0]];
    g.addColorStop(0, outward[0]);
    g.addColorStop(1, outward[1]);
    c.fillStyle = g;
    rounded(c, b, Math.min(b.w, b.h) / 2);
    c.fill();
    c.lineWidth = Math.max(0.75, 0.002 * u);
    c.strokeStyle = col.edge;
    c.stroke();
  }

  // The rim, lit from above.
  const rim = c.createLinearGradient(0, d.body.y, 0, d.body.y + d.body.h);
  col.rim.forEach((stop, i) => rim.addColorStop(i / (col.rim.length - 1), stop));
  c.fillStyle = rim;
  rounded(c, d.body, d.bodyRadius);
  c.fill();
  // A hairline at the outer edge keeps the body apart from a background of its own colour.
  c.lineWidth = Math.max(1, 0.0025 * u);
  c.strokeStyle = col.edge;
  c.stroke();
  // A highlight along the rim's inner half, brighter at the top: the edge catches the light.
  const shine = c.createLinearGradient(0, d.body.y, 0, d.body.y + d.body.h);
  shine.addColorStop(0, col.shine[0]);
  shine.addColorStop(0.5, col.shine[1]);
  shine.addColorStop(1, col.shine[0].replace(/[\d.]+\)$/, "0.12)"));
  c.lineWidth = Math.max(1, 0.004 * u);
  c.strokeStyle = shine;
  rounded(c, inset(d.body, d.rim * 0.4), d.bodyRadius - d.rim * 0.4);
  c.stroke();

  // The bezel, a pane of glass from the rim to the screen.
  const bezel = inset(d.body, d.rim);
  c.fillStyle = col.bezel;
  rounded(c, bezel, d.bodyRadius - d.rim);
  c.fill();
  c.lineWidth = Math.max(1, 0.002 * u);
  c.strokeStyle = d.color === "dark" ? "rgba(255,255,255,0.07)" : "rgba(0,0,0,0.08)";
  c.stroke();
  // The glass catches a faint sheen across its upper half.
  const sheen = c.createLinearGradient(
    bezel.x,
    bezel.y,
    bezel.x + bezel.w * 0.6,
    bezel.y + bezel.h * 0.6,
  );
  sheen.addColorStop(0, d.color === "dark" ? "rgba(255,255,255,0.05)" : "rgba(255,255,255,0.5)");
  sheen.addColorStop(1, "rgba(255,255,255,0)");
  c.fillStyle = sheen;
  rounded(c, bezel, d.bodyRadius - d.rim);
  c.fill();

  // The display's black border, which a white bezel shows as a thin dark line around the page.
  const mask = 0.008 * u;
  c.fillStyle = col.mask;
  rounded(c, inset(d.screen, -mask), d.screenRadius + mask);
  c.fill();
  c.fillStyle = "#000";
  rounded(c, d.screen, d.screenRadius);
  c.fill();
  return layer;
}

/** Most of a row of colours: the commonest colour, so a logo in a header doesn't tint the bar. */
function commonest(data: Uint8ClampedArray | Uint8Array): [number, number, number] {
  const buckets = new Map<number, { n: number; r: number; g: number; b: number }>();
  for (let i = 0; i < data.length; i += 4) {
    const key = ((data[i] >> 4) << 8) | ((data[i + 1] >> 4) << 4) | (data[i + 2] >> 4);
    const e = buckets.get(key) ?? { n: 0, r: 0, g: 0, b: 0 };
    e.n++;
    e.r += data[i];
    e.g += data[i + 1];
    e.b += data[i + 2];
    buckets.set(key, e);
  }
  let best = { n: 0, r: 0, g: 0, b: 0 };
  for (const e of buckets.values()) if (e.n > best.n) best = e;
  return best.n ? [best.r / best.n, best.g / best.n, best.b / best.n] : [255, 255, 255];
}

const luminance = ([r, g, b]: [number, number, number]) =>
  (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

/**
 * The colour of the page's top edge in a source frame, for the status bar to take on, as a phone's
 * does over an app. Read once per source frame, from the page as captured, so a zoom never changes it.
 */
function topColour(env: DrawEnv, img: any, file: string): [number, number, number] {
  const cache: Map<string, [number, number, number]> = (env.cache.deviceTints ??= new Map());
  const hit = cache.get(file);
  if (hit) return hit;
  const probe = (env.cache.deviceProbe ??= env.makeCanvas(32, 1));
  const pc = probe.getContext("2d");
  pc.imageSmoothingEnabled = true;
  pc.imageSmoothingQuality = "high";
  pc.drawImage(img, 0, 0, img.width, Math.max(1, Math.round(img.height * 0.002)), 0, 0, 32, 1);
  const colour = commonest(pc.getImageData(0, 0, 32, 1).data);
  if (cache.size > 64) cache.clear();
  cache.set(file, colour);
  return colour;
}

/** Time on the left; platform-appropriate signal, wifi and battery glyphs on the right. */
function drawStatusBar(c: any, d: DeviceSetup, ink: string, font: string) {
  const { box, fontSize: fs, time } = d.status!;
  const cy = box.y + box.h / 2;
  // Far enough in that nothing touches the screen's rounded corner.
  const margin = d.kind === "phone" ? fs * 1.9 : fs * 1.5;
  const charge = Math.max(0, Math.min(1, d.battery / 100));
  c.save();
  c.fillStyle = ink;
  c.strokeStyle = ink;
  c.font = `600 ${fs}px ${font}`;
  c.textBaseline = "middle";
  c.textAlign = "left";
  c.fillText(time, box.x + margin, cy + fs * 0.04);

  if (d.platform === "android") {
    // Android vertical battery pill with top cap.
    const bw = fs * 0.62,
      bh = fs * 0.9;
    const bx = box.x + box.w - margin - bw;
    const by = cy - bh / 2 + fs * 0.05;
    c.globalAlpha = 0.35;
    rounded(c, { x: bx, y: by, w: bw, h: bh }, fs * 0.12);
    c.fill();
    rounded(c, { x: bx + bw * 0.25, y: by - fs * 0.12, w: bw * 0.5, h: fs * 0.12 }, fs * 0.04);
    c.fill();
    c.globalAlpha = 1;
    const fillH = bh * charge;
    rounded(c, { x: bx, y: by + (bh - fillH), w: bw, h: fillH }, fs * 0.1);
    c.fill();

    // Android cellular signal triangle (right-aligned filled wedge).
    const sigRight = bx - fs * 0.45;
    const sigSize = fs * 0.85;
    const sigBottom = cy + sigSize / 2;
    c.beginPath();
    c.moveTo(sigRight - sigSize, sigBottom);
    c.lineTo(sigRight, sigBottom);
    c.lineTo(sigRight, sigBottom - sigSize);
    c.closePath();
    c.fill();

    // Android Wi-Fi wedge fan.
    const wx = sigRight - sigSize - fs * 0.72;
    const wy = cy + fs * 0.38;
    c.beginPath();
    c.moveTo(wx, wy);
    c.arc(wx, wy, fs * 0.88, -Math.PI * 0.74, -Math.PI * 0.26);
    c.closePath();
    c.fill();
    c.restore();
    return;
  }

  // iOS battery, right-aligned: an outline, its charge, and the terminal.
  const bw = fs * 1.5,
    bh = fs * 0.72;
  const bx = box.x + box.w - margin - bw - fs * 0.1,
    by = cy - bh / 2;
  c.globalAlpha = 0.4;
  c.lineWidth = fs * 0.075;
  rounded(c, { x: bx, y: by, w: bw, h: bh }, fs * 0.2);
  c.stroke();
  rounded(c, { x: bx + bw + fs * 0.05, y: cy - fs * 0.13, w: fs * 0.08, h: fs * 0.26 }, fs * 0.04);
  c.fill();
  c.globalAlpha = 1;
  rounded(
    c,
    { x: bx + fs * 0.12, y: by + fs * 0.12, w: (bw - fs * 0.24) * charge, h: bh - fs * 0.24 },
    fs * 0.1,
  );
  c.fill();

  // Wifi: two arcs and a dot, fanning upward.
  const wx = bx - fs * 0.45 - fs * 0.55,
    wy = cy + fs * 0.34;
  c.lineWidth = fs * 0.15;
  c.lineCap = "round";
  for (const r of [fs * 0.62, fs * 0.38]) {
    c.beginPath();
    c.arc(wx, wy, r, -Math.PI * 0.74, -Math.PI * 0.26);
    c.stroke();
  }
  c.beginPath();
  c.arc(wx, wy - fs * 0.04, fs * 0.1, 0, Math.PI * 2);
  c.fill();

  // Signal: four bars, rising.
  const barW = fs * 0.18,
    gap = fs * 0.09;
  let sx = wx - fs * 0.6 - fs * 0.4 - 4 * barW - 3 * gap;
  for (let i = 0; i < 4; i++) {
    const h = fs * (0.3 + i * 0.15);
    rounded(c, { x: sx, y: cy + fs * 0.36 - h, w: barW, h }, fs * 0.05);
    c.fill();
    sx += barW + gap;
  }
  c.restore();
}

function drawCamera(c: any, d: DeviceSetup) {
  const cam = d.camera;
  const col = BODY[d.color];
  c.save();
  if (cam.shape === "pill") {
    c.fillStyle = "#000";
    rounded(
      c,
      { x: cam.x - cam.w / 2, y: cam.y - cam.h / 2, w: cam.w, h: cam.h },
      Math.min(cam.w, cam.h) / 2,
    );
    c.fill();
  } else if (cam.shape === "hole") {
    c.fillStyle = "#000";
    c.beginPath();
    c.arc(cam.x, cam.y, cam.w / 2, 0, Math.PI * 2);
    c.fill();
  }
  // The lens: a dark disc with a faint blue glint, inside the cutout or in the bezel.
  const lx = cam.shape === "pill" ? (cam.w > cam.h ? cam.x + cam.w / 2 - cam.h / 2 : cam.x) : cam.x;
  const ly = cam.shape === "pill" && cam.w <= cam.h ? cam.y - cam.h / 2 + cam.w / 2 : cam.y;
  const lr = (cam.shape === "lens" ? cam.w : Math.min(cam.w, cam.h)) * 0.32;
  const g = c.createRadialGradient(lx - lr * 0.3, ly - lr * 0.3, 0, lx, ly, lr);
  g.addColorStop(0, "#2b3550");
  g.addColorStop(0.6, col.lens);
  g.addColorStop(1, "#050608");
  c.fillStyle = g;
  c.beginPath();
  c.arc(lx, ly, cam.shape === "lens" ? cam.w / 2 : lr, 0, Math.PI * 2);
  c.fill();
  c.fillStyle = "rgba(160,180,255,0.35)";
  c.beginPath();
  c.arc(lx - lr * 0.35, ly - lr * 0.35, lr * 0.22, 0, Math.PI * 2);
  c.fill();
  c.restore();
}

/**
 * The background, the device, and the screen for one frame. `drawPage` draws the page with the
 * camera's transform, clipped to the page's box on the screen; the body stays where it is.
 */
export function drawDevice(
  env: DrawEnv,
  f: FrameInstruction,
  d: DeviceSetup,
  drawPage: () => void,
) {
  const { ctx } = env;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage((env.cache.deviceBody ??= bodyLayer(env, d)), 0, 0);

  ctx.save();
  rounded(ctx, d.screen, d.screenRadius);
  ctx.clip();
  let ink = "#000";
  if (d.status && env.img) {
    const colour = topColour(env, env.img, f.file);
    if (d.statusBarMode !== "overlay") {
      ctx.fillStyle = `rgb(${colour.map(Math.round).join(",")})`;
      ctx.fillRect(d.status.box.x, d.status.box.y, d.status.box.w, d.status.box.h + 1);
    }
    ink = luminance(colour) > 0.55 ? "#0b0b0d" : "#ffffff";
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(d.page.x, d.page.y, d.page.w, d.page.h);
  ctx.clip();
  drawPage();
  ctx.restore();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (d.status) drawStatusBar(ctx, d, ink, env.setup.font);
  if (d.home) {
    // Dark over a light page and light over a dark one, read from what was just drawn under it.
    const h = d.home;
    const px = ctx.getImageData(
      Math.round(h.x),
      Math.max(0, Math.round(h.y - h.h)),
      Math.max(1, Math.round(h.w)),
      Math.max(1, Math.round(h.h * 3)),
    ).data;
    const light = luminance(commonest(px)) > 0.5;
    ctx.fillStyle = light ? "rgba(0,0,0,0.78)" : "rgba(255,255,255,0.82)";
    rounded(ctx, h, h.h / 2);
    ctx.fill();
  }
  ctx.restore();

  drawCamera(ctx, d);
  // A stroke of bezel along the screen's edge hides the clip's half-covered pixels at the corners.
  ctx.lineWidth = Math.max(1, 0.003 * d.unit);
  ctx.strokeStyle = BODY[d.color].mask;
  rounded(
    ctx,
    inset(d.screen, -ctx.lineWidth / 2 + 0.25),
    d.screenRadius + ctx.lineWidth / 2 - 0.25,
  );
  ctx.stroke();
}
