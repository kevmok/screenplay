import { snapshotAt, type LayoutElement, type LayoutLog } from "../layout-log.js";
import { clamp } from "../motion.js";
import type {
  CameraTarget,
  PageBox,
  Point,
  RecordedEvent,
  RecordingManifest,
  ScenarioConfig,
} from "../types.js";
import type { CameraKeyframe, KeptRange, ZoomSpan } from "./plan.js";

interface Input {
  events: RecordedEvent[];
  viewport: RecordingManifest["viewport"];
  zoom: ScenarioConfig["zoom"];
  layout: LayoutLog | null;
  ranges: KeptRange[];
  manual: [number, number][];
}

interface Anchor extends Point {
  t: number;
  box?: PageBox;
}

// Prefer a control to the panel containing it. A page-sized background gives no useful focus.
function elementAt(layout: LayoutLog, t: number, p: Point) {
  const { width, height } = layout.viewport;
  let best: LayoutElement | undefined;
  for (const element of snapshotAt(layout, t)?.elements ?? []) {
    const { box } = element;
    if (
      box.width <= 0 ||
      box.height <= 0 ||
      (box.width >= width * 0.9 && box.height >= height * 0.9)
    )
      continue;
    if (p.x < box.x || p.x > box.x + box.width || p.y < box.y || p.y > box.y + box.height) continue;
    if (!best || box.width * box.height < best.box.width * best.box.height) best = element;
  }
  return best;
}

/** A speed change keeps the picture continuous. Only a cut ends an episode. */
function stretches(ranges: KeptRange[]) {
  const result: { start: number; end: number }[] = [];
  for (const { srcStart, srcEnd } of ranges) {
    const prev = result.at(-1);
    if (prev && prev.end === srcStart) prev.end = srcEnd;
    else result.push({ start: srcStart, end: srcEnd });
  }
  return result;
}

// Repeated keys and a second click on the same control shouldn't restart a move.
// Keep smaller nearby controls steady too, provided the full padded box stays visible.
function canHold(
  target: CameraTarget,
  next: CameraTarget,
  viewport: Input["viewport"],
  box: PageBox | undefined,
  padding: number,
) {
  const { width, height } = viewport;
  const dx = Math.abs(target.cx - next.cx),
    dy = Math.abs(target.cy - next.cy);
  if (!dx && !dy) return true;
  if (dx > width * 0.15 || dy > height * 0.15) return false;
  if (!box) return true;
  const halfW = width / (2 * target.scale);
  const halfH = height / (2 * target.scale);
  return (
    Math.max(0, box.x - padding) >= target.cx - halfW &&
    Math.min(width, box.x + box.width + padding) <= target.cx + halfW &&
    Math.max(0, box.y - padding) >= target.cy - halfH &&
    Math.min(height, box.y + box.height + padding) <= target.cy + halfH
  );
}

const MANUAL_MARGIN = 400;

/** Times are source milliseconds throughout. Title cards live outside this clock. */
export function planAutoZoom({ events, viewport, zoom, layout, ranges, manual }: Input) {
  const options = typeof zoom.auto === "object" ? zoom.auto : {};
  const { width, height } = viewport;
  const padding = options.padding ?? Math.min(32, width * 0.04);
  const dwell = options.dwell === undefined ? zoom.autoHold : options.dwell * 1000;
  const mergeWithin = dwell + (options.minGap ?? 0.8) * 1000;
  const scale = Math.min(
    zoom.maxScale,
    options.scale ?? zoom.autoScale,
    width < 600 ? 1.35 : Infinity,
  );
  const keys: CameraKeyframe[] = [];
  const zooms: ZoomSpan[] = [];
  const kept = stretches(ranges);
  const hasCursor = events.some(
    (e) => e.type === "mouse" || e.type === "mousedown" || e.type === "mouseup",
  );
  let index = 0;
  let enabled = !!zoom.auto;
  let episode: Anchor[] = [];

  function finish() {
    const actions = episode;
    episode = [];
    const first = actions[0],
      last = actions.at(-1);
    if (!first || !last) return;
    const stretch = kept[index];
    const previous = keys.at(-1);
    const start = Math.max(
      stretch.start,
      first.t - zoom.autoLead,
      previous ? previous.t + previous.duration : 0,
    );
    const end = Math.min(stretch.end, last.t + dwell);
    const duration = Math.min(zoom.duration, stretch.end - end);
    if (
      start >= end ||
      manual.some(([a, b]) => start < b + MANUAL_MARGIN && end + duration > a - MANUAL_MARGIN)
    )
      return;

    // Use one magnification throughout, even when panning from a small button to a wide input.
    let fit = scale;
    for (const { box } of actions) {
      if (box)
        fit = Math.min(fit, width / (box.width + 2 * padding), height / (box.height + 2 * padding));
    }
    if (fit <= 1) return;
    const halfW = width / (2 * fit),
      halfH = height / (2 * fit);
    let target: CameraTarget | undefined;
    for (const { t, x, y, box } of actions) {
      const cx = clamp(box ? box.x + box.width / 2 : x, halfW, width - halfW);
      const cy = clamp(box ? box.y + box.height / 2 : y, halfH, height - halfH);
      const next = { cx, cy, scale: fit };
      if (target && canHold(target, next, viewport, box, padding)) continue;
      const pan = !!target;
      target = next;
      if (!pan) zooms.push({ kind: "auto", start, end, target, first: first.t, last: last.t });
      keys.push({
        t: pan ? Math.max(first.t, t - zoom.autoLead / 2) : start,
        duration: pan ? zoom.duration * 0.8 : zoom.duration,
        target,
        easing: zoom.easing,
        // When the padded box sets the scale, following the cursor would crop its far edge.
        follow: hasCursor && zoom.followCursor && fit === scale,
        framed: !hasCursor || fit < scale,
      });
    }
    keys.push({
      t: end,
      target: { cx: width / 2, cy: height / 2, scale: 1 },
      duration,
      easing: zoom.easing,
      follow: false,
    });
  }

  let focus: Point | undefined;
  for (const ev of events) {
    if (ev.type === "autoZoomOff" || ev.type === "autoZoomOn") {
      if (ev.type === "autoZoomOff") {
        finish();
        focus = undefined;
      }
      enabled = ev.type === "autoZoomOn";
      continue;
    }
    if (!enabled || (ev.type !== "mousedown" && ev.type !== "key")) continue;
    while (kept[index] && ev.t >= kept[index].end) {
      finish();
      focus = undefined;
      index++;
    }
    if (!kept[index] || ev.t < kept[index].start) continue;
    // A double click logs two downs. Typing, instant text insertion and press all log keys.
    // A key without coordinates can use the field just clicked if the log identifies one.
    const p = ev.x !== undefined && ev.y !== undefined ? { x: ev.x, y: ev.y } : focus;
    if (!p) continue;
    const element = layout ? elementAt(layout, ev.t, p) : undefined;
    if (ev.type === "mousedown") {
      focus =
        element && ["textbox", "searchbox", "combobox", "spinbutton"].includes(element.role)
          ? p
          : undefined;
      if (options.onClicks === false) continue;
    } else if (options.onTyping === false) continue;
    const prev = episode.at(-1);
    if (prev && ev.t - prev.t > mergeWithin) finish();
    episode.push({ ...p, t: ev.t, box: element?.box });
  }
  finish();
  return { keys, zooms };
}
