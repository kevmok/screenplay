import { describe, test } from "vitest";
import assert from "node:assert/strict";
import {
  busyGrid,
  busyShare,
  calloutPlacer,
  overlayBoxes,
  pageView,
  planCallouts,
  type BusyGrid,
} from "../src/compositor/callouts.js";
import { planRender } from "../src/compositor/render.js";
import { applyEdits, type Edited } from "../src/compositor/edits.js";
import {
  chapterEdits,
  type ChapterCallout,
  type ChapteredTake,
} from "../src/compositor/chapters.js";
import { resolveConfig } from "../src/config.js";
import { replay, type LayoutLog } from "../src/layout-log.js";
import { decodeUserConfigSync } from "../src/schema/config.js";
import type { Edit, Point, RecordedEvent, UserScenarioConfig } from "../src/types.js";
import { manifest } from "./helpers.js";

/**
 * The repro: a bank's header, "Acme Bank" in a plain <b> the layout log does not name, over three
 * named cards. "Your balance" points at the first card. Its 1280x720 page is drawn at 1.2328x from
 * (171, 96) on a 1920x1080 frame, with labels at 34 px.
 */
const W = 1920,
  H = 1080,
  FS = 34,
  MAX_W = W * 0.32;
const toOut = (p: Point): Point => ({ x: 171 + p.x * 1.2328, y: 96 + p.y * 1.2328 });
const outBox = (r: { x: number; y: number; width: number; height: number }) => {
  const a = toOut(r),
    b = toOut({ x: r.x + r.width, y: r.y + r.height });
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
  const w = 640,
    h = 360;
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
      {
        type: "callout",
        t: 541,
        id: "c1",
        target: 'role=region name="Balance"',
        text: "Your balance",
      },
      {
        type: "callout",
        t: 859,
        id: "c2",
        target: 'role=button name="Send money"',
        text: "Pay anyone in seconds",
        style: "box",
      },
    ],
    resolveConfig(),
  );

describe("a callout's label", () => {
  test("goes below the repro's card rather than over the header text the log doesn't name", () => {
    const [balance, pay] = spans();
    const grid = reproFrame();
    const items = [
      { span: balance, box: outBox(card) },
      { span: pay, box: outBox(send) },
    ];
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
    const below = replay({ width: 1280, height: 720 }, [
      {
        t: 0,
        why: "start",
        set: [
          ["region", "Balance", 1, 40, 200, 384, 60],
          ["list", "Recent", 1, 40, 280, 384, 200],
        ],
        gone: [],
      },
    ]);
    const box = outBox({ x: 40, y: 200, width: 384, height: 60 });
    const page = () => pageView(below.snapshots[0], toOut, null);
    assert.equal(
      calloutPlacer(W, H, FS, MAX_W)([{ span: balance, box }], { overlays: [], page })[0].side,
      "top",
    );
    // The element holding its own, such as the page's main region, doesn't count.
    const held = replay({ width: 1280, height: 720 }, [
      { t: 0, why: "start", set: [["main", "", 1, 0, 0, 1280, 720]], gone: [] },
    ]);
    assert.equal(
      calloutPlacer(
        W,
        H,
        FS,
        MAX_W,
      )([{ span: balance, box: outBox(card) }], {
        overlays: [],
        page: () => pageView(held.snapshots[0], toOut, null),
      })[0].side,
      "top",
    );
  });

  test("in a dialog, counts only the dialog's elements, not the page the log still has under it", () => {
    const [balance] = spans();
    // A dialog over the page; the key's value sits in it, and a card behind the dialog lies under the top side.
    const log = replay({ width: 1280, height: 720 }, [
      {
        t: 0,
        why: "click",
        set: [
          ["region", "Spending", 1, 100, 100, 1000, 160],
          ["dialog", "Environment variables", 1, 300, 80, 620, 400],
          ["region", "Key", 1, 400, 250, 300, 20],
        ],
        gone: [],
      },
    ]);
    const box = outBox({ x: 400, y: 250, width: 300, height: 20 });
    const page = () => pageView(log.snapshots[0], toOut, null);
    assert.equal(
      calloutPlacer(W, H, FS, MAX_W)([{ span: balance, box }], { overlays: [], page })[0].side,
      "top",
    );
  });

  test("slides along a side only when that covers much less", () => {
    const [balance] = spans();
    const box = outBox({ x: 400, y: 300, width: 300, height: 20 });
    // Everything round it is a little busy, and a little less so four steps along: the label stays unmoved.
    const far = (b: { x: number }) => b.x > 1250;
    const place = (busy: (b: { x: number; y: number; w: number; h: number }) => number) =>
      calloutPlacer(
        W,
        H,
        FS,
        MAX_W,
      )([{ span: balance, box }], { overlays: [], page: () => ({ elements: [], busy }) })[0];
    assert.deepEqual(
      place((b) => (far(b) ? 0.04 : 0.06)),
      { side: "top", shift: 0 },
    );
    // Clear there and covered everywhere else, it slides.
    const slid = place((b) => (far(b) ? 0 : 0.5));
    assert.equal(slid.side, "top");
    assert.ok(slid.shift > 0, JSON.stringify(slid));
  });

  test("honours an author's side, even over the page", () => {
    const [balance] = spans();
    const page = () => pageView(layout.snapshots[0], toOut, reproFrame());
    assert.equal(
      calloutPlacer(
        W,
        H,
        FS,
        MAX_W,
      )([{ span: { ...balance, side: "top" }, box: outBox(card) }], { overlays: [], page })[0].side,
      "top",
    );
  });

  test("keeps its side while it fits, and reads the page only to pick one", () => {
    const [balance] = spans();
    let reads = 0;
    const page = () => (reads++, pageView(layout.snapshots[0], toOut, reproFrame()));
    const place = calloutPlacer(W, H, FS, MAX_W);
    assert.equal(
      place([{ span: balance, box: outBox(card) }], { overlays: [], page })[0].side,
      "bottom",
    );
    // The card scrolls up under the header: the top would be clear now, but the label stays put.
    for (const y of [100, 80, 60])
      assert.equal(
        place([{ span: balance, box: outBox({ ...card, y }) }], { overlays: [], page })[0].side,
        "bottom",
      );
    assert.equal(reads, 1);
    // Near the bottom edge, the bottom no longer fits, and it picks again.
    assert.equal(
      place([{ span: balance, box: outBox({ ...card, y: 640 }) }], { overlays: [], page })[0].side,
      "top",
    );
    assert.equal(reads, 2);
  });

  test("keeps off the caption and the key pill", () => {
    const [balance] = spans();
    const cfg = resolveConfig();
    const look = { captions: { ...cfg.captions }, keys: cfg.keys };
    const box = outBox({ x: 448, y: 560, width: 384, height: 60 });
    const overlays = overlayBoxes(
      { text: "Every deploy gets its own URL", alpha: 1 },
      { groups: [["⌘", "K"]] },
      look,
      W,
      H,
    );
    assert.equal(overlays.length, 2);
    // The pill sits above the caption.
    assert.ok(overlays[1].y + overlays[1].h <= overlays[0].y);
    const free = calloutPlacer(W, H, FS, MAX_W)([{ span: balance, box: { ...box, y: 820 } }]);
    const kept = calloutPlacer(
      W,
      H,
      FS,
      MAX_W,
    )([{ span: balance, box: { ...box, y: 820 } }], { overlays });
    assert.equal(free[0].side, "top");
    assert.deepEqual(kept[0], free[0]);
    const low = { ...box, y: 700 };
    // Asked for the bottom, over the pill, it slides along the bottom until it clears.
    const under = calloutPlacer(
      W,
      H,
      FS,
      MAX_W,
    )([{ span: { ...balance, side: "bottom" }, box: low }], { overlays })[0];
    assert.equal(under.side, "bottom");
    assert.notEqual(under.shift, 0);
    assert.equal(
      calloutPlacer(W, H, FS, MAX_W)([{ span: { ...balance, side: "bottom" }, box: low }])[0].shift,
      0,
    );
  });

  test("lands the same on every plan of a take", () => {
    const events: RecordedEvent[] = [
      { type: "callout", t: 500, id: "c1", target: "#b", text: "Your balance" },
      { type: "track", t: 500, id: "c1", rects: [card] },
    ];
    const cfg = resolveConfig();
    const m = manifest(events, { duration: 1500 });
    const sides = () =>
      planRender(m, cfg, layout)
        .instructions.flatMap((f) => f.callouts ?? [])
        .map((c) => `${c.side} ${Math.round(c.shift)}`);
    assert.deepEqual(sides(), sides());
    assert.ok(sides().length > 0);
  });
});

/**
 * A 6 s take on a 1920x1080 page: "Live now" on the Live deployment group from 1.2 s, following it
 * up 50 px at 3.5 s, until 4.5 s; "Ship it" boxed round Deploy from 2 s to the end; a mark named
 * "done" at 5.2 s.
 */
const take: RecordedEvent[] = [
  { type: "mouse", t: 0, x: 200, y: 200 },
  { type: "step", t: 1000, name: "click", detail: 'role=button name="Deploy"' },
  {
    type: "callout",
    t: 1200,
    id: "c1",
    target: 'role=group name="Live deployment"',
    text: "Live now",
  },
  { type: "track", t: 1200, id: "c1", rects: [{ x: 120, y: 120, width: 400, height: 200 }] },
  {
    type: "step",
    t: 1200,
    name: "callout",
    detail: 'role=group name="Live deployment" "Live now"',
  },
  {
    type: "callout",
    t: 2000,
    id: "c2",
    target: 'role=button name="Deploy"',
    text: "Ship it",
    style: "box",
  },
  { type: "track", t: 2000, id: "c2", rects: [{ x: 800, y: 100, width: 100, height: 40 }] },
  { type: "step", t: 2000, name: "callout", detail: 'role=button name="Deploy" "Ship it"' },
  { type: "track", t: 3500, id: "c1", rects: [{ x: 120, y: 70, width: 400, height: 200 }] },
  { type: "step", t: 3500, name: "click", detail: 'role=button name="Cancel"' },
  { type: "calloutOff", t: 4500, id: "c1" },
  { type: "step", t: 4500, name: "calloutOff" },
  { type: "step", t: 5200, name: "mark", detail: "done" },
];
/** The group moves up 50 px at 3.5 s, and a dialog is open from 1 s to 3.5 s. */
const takeLayout = replay({ width: 1920, height: 1080 }, [
  {
    t: 0,
    why: "start",
    set: [
      ["group", "Live deployment", 1, 100, 100, 600, 300, 120, 120, 400, 200],
      ["button", "Deploy", 1, 800, 100, 100, 40],
    ],
    gone: [],
  },
  {
    t: 1000,
    why: "click",
    set: [["dialog", "Promote dark-mode?", 1, 700, 300, 500, 300]],
    gone: [],
  },
  {
    t: 3500,
    why: "click",
    set: [["group", "Live deployment", 1, 100, 50, 600, 300, 120, 70, 400, 200]],
    gone: [["dialog", "Promote dark-mode?", 1]],
  },
]);

const edited = (edits: Edit[], cfg: UserScenarioConfig = {}): Edited => {
  const look = resolveConfig(cfg, { edits });
  const result = applyEdits(manifest(take, { duration: 6000, config: look }), look, takeLayout);
  assert.ok(!("error" in result), "error" in result ? result.error : "");
  return result;
};
const errorOf = (edits: Edit[]) => {
  const look = resolveConfig({ edits });
  const result = applyEdits(manifest(take, { duration: 6000, config: look }), look, takeLayout);
  assert.ok("error" in result, "the edit was made");
  return result.error;
};
const ofType = <T extends RecordedEvent["type"]>(r: Edited, type: T) =>
  r.manifest.events
    .filter((e): e is Extract<RecordedEvent, { type: T }> => e.type === type)
    .sort((a, b) => a.t - b.t);
/** Each move of callout `id`: when, and its element's y, or null where it is off screen. */
const moves = (r: Edited, id: string) =>
  ofType(r, "track")
    .filter((e) => e.id === id)
    .map((e) => [e.t, e.rects[0]?.y ?? null]);

describe("callout edits", () => {
  test("list the take's callouts, numbered and timed, and leave their steps out of the timeline", () => {
    const r = edited([]);
    assert.deepEqual(r.callouts, [
      {
        callout: 1,
        at: 1.2,
        until: 4.5,
        text: "Live now",
        style: "arrow",
        box: { x: 120, y: 120, width: 400, height: 200 },
      },
      {
        callout: 2,
        at: 2,
        until: 6,
        text: "Ship it",
        style: "box",
        box: { x: 800, y: 100, width: 100, height: 40 },
      },
    ]);
    assert.deepEqual(
      r.timeline.map((s) => s.name),
      ['click role=button name="Deploy"', 'click role=button name="Cancel"', "mark done"],
    );
  });

  test("remove a callout, its moves and its off", () => {
    const r = edited([{ callout: 1, remove: true }]);
    assert.deepEqual(
      ofType(r, "callout").map((e) => e.id),
      ["c2"],
    );
    assert.deepEqual(moves(r, "c1"), []);
    assert.deepEqual(ofType(r, "calloutOff"), []);
    assert.deepEqual(r.callouts[0], {
      callout: 1,
      at: 1.2,
      until: 4.5,
      text: "Live now",
      style: "arrow",
      box: { x: 120, y: 120, width: 400, height: 200 },
      edit: "edits[0]",
      removed: true,
    });
  });

  test("retime a callout, giving one that lasted to the end an off", () => {
    const r = edited([
      { callout: 1, at: 2, until: 3 },
      { callout: 2, step: "done", hold: 0.5 },
    ]);
    assert.deepEqual(
      ofType(r, "callout").map((e) => [e.id, e.t]),
      [
        ["c1", 2000],
        ["c2", 5200],
      ],
    );
    assert.deepEqual(
      ofType(r, "calloutOff").map((e) => [e.id, e.t]),
      [
        ["c1", 3000],
        ["c2", 5700],
      ],
    );
    assert.deepEqual(
      r.callouts.map((c) => [c.at, c.until]),
      [
        [2, 3],
        [5.2, 5.7],
      ],
    );
  });

  test("reword, restyle and give a callout a side", () => {
    const r = edited([{ callout: 2, text: "Deploy", style: "arrow", side: "left" }]);
    const [, ship] = ofType(r, "callout");
    assert.deepEqual([ship.text, ship.style, ship.side, ship.t], ["Deploy", "arrow", "left", 2000]);
    assert.deepEqual(r.callouts[1], {
      callout: 2,
      at: 2,
      until: 6,
      text: "Deploy",
      style: "arrow",
      box: { x: 800, y: 100, width: 100, height: 40 },
      edit: "edits[0]",
      side: "left",
    });
  });

  test("move a callout onto another element, following it through the layout log", () => {
    const r = edited([{ callout: 2, box: { role: "group", name: "Live deployment" } }]);
    assert.deepEqual(moves(r, "c2"), [
      [2000, 120],
      [3500, 70],
    ]);
    assert.equal(r.callouts[1].element, 'group "Live deployment"');
    // Onto a box, it stays there.
    assert.deepEqual(
      moves(edited([{ callout: 1, box: { x: 10, y: 20, width: 300, height: 100 } }]), "c1"),
      [[1200, 20]],
    );
  });

  test("add one on an element, which follows it, and goes and comes back with it", () => {
    const r = edited([
      { callout: { role: "group", name: "Live deployment" }, text: "Moves up", at: 1, until: 5 },
    ]);
    assert.deepEqual(moves(r, "edits[0]"), [
      [1000, 120],
      [3500, 70],
    ]);
    const added = ofType(r, "callout").find((e) => e.id === "edits[0]")!;
    assert.deepEqual(
      [added.t, added.text, added.target],
      [1000, "Moves up", 'group "Live deployment"'],
    );
    assert.deepEqual(
      ofType(r, "calloutOff").map((e) => [e.id, e.t]),
      [
        ["c1", 4500],
        ["edits[0]", 5000],
      ],
    );
    assert.deepEqual(r.callouts[2], {
      edit: "edits[0]",
      at: 1,
      until: 5,
      text: "Moves up",
      style: "arrow",
      box: { x: 120, y: 120, width: 400, height: 200 },
      element: 'group "Live deployment"',
    });
    // The dialog closes at 3.5 s: the label goes with it.
    const gone = edited([
      {
        callout: { role: "dialog", name: "Promote dark-mode?" },
        text: "Asks first",
        at: 1,
        until: 5,
        style: "box",
        side: "right",
      },
    ]);
    assert.deepEqual(moves(gone, "edits[0]"), [
      [1000, 300],
      [3500, null],
    ]);
    assert.deepEqual([gone.callouts[2].style, gone.callouts[2].side], ["box", "right"]);
  });

  test("add one on a box, and draw it", () => {
    const r = edited([
      { callout: { x: 10, y: 10, width: 100, height: 50 }, text: "Here", step: "done", hold: 0.5 },
    ]);
    assert.deepEqual(moves(r, "edits[0]"), [[5200, 10]]);
    assert.equal(r.callouts[2].element, undefined);
    const cfg = resolveConfig({
      edits: [
        {
          callout: { x: 10, y: 10, width: 100, height: 50 },
          text: "Here",
          step: "done",
          hold: 0.5,
        },
      ],
    });
    const plan = planRender(manifest(take, { duration: 6000, config: cfg }), cfg, takeLayout);
    assert.ok(plan.instructions.some((f) => f.callouts?.some((c) => c.text === "Here")));
  });

  test("fail, naming the edit, when they can't be made", () => {
    assert.equal(
      errorOf([{ callout: 3, remove: true }]),
      "edits[0] names callout 3, but the take has 2 callouts, numbered in the render's callouts list.",
    );
    assert.equal(
      errorOf([
        { callout: 1, text: "A" },
        { callout: 1, at: 2 },
      ]),
      "edits[0] and edits[1] both change callout 1. Make it one edit.",
    );
    assert.equal(
      errorOf([{ callout: 1, remove: true, text: "A" }]),
      "edits[0] removes callout 1, so it takes nothing else.",
    );
    assert.equal(
      errorOf([{ callout: 1 }]),
      "edits[0] names callout 1 but changes nothing: give text, style, side, at, step, until, hold or box, or remove: true.",
    );
    assert.equal(
      errorOf([{ callout: 1, text: " " }]),
      'edits[0] gives a callout no words. To take a callout out, give "callout": n with remove: true.',
    );
    assert.equal(
      errorOf([{ callout: 1, at: 5 }]),
      "edits[0] moves callout 1 to come on at 5.0 s, after it goes off at 4.5 s. Give until as well.",
    );
    const button = { role: "button", name: "Deploy" };
    assert.equal(
      errorOf([{ callout: button, at: 1, until: 2 }]),
      "edits[0] adds a callout, which needs text: the words of its label.",
    );
    assert.equal(
      errorOf([{ callout: button, text: "A", until: 2 }]),
      "edits[0] adds a callout, which needs at or step for when it comes on.",
    );
    assert.equal(
      errorOf([{ callout: button, text: "A", at: 1 }]),
      "edits[0] adds a callout, which needs until or hold for when it goes off.",
    );
    assert.equal(
      errorOf([{ callout: button, text: "A", at: 1, hold: 1, remove: true }]),
      'edits[0] adds a callout onto an element, so it takes no remove. To change callout n, give "callout": n.',
    );
    assert.equal(
      errorOf([
        { callout: { x: 0, y: 0, width: 10, height: 10 }, text: "A", at: 1, hold: 1, box: button },
      ]),
      'edits[0] adds a callout onto a box, so it takes no box. To change callout n, give "callout": n.',
    );
    assert.match(
      errorOf([{ callout: { role: "button", name: "Publish" }, text: "A", at: 1, hold: 1 }]),
      /^edits\[0\] names button "Publish", but there is no button "Publish" on screen at 1\.0 s\. Closest there: /,
    );
    assert.equal(
      errorOf([{ zoom: 1, side: "left" }]),
      "edits[0] is a zoom edit, which takes no side.",
    );
    assert.equal(
      errorOf([{ caption: 1, style: "box" }]),
      "edits[0] is a caption edit, which takes no style.",
    );
    assert.equal(
      errorOf([{ callout: 1, spotlight: 1 } as Edit]),
      "edits[0] names a spotlight and a callout. Make one edit for each.",
    );
  });
});

describe("callout edits in a take recorded in chapters", () => {
  test("name their chapter, and are numbered within it", () => {
    const one = manifest(take, { duration: 6000 });
    const ct: ChapteredTake = {
      dir: "/tmp/take",
      takePath: "/tmp/take/take.json",
      take: {
        version: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        config: resolveConfig(),
        chapters: ["Intro", "Deploy"].map((name, i) => ({
          name,
          dir: `chapters/0${i + 1}`,
          setup: i > 0,
          status: "recorded" as const,
        })),
      },
      chapters: ["Intro", "Deploy"].map((name, i) => ({
        index: i + 1,
        name,
        rel: `chapters/0${i + 1}`,
        manifest: i ? one : manifest([], { duration: 1000 }),
        layout: i ? takeLayout : null,
      })),
      manifest: one,
      dropped: false,
      left: [],
    };
    const r = chapterEdits(
      ct,
      resolveConfig({
        edits: [
          { chapter: "Deploy", callout: 2, text: "Ship" },
          { chapter: 2, callout: { role: "button", name: "Deploy" }, text: "New", at: 1, hold: 1 },
        ],
      }),
    );
    assert.ok(!("error" in r), "error" in r ? r.error : "");
    assert.deepEqual(
      r.callouts.map((c) => [(c as ChapterCallout).chapter, c.callout, c.edit, c.text]),
      [
        [2, 1, undefined, "Live now"],
        [2, 2, "edits[0]", "Ship"],
        [2, undefined, "edits[1]", "New"],
      ],
    );
    const bad = chapterEdits(
      ct,
      resolveConfig({ edits: [{ chapter: "Intro", callout: 1, remove: true }] }),
    );
    assert.deepEqual(bad, {
      error: `In chapter 1 "Intro", edits[0] names callout 1, but the take has no callouts.`,
    });
    const none = chapterEdits(ct, resolveConfig({ edits: [{ callout: 1, remove: true }] }));
    assert.match((none as { error: string }).error, /^edits\[0\] doesn't say which chapter/);
  });
});

describe("callouts: false", () => {
  test("renders without any callouts", () => {
    const events: RecordedEvent[] = [
      { type: "callout", t: 500, id: "c1", target: "#b", text: "Here" },
      { type: "track", t: 500, id: "c1", rects: [card] },
    ];
    const on = planRender(manifest(events, { duration: 1500 }), resolveConfig());
    assert.ok(on.instructions.some((f) => f.callouts?.length));
    const cfg = resolveConfig({ callouts: false });
    assert.equal(cfg.callouts, false);
    assert.ok(
      !planRender(manifest(events, { duration: 1500 }), cfg).instructions.some(
        (f) => f.callouts?.length,
      ),
    );
  });

  test("is undone by a later callouts setting, which keeps the defaults it doesn't set", () => {
    assert.deepEqual(
      resolveConfig({ callouts: false }, { callouts: { color: "#123456" } }).callouts,
      { style: "arrow", color: "#123456", fontSize: 28 },
    );
    assert.equal(decodeUserConfigSync({ callouts: false }).callouts, false);
    assert.deepEqual(decodeUserConfigSync({ callouts: { style: "box" } }).callouts, {
      style: "box",
    });
  });
});
