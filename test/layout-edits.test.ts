import { describe, test } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { applyEdits, targetOf, type Edited } from "../src/compositor/edits.js";
import { planCamera } from "../src/compositor/plan.js";
import { resolveConfig } from "../src/config.js";
import {
  boxAt,
  closestNames,
  findIn,
  readLayoutLog,
  replay,
  snapshotAt,
  type LayoutLine,
  type LayoutLog,
} from "../src/layout-log.js";
import type { Edit, RecordedEvent } from "../src/types.js";
import { manifest } from "./helpers.js";

/**
 * A 6 s take on a 1920x1080 page: a click on Deploy at 1 s, two captions (the second cleared at
 * 5 s), a spotlight from 1.5 s that follows its element at 3.5 s and goes off at 4.5 s, and a
 * mark named "done" at 5.2 s.
 */
const events: RecordedEvent[] = [
  { type: "mouse", t: 0, x: 200, y: 200 },
  { type: "step", t: 1000, name: "click", detail: 'role=button name="Deploy"' },
  { type: "caption", t: 1200, text: "Every deploy gets its own URL" },
  { type: "step", t: 1200, name: "caption", detail: "Every deploy gets its own URL" },
  { type: "spotlight", t: 1500, rect: { x: 120, y: 120, width: 400, height: 200 } },
  { type: "step", t: 1800, name: "spotlight", detail: 'role=group name="Live deployment"' },
  { type: "caption", t: 3000, text: "Build time" },
  { type: "step", t: 3000, name: "caption", detail: "Build time" },
  // The spotlit element moved; the step after it follows it there.
  { type: "spotlight", t: 3500, rect: { x: 120, y: 70, width: 400, height: 200 } },
  { type: "step", t: 3500, name: "click", detail: 'role=button name="Cancel"' },
  { type: "spotlight", t: 4500, rect: null },
  { type: "step", t: 4500, name: "spotlightOff" },
  { type: "caption", t: 5000, text: null },
  { type: "step", t: 5000, name: "caption", detail: "(clear)" },
  { type: "step", t: 5200, name: "mark", detail: "done" },
];

/** Where the named elements were: the group moves up 50 px at 3.5 s, and a dialog is open from 1 s to 3.5 s. */
const lines: LayoutLine[] = [
  {
    t: 0,
    why: "start",
    set: [
      ["group", "Live deployment", 1, 100, 100, 600, 300, 120, 120, 400, 200],
      ["button", "Deploy", 1, 800, 100, 100, 40],
      ["region", "Preview deployments", 1, 100, 500, 1600, 500],
      ["button", "Promote", 1, 100, 520, 80, 30],
      ["button", "Promote", 2, 100, 560, 80, 30],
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
];
const layout: LayoutLog = replay({ width: 1920, height: 1080 }, lines);

const edited = (edits: Edit[], log: LayoutLog | null = layout): Edited => {
  const cfg = resolveConfig({ edits });
  const result = applyEdits(manifest(events, { duration: 6000, config: cfg }), cfg, log);
  assert.ok(!("error" in result), "error" in result ? result.error : "");
  return result;
};
const errorOf = (edits: Edit[], log: LayoutLog | null = layout) => {
  const cfg = resolveConfig({ edits });
  const result = applyEdits(manifest(events, { duration: 6000, config: cfg }), cfg, log);
  assert.ok("error" in result, "the edit was made");
  return result.error;
};
const ofType = <T extends RecordedEvent["type"]>(r: Edited, type: T) =>
  r.manifest.events
    .filter((e): e is Extract<RecordedEvent, { type: T }> => e.type === type)
    .sort((a, b) => a.t - b.t);

describe("the layout log", () => {
  test("replays each snapshot whole from what changed", () => {
    assert.deepEqual(
      layout.snapshots.map((s) => s.elements.length),
      [5, 6, 5],
    );
    assert.deepEqual(boxAt(layout, { role: "group", name: "Live deployment" }, 4000), {
      x: 120,
      y: 70,
      width: 400,
      height: 200,
    });
    assert.equal(boxAt(layout, { role: "dialog", name: "Promote dark-mode?" }, 4000), null);
  });

  test("finds the snapshot read just after a step at the step's own moment", () => {
    assert.equal(snapshotAt(layout, 940)!.why, "start");
    assert.equal(snapshotAt(layout, 960)!.t, 1000, "a snapshot is read a moment after its step");
    assert.equal(snapshotAt(layout, 1200)!.t, 1000);
  });

  test("matches names as getByRole does, and needs nth for a name that fits several", () => {
    const s = snapshotAt(layout, 0)!;
    assert.equal(findIn(s, { role: "group", name: "live  DEPLOYMENT" })?.name, "Live deployment");
    assert.equal(findIn(s, { role: "region", name: "Preview" })?.name, "Preview deployments");
    assert.equal(findIn(s, { role: "button", name: "Promote" }), null);
    assert.equal(findIn(s, { role: "button", name: "Promote", nth: 2 })?.box.y, 560);
  });

  test("lists the closest names, its role first", () => {
    const names = closestNames(snapshotAt(layout, 0)!, { role: "group", name: "Live deploy" });
    assert.equal(names[0], 'group "Live deployment"');
    assert.ok(names.includes('button "Promote" nth 2'), names.join(", "));
  });

  test("is read from layout.jsonl, and a bad line is named", () => {
    const dir = mkdtempSync(join(tmpdir(), "layout-"));
    const header = JSON.stringify({ layout: 1, viewport: { width: 1920, height: 1080 } });
    writeFileSync(
      join(dir, "layout.jsonl"),
      [header, ...lines.map((l) => JSON.stringify(l))].join("\n") + "\n",
    );
    const log = Effect.runSync(readLayoutLog(dir));
    assert.deepEqual(log, layout);
    writeFileSync(
      join(dir, "layout.jsonl"),
      `${header}\n{"t":"soon","why":"click","set":[],"gone":[]}\n`,
    );
    const error = Effect.runSync(Effect.flip(readLayoutLog(dir)));
    assert.match(error.message, /layout\.jsonl line 2 is not valid: t must be/);
    assert.equal(Effect.runSync(readLayoutLog(mkdtempSync(join(tmpdir(), "none-")))), null);
  });
});

describe("a zoom onto a named element", () => {
  test("frames what of it is drawn, as s.zoom() would, from the snapshot then", () => {
    const r = edited([{ zoom: { role: "group", name: "Live deployment" }, at: "4s", hold: 1 }]);
    const [zoom] = ofType(r, "zoom");
    assert.equal(zoom.t, 4000);
    // At 4 s the group had moved up to y 70; its drawn part is 400x200, inside its 600x300 box.
    assert.deepEqual(
      zoom.target,
      targetOf(
        { x: 120, y: 70, width: 400, height: 200 },
        undefined,
        1920,
        1080,
        r.manifest.config,
      ),
    );
    assert.deepEqual(
      ofType(r, "zoomOut").map((e) => e.t),
      [5000],
    );
    assert.deepEqual(
      r.zooms.map((z) => [z.edit, z.at, z.until, z.element]),
      [["edits[0]", 4, 5, 'group "Live deployment"']],
    );
  });

  test("starts at a step by number, by words of it, or by a mark's name", () => {
    const at = (step: number | string) =>
      ofType(edited([{ zoom: { role: "button", name: "Deploy" }, step, hold: 0.5 }]), "zoom")[0].t;
    assert.equal(at(1), 1000);
    assert.equal(at('name="Cancel"'), 3500);
    assert.equal(at("done"), 5200);
  });

  test("at a step a zoom ends just after starts as that zoom ends, so the camera moves straight on", () => {
    const cfg = resolveConfig({
      edits: [{ zoom: { role: "button", name: "Deploy" }, step: 'name="Cancel"', hold: 1 }],
    });
    const m = manifest(
      [
        ...events,
        {
          type: "zoom",
          t: 2000,
          target: { cx: 960, cy: 540, scale: 2 },
          duration: 700,
          easing: "smooth",
          source: "manual",
        },
        { type: "zoomOut", t: 3504, duration: 700, easing: "smooth", source: "manual" },
      ],
      { duration: 6000, config: cfg },
    );
    const r = applyEdits(m, cfg, layout);
    assert.ok(!("error" in r), "error" in r ? r.error : "");
    assert.deepEqual(
      r.manifest.events.filter((e) => e.type === "zoom").map((e) => e.t),
      [2000, 3504],
    );
  });

  test("moves a zoom the take has onto an element, keeping its times", () => {
    const cfg = resolveConfig({
      edits: [{ zoom: 1, box: { role: "dialog", name: "Promote dark-mode?" } }],
    });
    const m = manifest(
      [
        ...events,
        {
          type: "zoom",
          t: 2000,
          target: { cx: 960, cy: 540, scale: 2 },
          duration: 700,
          easing: "smooth",
          source: "manual",
        },
        { type: "zoomOut", t: 3000, duration: 700, easing: "smooth", source: "manual" },
      ],
      { duration: 6000, config: cfg },
    );
    const r = applyEdits(m, cfg, layout);
    assert.ok(!("error" in r), "error" in r ? r.error : "");
    const key = planCamera(r.manifest, cfg).find((k) => k.framed)!;
    assert.equal(key.t, 2000);
    assert.deepEqual([key.target.cx, key.target.cy], [950, 450]);
    assert.equal(r.zooms[0].element, 'dialog "Promote dark-mode?"');
  });

  test("onto an element too big to fit zooms on its centre at zoom.autoScale, and says so", () => {
    const r = edited([
      { zoom: { role: "region", name: "Preview deployments" }, at: 0.5, until: 0.9 },
    ]);
    assert.equal(ofType(r, "zoom")[0].target.scale, r.manifest.config.zoom.autoScale);
    assert.match(r.notes[0], /edits\[0\]: its element is 1600x500px, too big to zoom onto whole/);
  });
});

describe("an edit naming an element that can't be found", () => {
  test("lists the closest names on screen then, and when it is on screen", () => {
    const message = errorOf([
      { zoom: { role: "dialog", name: "Promote dark-mode?" }, at: 4, hold: 1 },
    ]);
    assert.match(
      message,
      /edits\[0\] names dialog "Promote dark-mode\?", but there is no dialog "Promote dark-mode\?" on screen at 4\.0 s\. It is on screen at 1\.0 s\./,
    );
    assert.match(message, /Closest there: /);
  });

  test("asks for nth when the name fits several", () => {
    assert.match(
      errorOf([{ zoom: { role: "button", name: "Promote" }, at: 0.5, hold: 1 }]),
      /matches several elements on screen at 0\.5 s; add nth to pick one\. .*button "Promote" nth 1/,
    );
  });

  test("says a take without a layout log needs recording again, or a box", () => {
    assert.match(
      errorOf([{ zoom: { role: "button", name: "Deploy" }, at: 1, hold: 1 }], null),
      /needs the take's layout log \(layout\.jsonl\), and this take has none.*give a box read from `screenplay frame/,
    );
  });

  test("names a step the take lacks, listing the steps", () => {
    assert.match(
      errorOf([{ zoom: { role: "button", name: "Deploy" }, step: 9, hold: 1 }]),
      /starts at step 9, but the take has 3 steps on camera.*1\. click role=button name="Deploy"/,
    );
    assert.match(
      errorOf([{ zoom: { role: "button", name: "Deploy" }, step: "click", hold: 1 }]),
      /which 2 steps match/,
    );
  });

  test("drops a removed caption's clear when nothing else was up", () => {
    const r = edited([
      { caption: 1, remove: true },
      { caption: 2, remove: true },
    ]);
    assert.deepEqual(ofType(r, "caption"), []);
  });
});

describe("caption edits", () => {
  test("list the take's captions, numbered, timed and cut by a clear", () => {
    assert.deepEqual(edited([]).captions, [
      { caption: 1, at: 1.2, until: 3, text: "Every deploy gets its own URL" },
      // Two words read in 1.8 s; the clear at 5 s comes later.
      { caption: 2, at: 3, until: 4.8, text: "Build time" },
    ]);
  });

  test("change a caption's words and its times", () => {
    const r = edited([{ caption: 2, text: "Build time, bundle size", at: 3.2, until: 4.9 }]);
    const caps = ofType(r, "caption");
    assert.deepEqual(
      caps.map((c) => [c.t, c.text, c.hold]),
      [
        [1200, "Every deploy gets its own URL", undefined],
        [3200, "Build time, bundle size", 1700],
      ],
    );
    assert.deepEqual(r.captions[1], {
      caption: 2,
      edit: "edits[0]",
      at: 3.2,
      until: 4.9,
      text: "Build time, bundle size",
    });
  });

  test("remove a caption, and add one at a step", () => {
    const r = edited([
      { caption: 2, remove: true },
      { caption: "Done", step: "done", hold: 0.6 },
    ]);
    // Caption 2 cut caption 1 short, so caption 1 now runs its reading time, up to the clear at most.
    assert.deepEqual(
      ofType(r, "caption").map((c) => [c.t, c.text]),
      [
        [1200, "Every deploy gets its own URL"],
        [5000, null],
        [5200, "Done"],
      ],
    );
    assert.deepEqual(
      r.captions.map((c) => [c.caption, c.removed, c.at, c.until]),
      [
        [1, undefined, 1.2, 3],
        [2, true, 3, 4.8],
        [undefined, undefined, 5.2, 5.8],
      ],
    );
  });

  test("keep an end the next caption would cut short", () => {
    assert.match(
      errorOf([{ caption: 1, until: 3.5 }]),
      /edits\[0\] keeps its caption until 3\.5 s, but caption 2 comes at 3\.0 s and ends it/,
    );
  });

  test("refuse words for a caption that has none", () => {
    assert.match(errorOf([{ caption: 1, text: " " }]), /gives a caption no words/);
  });
});

describe("spotlight edits", () => {
  test("list the take's spotlights, one per s.spotlight(), with the box it lit first", () => {
    assert.deepEqual(edited([]).spotlights, [
      { spotlight: 1, at: 1.5, until: 4.5, box: { x: 120, y: 120, width: 400, height: 200 } },
    ]);
  });

  test("remove a spotlight, the moves after its element and its off", () => {
    assert.deepEqual(ofType(edited([{ spotlight: 1, remove: true }]), "spotlight"), []);
  });

  test("move a spotlight onto an element, following it through the layout log", () => {
    const r = edited([{ spotlight: 1, box: { role: "group", name: "Live deployment" }, at: 1 }]);
    assert.deepEqual(
      ofType(r, "spotlight").map((e) => [e.t, e.rect?.y ?? null]),
      [
        [1000, 120],
        [3500, 70],
        [4500, null],
      ],
    );
    assert.equal(r.spotlights[0].element, 'group "Live deployment"');
  });

  test("add a spotlight that ends when its element goes away", () => {
    const r = edited([
      { spotlight: { role: "dialog", name: "Promote dark-mode?" }, at: 1, until: 1.4 },
      { spotlight: 1, remove: true },
    ]);
    assert.deepEqual(
      ofType(r, "spotlight").map((e) => [e.t, e.rect === null]),
      [
        [1000, false],
        [1400, true],
      ],
    );
    const long = edited([
      { spotlight: 1, remove: true },
      { spotlight: { role: "dialog", name: "Promote dark-mode?" }, at: 1, until: 5 },
    ]);
    assert.deepEqual(
      ofType(long, "spotlight").map((e) => [e.t, e.rect === null]),
      [
        [1000, false],
        [3500, true],
      ],
    );
    assert.match(long.notes[0], /went away at 3\.5 s/);
  });

  test("refuse one added over a spotlight the take keeps", () => {
    assert.match(
      errorOf([{ spotlight: { x: 0, y: 0, width: 300, height: 200 }, at: 2, hold: 1 }]),
      /edits\[1\]|edits\[0\] \(2\.0 s to 3\.0 s\) overlaps spotlight 1/,
    );
  });
});

describe("an edit", () => {
  test("names one kind", () => {
    assert.match(errorOf([{ zoom: 1, caption: 1 } as Edit]), /names a zoom and a caption/);
    assert.match(errorOf([{ caption: 1, scale: 2 }]), /is a caption edit, which takes no scale/);
    assert.match(errorOf([{ caption: 1, at: 1, step: 1 }]), /gives both at and step/);
  });
});
