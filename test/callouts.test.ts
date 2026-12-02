import { describe, test } from "vitest";
import assert from "node:assert/strict";
import { busyGrid, busyShare, calloutPlacer, overlayBoxes, pageView, planCallouts, type BusyGrid } from "../src/compositor/callouts.js";
import { planRender } from "../src/compositor/render.js";
import { resolveConfig } from "../src/config.js";
import { replay, type LayoutLog } from "../src/layout-log.js";
import type { Point, RecordedEvent } from "../src/types.js";
import { manifest } from "./helpers.js";

/**
 * The repro: a bank's header, "Acme Bank" in a plain <b> the layout log does not name, over three
 * named cards. "Your balance" points at the first card. Its 1280x720 page is drawn at 1.2328x from
 * (171, 96) on a 1920x1080 frame, with labels at 34 px.
 */
const W = 1920, H = 1080, FS = 34, MAX_W = W * 0.32;
const toOut = (p: Point): Point => ({ x: 171 + p.x * 1.2328, y: 96 + p.y * 1.2328 });
const outBox = (r: { x: number; y: number; width: number; height: number }) => {
  const a = toOut(r), b = toOut({ x: r.x + r.width, y: r.y + r.height });
  return { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y };
};
const card = { x: 40, y: 116, width: 384, height: 120 };
const send = { x: 1110, y: 18, width: 130, height: 39 };
const layout: LayoutLog = replay({ width: 1280, height: 720 }, [
  {
    t: 93,
    why: "wait",
    set: [
      ["button", "Send money", 1, 1110, 18, 130, 39],
      ["region", "Balance", 1, 40, 116, 384, 120],
      ["region", "Spending", 1, 448, 116, 384, 120],
      ["region", "Savings", 1, 856, 116, 384, 120],
      ["heading", "Balance", 1, 65, 141, 334, 18, 65, 141, 56, 18],
    ],
    gone: [],
  },
]);

/** The repro's page at half its CSS size, as a frame reader sees it: white, with dark text and a hairline under the header. */
function reproFrame(): BusyGrid {
  const w = 640, h = 360;
  const rgba = new Uint8ClampedArray(w * h * 4).fill(255);
  const paint = (x: number, y: number, bw: number, bh: number, level: number) => {
    for (let j = Math.round(y / 2); j < Math.round((y + bh) / 2); j++)
      for (let i = Math.round(x / 2); i < Math.round((x + bw) / 2); i++) {
        // Text is strokes, not a block: every other pixel.
        if (level < 128 && (i + j) % 2) continue;
        rgba.set([level, level, level], (j * w + i) * 4);
      }
  };
  paint(40, 26, 90, 22, 20); // Acme Bank
  paint(0, 75, 1280, 1, 228); // the header's border, #e4e6ea
  paint(65, 165, 240, 40, 20); // $12,480.20
  paint(473, 165, 210, 40, 20); // $2,104.77
  return busyGrid(rgba, w, h, 0.5);
}

const spans = () =>
  planCallouts(
    [
      { type: "callout", t: 541, id: "c1", target: 'role=region name="Balance"', text: "Your balance" },
      { type: "callout", t: 859, id: "c2", target: 'role=button name="Send money"', text: "Pay anyone in seconds", style: "box" },
    ],
    resolveConfig(),
  );

describe("a callout's label", () => {
  test("goes below the repro's card rather than over the header text the log doesn't name", () => {
    const [balance, pay] = spans();
    const grid = reproFrame();
    const items = [{ span: balance, box: outBox(card) }, { span: pay, box: outBox(send) }];
    const page = () => pageView(layout.snapshots[0], toOut, grid);
    const [a, b] = calloutPlacer(W, H, FS, MAX_W)(items, { overlays: [], page });
    assert.equal(a.side, "bottom");
    // Above the page, over the frame's background, the other label covers nothing: it stays on top.
    assert.equal(b.side, "top");
    // Without the layout log, today's rule: the first side with room.
    assert.equal(calloutPlacer(W, H, FS, MAX_W)(items)[0].side, "top");
  });

  test("measures header text as busy, and open page and a hairline border as not", () => {
    const grid = reproFrame();
    assert.ok(busyShare(grid, { x: 40, y: 20, w: 100, h: 30 }) > 0.3);
    assert.equal(busyShare(grid, { x: 120, y: 290, w: 230, h: 70 }), 0);
    assert.equal(busyShare(grid, { x: 300, y: 60, w: 300, h: 30 }), 0);
    // Off the page is open.
    assert.equal(busyShare(grid, { x: -400, y: -200, w: 100, h: 100 }), 0);
  });

  test("keeps off named elements without a frame to read", () => {
    const [balance] = spans();
    // A named element under the bottom side, and nothing above: the label stays on top.
    const below = replay({ width: 1280, height: 720 }, [{ t: 0, why: "start", set: [["region", "Balance", 1, 40, 200, 384, 60], ["list", "Recent", 1, 40, 280, 384, 200]], gone: [] }]);
    const box = outBox({ x: 40, y: 200, width: 384, height: 60 });
    const page = () => pageView(below.snapshots[0], toOut, null);
    assert.equal(calloutPlacer(W, H, FS, MAX_W)([{ span: balance, box }], { overlays: [], page })[0].side, "top");
    // The element holding its own, such as the page's main region, doesn't count.
    const held = replay({ width: 1280, height: 720 }, [{ t: 0, why: "start", set: [["main", "", 1, 0, 0, 1280, 720]], gone: [] }]);
    assert.equal(calloutPlacer(W, H, FS, MAX_W)([{ span: balance, box: outBox(card) }], { overlays: [], page: () => pageView(held.snapshots[0], toOut, null) })[0].side, "top");
  });

  test("honours an author's side, even over the page", () => {
    const [balance] = spans();
    const page = () => pageView(layout.snapshots[0], toOut, reproFrame());
    assert.equal(calloutPlacer(W, H, FS, MAX_W)([{ span: { ...balance, side: "top" }, box: outBox(card) }], { overlays: [], page })[0].side, "top");
  });

  test("keeps its side while it fits, and reads the page only to pick one", () => {
    const [balance] = spans();
    let reads = 0;
    const page = () => (reads++, pageView(layout.snapshots[0], toOut, reproFrame()));
    const place = calloutPlacer(W, H, FS, MAX_W);
    assert.equal(place([{ span: balance, box: outBox(card) }], { overlays: [], page })[0].side, "bottom");
    // The card scrolls up under the header: the top would be clear now, but the label stays put.
    for (const y of [100, 80, 60]) assert.equal(place([{ span: balance, box: outBox({ ...card, y }) }], { overlays: [], page })[0].side, "bottom");
    assert.equal(reads, 1);
    // Near the bottom edge, the bottom no longer fits, and it picks again.
    assert.equal(place([{ span: balance, box: outBox({ ...card, y: 640 }) }], { overlays: [], page })[0].side, "top");
    assert.equal(reads, 2);
  });

  test("keeps off the caption and the key pill", () => {
    const [balance] = spans();
    const cfg = resolveConfig();
    const look = { captions: { ...cfg.captions }, keys: cfg.keys };
    const box = outBox({ x: 448, y: 560, width: 384, height: 60 });
    const overlays = overlayBoxes({ text: "Every deploy gets its own URL", alpha: 1 }, { groups: [["⌘", "K"]] }, look, W, H);
    assert.equal(overlays.length, 2);
    // The pill sits above the caption.
    assert.ok(overlays[1].y + overlays[1].h <= overlays[0].y);
    const free = calloutPlacer(W, H, FS, MAX_W)([{ span: balance, box: { ...box, y: 820 } }]);
    const kept = calloutPlacer(W, H, FS, MAX_W)([{ span: balance, box: { ...box, y: 820 } }], { overlays });
    assert.equal(free[0].side, "top");
    assert.deepEqual(kept[0], free[0]);
    const low = { ...box, y: 700 };
    // Asked for the bottom, over the pill, it slides along the bottom until it clears.
    const under = calloutPlacer(W, H, FS, MAX_W)([{ span: { ...balance, side: "bottom" }, box: low }], { overlays })[0];
    assert.equal(under.side, "bottom");
    assert.notEqual(under.shift, 0);
    assert.equal(calloutPlacer(W, H, FS, MAX_W)([{ span: { ...balance, side: "bottom" }, box: low }])[0].shift, 0);
  });

  test("lands the same on every plan of a take", () => {
    const events: RecordedEvent[] = [
      { type: "callout", t: 500, id: "c1", target: "#b", text: "Your balance" },
      { type: "track", t: 500, id: "c1", rects: [card] },
    ];
    const cfg = resolveConfig();
    const m = manifest(events, { duration: 1500 });
    const sides = () => planRender(m, cfg, layout).instructions.flatMap((f) => f.callouts ?? []).map((c) => `${c.side} ${Math.round(c.shift)}`);
    assert.deepEqual(sides(), sides());
    assert.ok(sides().length > 0);
  });
});
