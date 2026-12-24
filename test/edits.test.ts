import { describe, test } from "vitest";
import assert from "node:assert/strict";
import {
  applyEdits,
  editManifest,
  listSteps,
  listZooms,
  targetOf,
} from "../src/compositor/edits.js";
import { captionCues, formatSubtitles } from "../src/compositor/subtitles.js";
import { planRender } from "../src/compositor/render.js";
import { crossesCut, planCamera, outToSource, sourceToOut } from "../src/compositor/plan.js";
import { resolveConfig } from "../src/config.js";
import type { Edit, UserScenarioConfig } from "../src/types.js";
import { manifest } from "./helpers.js";

/**
 * A 6 s take on a 1920x1080 page: `s.zoom()` from 1 s to 2.5 s, then a click at 4 s that zooms
 * in automatically from 3.4 s (600 ms ahead) until 5.5 s (1.5 s after it).
 */
const take = (config: UserScenarioConfig = {}) => {
  const cfg = resolveConfig({ zoom: { auto: true, autoScale: 1.6, autoHold: 1500 } }, config);
  const m = manifest(
    [
      { type: "mouse", t: 0, x: 200, y: 200 },
      {
        type: "zoom",
        t: 1000,
        target: { cx: 960, cy: 540, scale: 2 },
        duration: 700,
        easing: "smooth",
        source: "manual",
      },
      { type: "zoomOut", t: 2500, duration: 500, easing: "smooth", source: "manual" },
      { type: "mousedown", t: 4000, x: 1500, y: 300, button: "left" },
      { type: "mouseup", t: 4090, x: 1500, y: 300, button: "left" },
    ],
    { duration: 6000, config: cfg },
  );
  return { m, cfg };
};

/** The take's camera keyframes with these edits made. */
const keysWith = (edits: Edit[], config: UserScenarioConfig = {}) => {
  const { m, cfg } = take({ ...config, edits });
  const edited = editManifest(m, cfg);
  assert.ok("manifest" in edited, "error" in edited ? edited.error : "");
  return { keys: planCamera(edited.manifest, cfg), cfg };
};

const errorOf = (edits: Edit[]) => {
  const { m, cfg } = take({ edits });
  const edited = editManifest(m, cfg);
  assert.ok("error" in edited, "the edit was made");
  return edited.error;
};

describe("a take's zooms", () => {
  test("are numbered in order and timed in seconds into the video", () => {
    const { m, cfg } = take();
    assert.deepEqual(listZooms(m, cfg), [
      {
        zoom: 1,
        kind: "manual",
        at: 1,
        until: 2.5,
        box: { x: 480, y: 270, width: 960, height: 540 },
        scale: 2,
      },
      // Kept on the page: centred on the click, it would hang off the top and the right.
      {
        zoom: 2,
        kind: "auto",
        at: 3.4,
        until: 5.5,
        box: { x: 720, y: 0, width: 1200, height: 675 },
        scale: 1.6,
      },
    ]);
  });

  test("show the edits made to them, keeping their numbers", () => {
    const box = { x: 0, y: 0, width: 960, height: 540 };
    const { m, cfg } = take({
      edits: [
        { zoom: 2, remove: true },
        { zoom: 1, scale: 1.5, until: 2 },
        { at: 0.2, until: 0.8, box },
      ],
    });
    assert.deepEqual(listZooms(m, cfg), [
      {
        zoom: 1,
        kind: "manual",
        edit: "edits[1]",
        at: 1,
        until: 2,
        box: { x: 320, y: 180, width: 1280, height: 720 },
        scale: 1.5,
      },
      {
        zoom: 2,
        kind: "auto",
        edit: "edits[0]",
        removed: true,
        at: 3.4,
        until: 5.5,
        box: { x: 720, y: 0, width: 1200, height: 675 },
        scale: 1.6,
      },
      // Added, it has no number: it is changed by changing its edit.
      {
        kind: "manual",
        edit: "edits[2]",
        at: 0.2,
        until: 0.8,
        box: { x: 0, y: 0, width: 1190, height: 670 },
        scale: 1.61,
      },
    ]);
  });

  test("come with the take's steps, timed the same way", () => {
    const cfg = resolveConfig({ cards: { intro: { title: "Acme", duration: 2000 } } });
    const m = manifest(
      [
        { type: "step", t: 500, name: "click", detail: 'role=button name="Deploy"' },
        { type: "step", t: 900, name: "zoom", detail: "role=dialog x2" },
        { type: "step", t: 1500, name: "wait" },
        { type: "idle", t: 1600, end: 3200, reason: "build", edit: 8 },
      ],
      { config: cfg },
    );
    // Setup before the recording starts plays at no moment of the video.
    m.events.unshift({ type: "step", t: -400, name: "goto", detail: "http://localhost:3000" });
    m.events[1] = { type: "recording", t: 0, state: "start" };
    assert.deepEqual(listSteps(m, cfg), [
      { step: 1, at: 2.5, name: 'click role=button name="Deploy"' },
      { step: 2, at: 3.5, name: "wait" },
      // 1.6 s of waiting at 8x is 0.2 s of video. Not a step, it has no number.
      { at: 3.6, name: "time-lapse x8", until: 3.8 },
    ]);
  });

  test("are timed after the intro card", () => {
    const { m, cfg } = take({ cards: { intro: { title: "Acme", duration: 2000 } } });
    assert.deepEqual(
      listZooms(m, cfg).map((z) => [z.at, z.until]),
      [
        [3, 4.5],
        [5.4, 7.5],
      ],
    );
  });
});

describe("edits", () => {
  const zoomedIn = (keys: ReturnType<typeof planCamera>) =>
    keys.filter((k) => k.target.scale > 1).map((k) => k.t);

  test("remove a manual zoom and an automatic one", () => {
    assert.deepEqual(zoomedIn(keysWith([]).keys), [1000, 3400]);
    assert.deepEqual(zoomedIn(keysWith([{ zoom: 1, remove: true }]).keys), [3400]);
    assert.deepEqual(zoomedIn(keysWith([{ zoom: 2, remove: true }]).keys), [1000]);
  });

  test("take a removed zoom's zoomOut with it, so it can't end a zoom added in its place", () => {
    const { keys } = keysWith([
      { zoom: 1, remove: true },
      { at: 2, until: 3, box: { x: 0, y: 0, width: 960, height: 540 } },
    ]);
    assert.ok(!keys.some((k) => k.t === 2500), "nothing happens where the removed zoom moved out");
    assert.ok(
      keys.some((k) => k.t === 3000 && k.target.scale === 1),
      "the added zoom moves out at its until",
    );
  });

  test("let the zoom before a removed one last until the removed one's zoomOut", () => {
    const cfg = resolveConfig({ edits: [{ zoom: 2, remove: true }] });
    const zoom = (t: number, cx: number) =>
      ({
        type: "zoom",
        t,
        target: { cx, cy: 540, scale: 2 },
        duration: 700,
        easing: "smooth",
        source: "manual",
      }) as const;
    const m = manifest(
      [
        zoom(1000, 500),
        zoom(2000, 1400),
        { type: "zoomOut", t: 3000, duration: 700, easing: "smooth", source: "manual" },
      ],
      { duration: 6000, config: cfg },
    );
    const edited = editManifest(m, cfg);
    assert.ok("manifest" in edited);
    assert.deepEqual(
      planCamera(edited.manifest, cfg).map((k) => [k.t, k.target.cx]),
      [
        [1000, 500],
        [3000, 960],
      ],
    );
  });

  test("move a manual zoom onto another box and to other times", () => {
    const box = { x: 100, y: 100, width: 400, height: 200 };
    const { keys, cfg } = keysWith([{ zoom: 1, box, at: 1.5, until: 3 }]);
    const zoom = keys.find((k) => k.framed)!;
    assert.equal(zoom.t, 1500);
    assert.deepEqual(zoom.target, targetOf(box, undefined, 1920, 1080, cfg));
    // It frames the box with zoom.margin around it, up to zoom.maxScale.
    assert.equal(zoom.target.scale, 3);
    assert.equal(keys[keys.indexOf(zoom) + 1].t, 3000, "it zooms out at until");
  });

  test("change an automatic zoom into one that holds still on its box", () => {
    const box = { x: 1200, y: 200, width: 600, height: 300 };
    const { keys } = keysWith([{ zoom: 2, box }]);
    const zoom = keys.find((k) => k.t === 3400)!;
    assert.equal(zoom.framed, true);
    assert.equal(zoom.follow, false);
    assert.deepEqual([zoom.target.cx, zoom.target.cy], [1500, 350]);
    assert.ok(
      keys.some((k) => k.t === 5500 && k.target.scale === 1),
      "it zooms out when the automatic one did",
    );
    assert.equal(
      keys.filter((k) => k.t > 3400 && k.t < 5500).length,
      0,
      "the automatic zoom is gone",
    );
  });

  test("set only a scale, on the zoom's own centre", () => {
    const zoom = keysWith([{ zoom: 1, scale: 1.4 }]).keys.find((k) => k.framed)!;
    assert.deepEqual(zoom.target, { cx: 960, cy: 540, scale: 1.4 });
  });

  test("add a zoom where the take had none", () => {
    const { keys } = keysWith([
      { at: 0.2, until: 0.8, box: { x: 0, y: 0, width: 960, height: 540 } },
    ]);
    assert.deepEqual(zoomedIn(keys), [200, 1000, 3400]);
    assert.ok(keys.some((k) => k.t === 800 && k.target.scale === 1));
  });

  test("give way to a manual zoom added over an automatic one", () => {
    const { keys } = keysWith([
      { at: 3.6, until: 5, box: { x: 0, y: 0, width: 960, height: 540 } },
    ]);
    assert.ok(keys.some((k) => k.t === 3600 && k.framed));
  });

  test("leave the take alone without any", () => {
    const { m, cfg } = take();
    const edited = editManifest(m, cfg);
    assert.ok("manifest" in edited && edited.manifest === m);
  });
});

describe("an edit that can't be made", () => {
  const box = { x: 0, y: 0, width: 400, height: 300 };
  const cases: [string, Edit[], RegExp][] = [
    [
      "names a zoom the take lacks",
      [{ zoom: 3, remove: true }],
      /edits\[0\] names zoom 3, but the take has 2 zooms/,
    ],
    [
      "adds a zoom without a box",
      [{ at: 0.2, until: 0.8 }],
      /edits\[0\] adds a zoom, which needs at, until and box/,
    ],
    ["removes without saying which", [{ remove: true }], /doesn't say which/],
    [
      "removes and changes at once",
      [{ zoom: 1, remove: true, scale: 2 }],
      /removes zoom 1, so it takes nothing else/,
    ],
    ["changes nothing", [{ zoom: 1 }], /changes nothing/],
    [
      "ends before it starts",
      [{ at: 2, until: 1, box }],
      /ends at 1 s, before it starts at 2\.0 s/,
    ],
    ["is past the end", [{ at: 5, until: 9, box }], /at 9 s, past the end of the take at 6\.0 s/],
    [
      "changes one zoom twice",
      [
        { zoom: 1, scale: 2 },
        { zoom: 1, at: 1.2 },
      ],
      /edits\[0\] and edits\[1\] both change zoom 1/,
    ],
    [
      "overlaps a manual zoom",
      [{ at: 2, until: 3, box }],
      /edits\[0\] \(2\.0 s to 3\.0 s\) overlaps zoom 1 \(1\.0 s to 2\.5 s\)/,
    ],
    [
      "is off the page",
      [{ at: 0.1, until: 0.5, box: { x: 2000, y: 0, width: 100, height: 100 } }],
      /off the 1920x1080 page/,
    ],
    [
      "starts a zoom after it ends",
      [{ zoom: 1, at: 3 }],
      /to start at 3\.0 s, after it ends at 2\.5 s/,
    ],
  ];
  for (const [what, edits, message] of cases)
    test(what, () => assert.match(errorOf(edits), message));

  test("keeps a zoom past the next one taking over", () => {
    const cfg = resolveConfig({ edits: [{ zoom: 1, until: 3 }] });
    const zoom = (t: number) =>
      ({
        type: "zoom",
        t,
        target: { cx: 960, cy: 540, scale: 2 },
        duration: 700,
        easing: "smooth",
        source: "manual",
      }) as const;
    const edited = editManifest(
      manifest([zoom(1000), zoom(2000)], { duration: 6000, config: cfg }),
      cfg,
    );
    assert.ok("error" in edited);
    assert.match(edited.error, /keeps zoom 1 until 3\.0 s, but zoom 2 takes over at 2\.0 s/);
  });
});

describe("post-capture timing", () => {
  test("a clear inside a cut ends the picture and both subtitle formats at the splice", () => {
    const cfg = resolveConfig({ output: { fps: 60 }, edits: [{ cut: true, at: 1, until: 2 }] });
    const m = manifest([
      { type: "caption", t: 1500, text: null },
      { type: "caption", t: 100, text: "Before", hold: 3500 },
    ]);
    const { instructions } = planRender(m, cfg);
    assert.equal(instructions[59].caption?.text, "Before");
    assert.ok(instructions.slice(60).every((f) => !f.caption));
    const cues = captionCues(instructions, 60);
    assert.equal(cues[0].end, 1000);
    assert.match(formatSubtitles(cues, "vtt"), /--> 00:00:01\.000/);
    assert.match(formatSubtitles(cues, "srt"), /--> 00:00:01,000/);
  });

  test("detects an exact post-cut boundary without flagging continuous rate changes", () => {
    const ranges = [
      { srcStart: 0, srcEnd: 1000, rate: 1, outStart: 0 },
      { srcStart: 2000, srcEnd: 4000, rate: 2, outStart: 1000 },
    ];
    assert.equal(crossesCut(ranges, 59000 / 60, 2000), true);
    assert.equal(crossesCut(ranges, 2000, 2050), false);
    ranges[1].srcStart = 1000;
    assert.equal(crossesCut(ranges, 59000 / 60, 1000), false);
  });

  test("rejects overflow and impractical plans before frame allocation", () => {
    assert.match(errorOf([{ speed: 1e-308, at: 1, hold: 1 }]), /600000 frames/);
    assert.match(errorOf([{ freeze: true, at: 1, hold: 1e306 }]), /600000 frames/);
    assert.match(errorOf([{ freeze: true, at: 1, hold: 1000000 }]), /600000 frames/);
    assert.throws(
      () => planRender({ ...manifest([]), events: [], duration: 1e15 }, resolveConfig({})),
      /600000 frames/,
    );
  });

  test("resolves steps on the original clock, then cuts, speeds and holds a frame", () => {
    const cfg = resolveConfig({
      output: { fps: 10 },
      audio: { clicks: true },
      edits: [
        { freeze: true, step: "here", hold: 1.5 },
        { speed: 2, at: 1, until: 3 },
        { cut: true, at: 0.2, hold: 0.5 },
        { caption: "Kept", at: 3, hold: 1 },
        { zoom: { x: 300, y: 300, width: 300, height: 300 }, at: 3, until: 3.9 },
      ],
    });
    const m = manifest([
      { type: "step", name: "mark", detail: "here", t: 2000 },
      { type: "sound", t: 500, file: "cut.wav" },
      { type: "say", t: 500, text: "Cut" },
      { type: "mousedown", t: 200, x: 10, y: 10, button: "left" },
      { type: "mousedown", t: 3250, x: 10, y: 10, button: "left" },
      { type: "sound", t: 3250, file: "kept.wav" },
    ]);
    const result = applyEdits(m, cfg);
    assert.ok("manifest" in result);
    assert.deepEqual(
      result.temporal?.map((e) => e.kind),
      ["freeze", "speed", "cut"],
    );
    assert.ok(!result.manifest.events.some((e) => e.type === "say"));
    const plan = planRender(m, cfg);
    assert.equal(plan.outDuration, 4000);
    assert.equal(plan.instructions[2].file, m.frames[Math.floor(700 / 33)].file);
    assert.equal(plan.instructions[10].file, m.frames[Math.floor(2000 / 33)].file);
    assert.equal(plan.instructions[10].file, plan.instructions[24].file);
    assert.equal(plan.instructions[29].caption, null);
    assert.equal(plan.instructions[32].caption?.text, "Kept");
    assert.ok(plan.instructions[36].cam.scale > 1);
    assert.deepEqual(
      plan.sounds.map((x) => x.at),
      [3250],
    );
    assert.deepEqual(
      plan.sfx?.map((x) => x.at),
      [3250],
    );
  });
  test.each([
    [2, 3100],
    [0.5, 5800],
  ])("ramps to %sx and back, with an invertible clock", (speed, duration) => {
    const cfg = resolveConfig({ edits: [{ speed, at: 1, hold: 2, ramp: 0.2 }] });
    const edited = applyEdits(manifest([]), cfg);
    assert.ok("timing" in edited && edited.timing);
    const { ranges, outDuration } = edited.timing;
    assert.equal(outDuration, duration);
    assert.equal(ranges[1].rateEnd, speed);
    for (const t of [1040, 1100, 1200, 2000, 2900, 2990]) {
      assert.ok(Math.abs(outToSource(ranges, sourceToOut(ranges, t)!) - t) < 1e-6);
    }
  });
  test("keeps narration, subtitles and a freeze on the edited clock", () => {
    const cfg = resolveConfig({
      voiceover: true,
      output: { fps: 10 },
      edits: [
        { cut: true, at: 0, until: 1 },
        { speed: 2, at: 1, until: 3 },
        { freeze: true, at: 2.5, hold: 1 },
      ],
    });
    const m = manifest([{ type: "caption", t: 2000, text: "Here", hold: 1000 }]);
    const clips = new Map([["Here", { file: "here.wav", ms: 800 }]]);
    const plan = planRender(m, cfg, null, clips);
    assert.equal(plan.outDuration, 3000);
    assert.deepEqual(
      plan.sounds.map((s) => s.at),
      [500],
    );
    const [cue] = captionCues(plan.instructions, 10);
    assert.equal(cue.start, 600);
    assert.equal(cue.end, 2300); // 240 ms fade, rounded up to the next frame.
    assert.equal(plan.instructions[17].caption?.text, "Here");
  });
  test("shortens a long ramp to fit a short slow motion span", () => {
    const cfg = resolveConfig({ edits: [{ speed: 0.5, at: 1, hold: 0.3, ramp: 1 }] });
    const plan = planRender(manifest([]), cfg);
    assert.equal(plan.outDuration, 4100);
  });
  test("rejects incomplete, empty and conflicting edits", () => {
    assert.match(errorOf([{ cut: true, at: 1 }]), /until or hold/);
    assert.match(errorOf([{ speed: 2, step: 1 }]), /step/);
    assert.match(errorOf([{ speed: 2, at: 1 }]), /until or hold/);
    assert.match(errorOf([{ freeze: true, at: 1 }]), /needs hold/);
    assert.match(errorOf([{ speed: 0, at: 1, hold: 1 }]), /greater than zero/);
    assert.match(
      errorOf([
        { cut: true, at: 1, until: 3 },
        { speed: 2, at: 2, until: 4 },
      ]),
      /overlaps/,
    );
    assert.match(
      errorOf([
        { cut: true, at: 1, until: 3 },
        { freeze: true, at: 1, hold: 1 },
      ]),
      /removed/,
    );
    assert.match(errorOf([{ cut: true, at: 0, until: 6 }]), /entire recording/);
  });
});
