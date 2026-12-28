import type { SKRSContext2D } from "@napi-rs/canvas";
import { clamp, lerp } from "../motion.js";
import type { Rect } from "../types.js";
import type { CausalLinkDraw } from "./reactive.js";

export interface WindowPose {
  content: Rect;
  viewport: { width: number; height: number };
  opacity: number;
  color: string;
}

function anchor({ content, viewport }: WindowPose, rect: Rect | undefined, fallback: number) {
  const u = rect ? (rect.x + rect.width / 2) / viewport.width : fallback;
  const v = rect ? (rect.y + rect.height / 2) / viewport.height : 0.5;
  return {
    x: content.x + clamp(u, 0, 1) * content.width,
    y: content.y + clamp(v, 0, 1) * content.height,
  };
}

/** Draw after all card clips have been restored. The pulse and arrowhead use the same
 * quadratic as the stroke, including while a layout transition moves either endpoint. */
export function drawCausalLink(
  ctx: SKRSContext2D,
  link: CausalLinkDraw,
  windows: Map<string, WindowPose>,
  t: number,
  font: string,
) {
  const from = windows.get(link.from),
    to = windows.get(link.to);
  if (!from || !to || t <= link.start || t >= link.end) return;
  const a = anchor(from, link.fromRect, 0.78),
    b = anchor(to, link.toRect, 0.22);
  const p = (t - link.start) / (link.end - link.start);
  const unit = clamp(ctx.canvas.height / 540, 0.75, 3);
  const cx = (a.x + b.x) / 2;
  const cy = Math.max(0, (a.y + b.y) / 2 - Math.min(82 * unit, Math.abs(a.x - b.x) * 0.35));
  const point = (u: number) => ({
    x: lerp(a.x, b.x, u),
    y: lerp(lerp(a.y, cy, u), lerp(cy, b.y, u), u),
  });
  ctx.save();
  ctx.globalAlpha = Math.min(from.opacity, to.opacity, 1, p * 7, (1 - p) * 6);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.quadraticCurveTo(cx, cy, b.x, b.y);
  const angle = Math.atan2(b.y - cy, b.x - cx);
  for (const sign of [-1, 1]) {
    const theta = angle + sign * 0.52;
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(b.x - 8 * unit * Math.cos(theta), b.y - 8 * unit * Math.sin(theta));
  }
  ctx.strokeStyle = "rgba(14,19,36,0.45)";
  ctx.lineWidth = 4 * unit;
  ctx.stroke();
  ctx.strokeStyle = "rgba(245,249,255,0.95)";
  ctx.lineWidth = 1.7 * unit;
  ctx.stroke();

  const dot = point(clamp((p - 0.12) / 0.75, 0, 1));
  ctx.shadowBlur = 11 * unit;
  ctx.shadowColor = from.color;
  ctx.fillStyle = "#fff";
  ctx.beginPath();
  ctx.arc(dot.x, dot.y, 4.5 * unit, 0, 2 * Math.PI);
  ctx.fill();
  ctx.strokeStyle = from.color;
  ctx.stroke();
  if (link.badge) {
    const size = 13 * unit;
    const mid = point(0.5);
    ctx.font = `600 ${size}px ${font}`;
    const w = Math.min(ctx.measureText(link.badge).width + size * 1.6, ctx.canvas.width * 0.45);
    const h = 1.9 * size;
    const x = clamp(mid.x - w / 2, 2, ctx.canvas.width - w - 2);
    const y = clamp(mid.y - h - size * 0.8, 2, ctx.canvas.height - h - 2);
    ctx.shadowColor = "rgba(0,0,0,0.25)";
    ctx.fillStyle = "rgba(22,27,46,0.94)";
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, h / 2);
    ctx.fill();
    ctx.shadowColor = "transparent";
    ctx.fillStyle = "#fff";
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    ctx.fillText(link.badge, x + w / 2, y + h / 2, Math.max(1, w - size));
  }
  ctx.restore();
}
