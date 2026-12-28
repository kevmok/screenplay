/**
 * Subject-aware multi-aspect reflow and social platform safe-zone math.
 * Solves per-frame crop bounds for narrow outputs (`9:16`, `1:1`, `4:5`) using recorded DOM
 * bounding boxes (`layout.jsonl`) and camera target rects: tracks the active element when it
 * fits cleanly, or falls back to a branded `contain-branded` layout when a wide dialog or table
 * would be sliced off by a narrow crop.
 */
import type { Box } from "../compositor/draw.js";
import { snapshotAt, type LayoutLog } from "../layout-log.js";
import { clamp } from "../motion.js";
import type {
  PageBox,
  Point,
  RecordedEvent,
  ReflowMode,
  SafeZoneName,
  ScenarioConfig,
} from "../types.js";

export interface SafeZoneInsets {
  /** Fraction of output height reserved at top (0..0.45). */
  top: number;
  /** Fraction of output width reserved on right (0..0.45). */
  right: number;
  /** Fraction of output height reserved at bottom (0..0.45). */
  bottom: number;
  /** Fraction of output width reserved on left (0..0.45). */
  left: number;
}

/** Platform UI overlay insets for vertical and feed placements. */
export const SAFE_ZONE_INSETS: Record<SafeZoneName, SafeZoneInsets> = {
  none: { top: 0, right: 0, bottom: 0, left: 0 },
  reels: { top: 0.14, right: 0.14, bottom: 0.2, left: 0.05 },
  shorts: { top: 0.12, right: 0.15, bottom: 0.22, left: 0.05 },
  tiktok: { top: 0.12, right: 0.16, bottom: 0.22, left: 0.05 },
  linkedin: { top: 0.08, right: 0.06, bottom: 0.16, left: 0.06 },
};

export interface SafeZoneRect extends Box {
  zone: SafeZoneName;
  insets: SafeZoneInsets;
}

/** Pixel rectangle cleared of social platform UI overlays. */
export function safeZoneRect(
  outputWidth: number,
  outputHeight: number,
  zone: SafeZoneName = "none",
): SafeZoneRect {
  const insets = SAFE_ZONE_INSETS[zone] ?? SAFE_ZONE_INSETS.none;
  const x = Math.round(outputWidth * insets.left);
  const y = Math.round(outputHeight * insets.top);
  const w = Math.max(1, Math.round(outputWidth * (1 - insets.left - insets.right)));
  const h = Math.max(1, Math.round(outputHeight * (1 - insets.top - insets.bottom)));
  return { x, y, w, h, zone, insets };
}

/** Adjust a caption's edge offset (fraction of output height) so it clears the active safe zone. */
export function safeZoneCaptionOffset(
  zone: SafeZoneName | undefined,
  position: "top" | "bottom",
  requestedOffset: number,
): number {
  if (!zone || zone === "none") return requestedOffset;
  const insets = SAFE_ZONE_INSETS[zone];
  const minOffset = (position === "top" ? insets.top : insets.bottom) + 0.02;
  return Math.max(requestedOffset, minOffset);
}

/** Return whether a rectangle fits completely inside another rectangle (within `tolerance` px). */
export function isInsideRect(inner: Box, outer: Box, tolerance = 1): boolean {
  return (
    inner.x >= outer.x - tolerance &&
    inner.y >= outer.y - tolerance &&
    inner.x + inner.w <= outer.x + outer.w + tolerance &&
    inner.y + inner.h <= outer.y + outer.h + tolerance
  );
}

/** Compute the contained card box inside the safe zone with optional window title bar. */
export function containBrandedLayout(
  outputWidth: number,
  outputHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  padding: number,
  zone: SafeZoneName = "none",
  barHeight = 0,
): { content: Box; window: Box; safe: SafeZoneRect } {
  const safe = safeZoneRect(outputWidth, outputHeight, zone);
  const maxPadX = Math.max(0, Math.min(padding, (safe.w - 32) / 2));
  const maxPadY = Math.max(0, Math.min(padding, (safe.h - barHeight - 32) / 2));
  const availW = Math.max(1, safe.w - 2 * maxPadX);
  const availH = Math.max(1, safe.h - 2 * maxPadY);
  const aspect = viewportWidth / Math.max(1, viewportHeight);
  let cw = availW;
  let ch = availW / aspect;
  if (ch + barHeight > availH) {
    ch = Math.max(1, availH - barHeight);
    cw = ch * aspect;
  }
  const wx = safe.x + (safe.w - cw) / 2;
  const wy = safe.y + (safe.h - ch - barHeight) / 2;
  return {
    content: { x: wx, y: wy + barHeight, w: cw, h: ch },
    window: { x: wx, y: wy, w: cw, h: ch + barHeight },
    safe,
  };
}

/** Fraction of crop width a subject may occupy before falling back to `contain-branded`. */
export const REFLOW_WIDE_THRESHOLD = 0.92;

/**
 * Find the active DOM subject box at `tSrc` (in viewport CSS px), checking explicit camera
 * target rects, spotlights/callouts, recent click/type events, and `layout.jsonl` snapshots.
 */
export function findActiveSubjectBox(
  events: readonly RecordedEvent[],
  layoutLog: LayoutLog | null,
  tSrc: number,
  cursor?: Point,
  framedRect?: PageBox | null,
): PageBox | null {
  if (framedRect && framedRect.width > 0 && framedRect.height > 0) return framedRect;

  // Prefer the most recent active spotlight covering tSrc.
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.t > tSrc) continue;
    if (ev.type === "spotlight") {
      return ev.rect;
    }
    if (ev.type === "zoom" && ev.target.scale > 1.01) {
      const vw = layoutLog?.viewport.width ?? 1920;
      const vh = layoutLog?.viewport.height ?? 1080;
      const w = vw / ev.target.scale;
      const h = vh / ev.target.scale;
      return {
        x: clamp(ev.target.cx - w / 2, 0, Math.max(0, vw - w)),
        y: clamp(ev.target.cy - h / 2, 0, Math.max(0, vh - h)),
        width: w,
        height: h,
      };
    }
  }

  // Next, inspect layout.jsonl snapshot at tSrc for dialogs/tables or the element under the cursor.
  if (!layoutLog) return null;
  const snap = snapshotAt(layoutLog, tSrc);
  if (!snap || !snap.elements.length) return null;

  // Open dialogs or wide tables take priority so auto-reflow never slices them off.
  const modal = snap.elements.find((el) => el.role === "dialog" || el.role === "alertdialog");
  if (modal) return modal.box;

  if (cursor) {
    // Pick the smallest element containing the cursor so we track the focused control, not <main>.
    let best: PageBox | null = null;
    let bestArea = Infinity;
    for (const el of snap.elements) {
      const b = el.ink ?? el.box;
      if (
        cursor.x >= b.x &&
        cursor.x <= b.x + b.width &&
        cursor.y >= b.y &&
        cursor.y <= b.y + b.height
      ) {
        const area = b.width * b.height;
        if (area > 0 && area < bestArea) {
          best = b;
          bestArea = area;
        }
      }
    }
    if (best) return best;
  }

  return null;
}

export interface ReflowFrameInput {
  mode: ReflowMode;
  safeZone: SafeZoneName;
  outputWidth: number;
  outputHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  /** Contained page box inside the safe zone (at camera scale 1). */
  content: Box;
  /** Target element box in viewport CSS px, if known. */
  subjectBox: PageBox | null;
  /** Active cursor or camera focus point in viewport CSS px. */
  focusPoint: Point;
  /** True when an explicit camera zoom is framing its target. */
  framed?: boolean;
  /** Extra zoom multiplier from camera plan (>= 1). */
  cameraScale?: number;
}

export interface ReflowFrameSolution {
  /** Which layout mode was selected for this frame. */
  activeMode: "track-element" | "contain-branded";
  /** Why `contain-branded` was chosen (useful for diagnostics and tests). */
  reason?: "forced" | "subject-wider-than-crop" | "subject-taller-than-crop";
  /** Composition-space camera center and scale. */
  cam: { px: number; py: number; scale: number };
  /** Visible crop rectangle in viewport CSS px. */
  cropInViewport: PageBox;
  /** Safe-zone rect in output px. */
  safeZone: SafeZoneRect;
}

function clampCenter(c: number, vis: number, lo: number, size: number): number {
  if (vis >= size) return lo + size / 2;
  return clamp(c, lo + vis / 2, lo + size - vis / 2);
}

/**
 * Solve the camera crop or branded contain layout for a single output frame.
 * Works in the unified composition coordinate system where `scale = 1` shows the entire
 * `content` box centered inside `safeZone` with the styled backdrop around it, and
 * `scale = max(W / content.w, H / content.h)` fills the entire output to track the subject.
 */
export function solveReflowFrame(input: ReflowFrameInput): ReflowFrameSolution {
  const {
    mode,
    safeZone,
    outputWidth: W,
    outputHeight: H,
    viewportWidth: vw,
    viewportHeight: vh,
    content,
    subjectBox,
    focusPoint,
    cameraScale = 1,
  } = input;

  const safe = safeZoneRect(W, H, safeZone);
  const uiBase = content.w / Math.max(1, vw);
  const fillScale = Math.max(W / Math.max(1, content.w), H / Math.max(1, content.h));
  const cropW =
    vw /
    (((fillScale * uiBase) / Math.max(1e-6, W / Math.max(1, content.w))) * (content.w / W) * 1);
  // Visible viewport width/height when filling the output at cameraScale = 1.
  const fillVisW = W / (fillScale * uiBase);
  const fillVisH = H / (fillScale * uiBase);
  void cropW;

  const containSolution = (reason: ReflowFrameSolution["reason"]): ReflowFrameSolution => {
    const cx = content.x + content.w / 2;
    const cy = content.y + content.h / 2;
    // Center the safe-zone-contained card in composition space so its visual center aligns with safeZone.
    const px = cx - (safe.x + safe.w / 2 - W / 2);
    const py = cy - (safe.y + safe.h / 2 - H / 2);
    return {
      activeMode: "contain-branded",
      reason,
      cam: { px, py, scale: 1 },
      cropInViewport: { x: 0, y: 0, width: vw, height: vh },
      safeZone: safe,
    };
  };

  if (mode === "contain-branded") {
    return containSolution("forced");
  }

  // Decide whether the active subject exceeds the narrow crop width/height.
  if (mode === "auto" && subjectBox) {
    if (subjectBox.width > fillVisW * REFLOW_WIDE_THRESHOLD) {
      return containSolution("subject-wider-than-crop");
    }
    if (subjectBox.height > fillVisH * REFLOW_WIDE_THRESHOLD) {
      return containSolution("subject-taller-than-crop");
    }
  }

  const targetScale = Math.max(1, cameraScale) * fillScale;
  const visW = W / targetScale;
  const visH = H / targetScale;
  const focus = subjectBox
    ? { x: subjectBox.x + subjectBox.width / 2, y: subjectBox.y + subjectBox.height / 2 }
    : focusPoint;
  const compFocusX = content.x + focus.x * uiBase;
  const compFocusY = content.y + focus.y * uiBase;
  const px = clampCenter(compFocusX, visW, content.x, content.w);
  const py = clampCenter(compFocusY, visH, content.y, content.h);
  const cropVpW = visW / uiBase;
  const cropVpH = visH / uiBase;
  const cropVpX = (px - content.x) / uiBase - cropVpW / 2;
  const cropVpY = (py - content.y) / uiBase - cropVpH / 2;

  return {
    activeMode: "track-element",
    cam: { px, py, scale: targetScale },
    cropInViewport: {
      x: clamp(cropVpX, 0, Math.max(0, vw - cropVpW)),
      y: clamp(cropVpY, 0, Math.max(0, vh - cropVpH)),
      width: Math.min(vw, cropVpW),
      height: Math.min(vh, cropVpH),
    },
    safeZone: safe,
  };
}

/** True when a config opts into subject-aware reflow or non-empty social safe-zone clearing. */
export function isReflowEnabled(cfg: Pick<ScenarioConfig, "frame">): boolean {
  return (
    cfg.frame.reflow !== undefined ||
    (cfg.frame.safeZone !== undefined && cfg.frame.safeZone !== "none")
  );
}

/** Adjust a logo's output position so it sits completely inside the active social safe zone. */
export function clampLogoToSafeZone(
  logo: { x: number; y: number; w: number; h: number },
  outputWidth: number,
  outputHeight: number,
  zone: SafeZoneName | undefined,
  margin = 16,
): { x: number; y: number; w: number; h: number } {
  if (!zone || zone === "none") return logo;
  const safe = safeZoneRect(outputWidth, outputHeight, zone);
  const minX = safe.x + margin;
  const minY = safe.y + margin;
  const maxX = Math.max(minX, safe.x + safe.w - logo.w - margin);
  const maxY = Math.max(minY, safe.y + safe.h - logo.h - margin);
  return {
    ...logo,
    x: clamp(logo.x, minX, maxX),
    y: clamp(logo.y, minY, maxY),
  };
}
