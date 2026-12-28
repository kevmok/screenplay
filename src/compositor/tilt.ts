import { clamp, lerp } from "../motion.js";
import type { Point, ScenarioConfig } from "../types.js";
import type { FrameInstruction } from "./draw.js";

/** Pitch and yaw in radians about the centre of the output, with positive Z away from the viewer. */
export interface Tilt {
  rx: number;
  ry: number;
  perspective: number;
}

/** Rotate an output-space anchor with the page. The cursor and labels themselves stay upright. */
function projector({ rx, ry, perspective }: Tilt, w: number, h: number) {
  const sx = Math.sin(rx),
    cx = Math.cos(rx);
  const sy = Math.sin(ry),
    cy = Math.cos(ry);
  return (p: Point) => {
    const x = p.x - w / 2,
      y = p.y - h / 2;
    const z = -sy * x + cy * sx * y;
    const k = perspective / Math.max(0.001, perspective + z);
    return { x: w / 2 + (cy * x + sy * sx * y) * k, y: h / 2 + cx * y * k };
  };
}

/** Use the actual clamped camera path, including cursor following and the fill crop. */
export function addTilt(
  frames: FrameInstruction[],
  cuts: boolean[],
  { width: w, height: h, fps, motionBlur }: ScenarioConfig["output"],
  { maxDeg, perspective }: { maxDeg: number; perspective: number },
) {
  const limit = (maxDeg * Math.PI) / 180;
  if (!limit) return;
  // A centred difference in screens per second. Ignore jumps at cuts and damp fast pans
  // to at most a small fraction of the angle, with no lingering motion on a still frame.
  const lean = frames.map(({ cam }, i) => {
    const a = cuts[i] ? cam : (frames[i - 1]?.cam ?? cam);
    const b = cuts[i + 1] ? cam : (frames[i + 1]?.cam ?? cam);
    return {
      x: 0.16 * Math.tanh(((b.px - a.px) * fps) / (2 * w)),
      y: 0.16 * Math.tanh(((b.py - a.py) * fps) / (2 * h)),
    };
  });
  const pose = (cam: FrameInstruction["cam"], i: number, offset: number) => {
    const a = lean[i],
      b = lean[i + Math.sign(offset)] ?? a;
    const zoom = cam.scale <= 1.001 ? 0 : Math.min(1, cam.scale - 1);
    const x = zoom * ((2 * cam.px) / w - 1) + lerp(a.x, b.x, Math.abs(offset));
    const y = zoom * ((2 * cam.py) / h - 1) + lerp(a.y, b.y, Math.abs(offset));
    const magnitude = Math.hypot(x, y);
    if (magnitude < 1e-6) return;
    const k = limit / Math.max(1, magnitude);
    cam.tilt = { rx: -y * k, ry: x * k, perspective };
    return projector(cam.tilt, w, h);
  };
  const shutter = clamp(motionBlur.shutter, 0, 1);
  frames.forEach((f, i) => {
    f.blur?.forEach((sample, j, samples) => {
      const offset = samples.length === 1 ? 0 : shutter * (j / (samples.length - 1) - 0.5);
      const project = pose(sample, i, offset);
      if (project && sample.cursor) sample.cursor = { ...sample.cursor, ...project(sample.cursor) };
    });
    const project = pose(f.cam, i, 0);
    if (!project) return;
    if (f.cursor) {
      Object.assign(f.cursor, project(f.cursor));
      if (f.cursor.trail) f.cursor.trail = f.cursor.trail.map(project);
    }
    for (const r of f.ripples) Object.assign(r, project(r));
    for (const touch of f.touches ?? []) {
      Object.assign(touch, project(touch));
      if (touch.trail) touch.trail = touch.trail.map(project);
    }
    for (const box of f.callouts ?? []) {
      const corners = [box.x, box.x + box.w].flatMap((x) =>
        [box.y, box.y + box.h].map((y) => project({ x, y })),
      );
      const xs = corners.map((p) => p.x),
        ys = corners.map((p) => p.y);
      box.x = Math.min(...xs);
      box.y = Math.min(...ys);
      box.w = Math.max(...xs) - box.x;
      box.h = Math.max(...ys) - box.y;
    }
  });
}
