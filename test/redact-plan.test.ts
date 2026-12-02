import { test } from "vitest";
import assert from "node:assert/strict";
import { createCanvas } from "@napi-rs/canvas";
import { layout, planRender } from "../src/compositor/render.js";
import { planRedactions, typingHidden } from "../src/compositor/redact.js";
import { makePatch } from "../src/compositor/redact-pixels.js";
import { keyLabels, planKeyToasts, stepTile } from "../src/compositor/plan.js";
import { calloutPlacer, calloutsAt, planCallouts } from "../src/compositor/callouts.js";
import { resolveConfig } from "../src/config.js";
import { decodeUserConfigSync } from "../src/schema/config.js";
import { decodeManifestSync } from "../src/schema/manifest.js";
import type { RecordedEvent } from "../src/types.js";
import { pageSelector } from "../src/runner/track.js";
import { boxMisses, manifest } from "./helpers.js";

const row = (y: number) => ({ x: 100, y, width: 200, height: 20 });

test("a redaction hides where its element was over the last 50 ms, so a scroll can only over-cover", () => {
  const cfg = resolveConfig();
  const m = manifest(
    [
      { type: "redact", t: 100, id: "r1", target: ".name" },
      { type: "track", t: 100, id: "r1", rects: [row(500)] },
      { type: "track", t: 1000, id: "r1", rects: [row(480)] },
      { type: "track", t: 1016, id: "r1", rects: [row(450)] },
      { type: "track", t: 1033, id: "r1", rects: [row(420)] },
    ],
    { config: cfg },
  );
  const at = planRedactions(m, cfg).at;
  // Before the element moved, it is where it was first reported.
  assert.deepEqual(
    at(500, 500).map((r) => r.y),
    [497],
  );
  // Mid-scroll, every place it held in the window, padded by 3 px: where it was as the window
  // opened (from t=100 until it moved at 1000), and each place since.
  assert.deepEqual(
    at(1040, 1040).map((r) => r.y),
    [497, 477, 447, 417],
  );
  assert.equal(at(1040, 1040)[0].style, "blur");
  assert.equal(at(1040, 1040)[0].amount, 12);
});

test("a deterministic frame hides where its own report put the element, though the report is stamped a fraction of a ms after it", () => {
  // At 30 fps the frame drawn at 133.33 ms of page time is named 133, and the page's report of
  // that frame came back as 133.667: the element had jumped from x=20 to x=200.
  const cfg = resolveConfig();
  const box = (x: number) => ({ x, y: 20, width: 40, height: 25 });
  const m = manifest(
    [
      { type: "redact", t: 0, id: "r1", target: "#secret" },
      { type: "track", t: 100, id: "r1", rects: [box(20)] },
      { type: "track", t: 133.667, id: "r1", rects: [box(200)] },
      { type: "track", t: 166.667, id: "r1", rects: [box(110)] },
    ],
    { config: cfg },
  );
  // Padded by 3 px. The next frame's report is left to the next frame.
  assert.deepEqual(
    planRedactions(m, cfg)
      .at(133, 133)
      .map((r) => r.x),
    [17, 197],
  );
});

test("a redaction starts and ends by when the frame is shown, not when it was captured", () => {
  const cfg = resolveConfig();
  const m = manifest(
    [
      { type: "redact", t: 1000, id: "r1", target: ".pnl", style: "solid" },
      { type: "track", t: 1010, id: "r1", rects: [row(300)] },
      { type: "unredact", t: 3000, id: "r1" },
    ],
    { config: cfg },
  );
  const at = planRedactions(m, cfg).at;
  // A page that has not repainted shows a frame from before redact(): it is hidden all the same.
  assert.deepEqual(
    at(200, 1500).map((r) => [r.y, r.style]),
    [[297, "solid"]],
  );
  assert.equal(at(200, 900).length, 0);
  assert.equal(at(200, 3100).length, 0);
});

test("the look's boxes hide part of any take between their times, and redact: false shows everything", () => {
  const base = {
    redact: { boxes: [{ box: { x: 10, y: 20, width: 300, height: 40 }, from: 1, until: 2 }] },
  };
  const cfg = resolveConfig(base);
  const m = manifest(
    [
      { type: "redact", t: 0, id: "r1", target: "h1" },
      { type: "track", t: 0, id: "r1", rects: [row(50)] },
    ],
    { config: cfg },
  );
  const plan = planRedactions(m, cfg);
  assert.equal(plan.at(1500, 1500).length, 2);
  assert.equal(plan.at(2500, 2500).length, 1);
  assert.equal(planRedactions(m, resolveConfig(base, { redact: false })).at(1500, 1500).length, 0);
});

test("a look's box hides what screenplay frame showed between its times, whatever zooms the look adds", () => {
  // A 10 s wait at 8x: 1 s into the video is 8 s into the take. A zoom added before then moves in
  // real time, so the lapse plays later in the video; the box stays on the moments it was read
  // off, because its times are on the clock without edits.
  const m = manifest(
    [
      { type: "mouse", t: 0, x: 10, y: 10 },
      { type: "idle", t: 0, end: 10_000, reason: "build", edit: 8 },
    ],
    { duration: 10_000 },
  );
  const cfg = resolveConfig({
    output: { fps: 60, motionBlur: { enabled: false } },
    redact: { boxes: [{ box: { x: 100, y: 100, width: 200, height: 40 }, from: 1, until: 1.1 }] },
    edits: [{ at: 0.2, until: 0.6, box: { x: 0, y: 0, width: 960, height: 540 } }],
  });
  assert.deepEqual(planRedactions(m, cfg).at(7900, 7900).length, 0);
  assert.deepEqual(planRedactions(m, cfg).at(8415, 8415).length, 1);
  const misses = boxMisses(planRender(m, cfg).instructions, 8000, 8800);
  assert.ok(misses.inside > 0, "the video shows no frame between the box's times");
  assert.deepEqual(misses.showing, [], "frames left showing");
  assert.deepEqual(misses.hidden, [], "frames hidden outside the box's times");
});

test("a step's tile hides what was redacted by when it is shown, though the page painted that frame before", () => {
  const cfg = resolveConfig();
  const m = manifest(
    [
      { type: "redact", t: 477, id: "r1", target: "#secret" },
      { type: "track", t: 477, id: "r1", rects: [row(300)] },
    ],
    { config: cfg },
  );
  // A page that held still: Chromium sent its last frame at 80 ms, long before redact().
  m.frames = [
    { t: 0, file: "a.jpg" },
    { t: 80, file: "b.jpg" },
  ];
  const tile = stepTile(m, planRedactions(m, cfg), 480);
  assert.equal(tile.frame.file, "b.jpg");
  assert.deepEqual(
    tile.rects.map((r) => r.y),
    [297],
  );
  // A step before the redaction shows the same frame, with nothing hidden.
  assert.equal(stepTile(m, planRedactions(m, cfg), 100).rects.length, 0);
});

test("a step's tile stays inside its recording segment, so what the scenario does off camera never uncovers it", () => {
  const cfg = resolveConfig();
  const redacted: RecordedEvent[] = [
    { type: "redact", t: 100, id: "r1", target: "#secret" },
    { type: "track", t: 100, id: "r1", rects: [row(300)] },
  ];
  // caption(), stopRecording(), unredact(), all in the same millisecond. The take keeps frames
  // for 100 ms past the stop.
  const stopped = manifest(redacted, { config: cfg, duration: 1000 });
  stopped.events.push({ type: "unredact", t: 1000, id: "r1" });
  stopped.frames.push({ t: 1023, file: "after1.jpg" }, { t: 1056, file: "after2.jpg" });
  const last = stepTile(stopped, planRedactions(stopped, cfg), 990);
  assert.ok(last.frame.t <= 1000, `the tile shows ${last.frame.file}, captured after the stop`);
  assert.deepEqual(
    last.rects.map((r) => r.y),
    [297],
  );

  // A step just before a pause, unredacted while paused.
  const paused = manifest(
    [
      ...redacted,
      { type: "recording", t: 2000, state: "pause" },
      { type: "unredact", t: 2050, id: "r1" },
      { type: "recording", t: 3000, state: "resume" },
    ],
    { config: cfg },
  );
  const before = stepTile(paused, planRedactions(paused, cfg), 1950);
  assert.ok(before.frame.t <= 2000, `the tile shows ${before.frame.file}, captured while paused`);
  assert.deepEqual(
    before.rects.map((r) => r.y),
    [297],
  );

  // The take's last step, with the recording running to its end and a look's box until then.
  const boxed = resolveConfig({ redact: { boxes: [{ box: row(10), until: 4 }] } });
  const open = manifest([], { config: boxed, duration: 4000 });
  open.events.pop();
  assert.equal(stepTile(open, planRedactions(open, boxed), 3950).rects.length, 1);
});

test("the key overlay leaves out what a take typed while anything was redacted, though the take logged the keys", () => {
  const cfg = resolveConfig({
    keys: { mode: "all" },
    redact: { boxes: [{ box: row(10), from: 5, until: 6 }] },
  });
  const key = (t: number, k: string, source: "type" | "press" = "type"): RecordedEvent => ({
    type: "key",
    t,
    key: k,
    x: 0,
    y: 0,
    source,
  });
  const m = manifest(
    [
      key(100, "o"),
      key(150, "k"),
      { type: "redact", t: 1000, id: "r1", target: "#secret" },
      key(1100, "S"),
      key(1150, "E"),
      key(1200, "Backspace"),
      key(1250, "x", "press"),
      key(1300, "Enter", "press"),
      { type: "unredact", t: 2000, id: "r1" },
      key(3000, "h"),
      key(3050, "i"),
      // Under one of the look's boxes.
      key(5500, "p"),
      key(5550, "w"),
    ],
    { config: cfg, duration: 8000 },
  );
  const toasts = planKeyToasts(m.events, cfg, typingHidden(m, cfg));
  const typed = toasts.flatMap((t) =>
    t.kind === "text" ? [t.chars.map((c) => c.ch).join("")] : [],
  );
  assert.deepEqual(typed, ["ok", "hi"]);
  // A key pressed is no secret typed: it still shows.
  const keys = toasts.flatMap((t) => (t.kind === "shortcut" ? t.groups : []));
  assert.deepEqual(keys, [keyLabels("Enter", cfg.keys.platform)]);
  // So does everything with nothing redacted.
  assert.equal(
    planKeyToasts(m.events, cfg).flatMap((t) => (t.kind === "text" ? t.chars : [])).length,
    10,
  );
});

test("the key overlay leaves out a key pressed by its code while anything was redacted, when it types a character", () => {
  const cfg = resolveConfig({ keys: { mode: "all" } });
  const press = (t: number, k: string): RecordedEvent => ({
    type: "key",
    t,
    key: k,
    x: 0,
    y: 0,
    source: "press",
  });
  // As a take recorded before the session hid them logged them.
  const m = manifest(
    [
      { type: "redact", t: 1000, id: "r1", target: "#secret" },
      ...[
        "KeyS",
        "KeyE",
        "KeyC",
        "KeyR",
        "KeyE",
        "KeyT",
        "Shift+Digit1",
        "Space",
        "Numpad4",
        "Shift++",
      ].map((k, i) => press(1100 + 40 * i, k)),
      press(1600, "Control+KeyA"),
      press(1650, "Enter"),
      { type: "unredact", t: 2000, id: "r1" },
      press(3000, "KeyO"),
    ],
    { config: cfg },
  );
  const toasts = planKeyToasts(m.events, cfg, typingHidden(m, cfg));
  assert.deepEqual(
    toasts.flatMap((t) => (t.kind === "text" ? t.chars : [])),
    [],
  );
  // A shortcut or a named key is no secret typed, and a code pressed once nothing is redacted shows.
  const keys = toasts.flatMap((t) => (t.kind === "shortcut" ? t.groups : []));
  assert.deepEqual(
    keys,
    ["Control+KeyA", "Enter", "KeyO"].map((k) => keyLabels(k, cfg.keys.platform)),
  );
});

test("the frames to draw carry the redaction in composition px", () => {
  const cfg = resolveConfig({ redact: { style: "pixelate", amount: 20 } });
  const m = manifest(
    [
      { type: "redact", t: 0, id: "r1", target: "h1" },
      { type: "track", t: 0, id: "r1", rects: [row(50)] },
    ],
    { config: cfg },
  );
  const f = planRender(m, cfg).instructions[30];
  const k = layout(cfg, 1920, 1080).content.w / 1920;
  assert.equal(f.redact!.length, 1);
  assert.equal(f.redact![0].style, "pixelate");
  assert.ok(Math.abs(f.redact![0].w - 206 * k) < 1e-6);
  assert.ok(Math.abs(f.redact![0].amount - 20 * k) < 1e-6);
});

test("layers' redaction targets add up, and false turns it off", () => {
  const scenario = resolveConfig({ redact: [".name"] }, { redact: { style: "solid" } });
  assert.deepEqual(scenario.redact, { targets: [".name"], style: "solid" });
  assert.deepEqual(resolveConfig({ redact: [".name"] }, { redact: [{ text: "Acme" }] }).redact, {
    targets: [".name", { text: "Acme" }],
  });
  assert.equal(resolveConfig({ redact: [".name"] }, { redact: false }).redact, false);
  assert.throws(() => decodeUserConfigSync({ redact: { style: "smudge" } }), /redact/);
  assert.throws(
    () =>
      decodeUserConfigSync({ redact: { boxes: [{ box: { x: 0, y: 0, width: 0, height: 4 } }] } }),
    /redact/,
  );
  decodeUserConfigSync({ redact: [".a", { role: "cell", name: "Acme" }, { text: /acme/i }] });
});

test("a redaction's selector is read as the page can follow it, and a Playwright-only one as nothing", () => {
  assert.equal(pageSelector("css=.customer-name"), ".customer-name");
  assert.equal(pageSelector(" .list li "), ".list li");
  assert.equal(pageSelector('a[href="x=y"]'), 'a[href="x=y"]');
  assert.equal(pageSelector('[title=">>"]'), '[title=">>"]');
  assert.deepEqual(pageSelector("text=Acme Corp"), { text: "Acme Corp", exact: false });
  assert.deepEqual(pageSelector('text="Acme Corp"'), { text: "Acme Corp", exact: true });
  assert.deepEqual(pageSelector("'Acme'"), { text: "Acme", exact: true });
  assert.deepEqual(pageSelector("text=/acme/i"), { text: /acme/i });
  for (const s of [
    ".list >> li",
    "css=.a >> text=b",
    "xpath=//h1",
    "//h1",
    "role=button[name=Pay]",
    "data-testid=total",
    "nth=0",
  ])
    assert.equal(pageSelector(s), null, s);
});

test("the manifest takes the new events", () => {
  const m = manifest([
    { type: "redact", t: 1, id: "r1", target: ".a", amount: 8 },
    { type: "track", t: 2, id: "r1", rects: [row(1)] },
    { type: "unredact", t: 3, id: "r1" },
    { type: "callout", t: 4, id: "c1", target: "#b", text: "Here", style: "box", side: "left" },
    { type: "calloutOff", t: 5, id: "c1" },
  ]);
  assert.equal(decodeManifestSync(JSON.parse(JSON.stringify(m))).events.length, m.events.length);
});

test("a blurred, pixelated or solid patch keeps no detail finer than its amount", () => {
  // Black and white stripes one pixel wide: text at its finest.
  const img = createCanvas(400, 100);
  const g = img.getContext("2d");
  for (let x = 0; x < 400; x++) {
    g.fillStyle = x % 2 ? "#000" : "#fff";
    g.fillRect(x, 0, 1, 100);
  }
  for (const style of ["blur", "pixelate", "solid"] as const) {
    const patch = makePatch(img, { x: 50, y: 20, w: 300, h: 60 }, style, 24, (w, h) =>
      createCanvas(w, h),
    )!;
    const out = createCanvas(300, 60);
    const o = out.getContext("2d");
    o.imageSmoothingEnabled = patch.smooth;
    o.drawImage(patch.canvas, 0, 0, 300, 60);
    const px = o.getImageData(0, 0, 300, 60).data;
    let lo = 255,
      hi = 0;
    for (let i = 0; i < px.length; i += 4) {
      lo = Math.min(lo, px[i]);
      hi = Math.max(hi, px[i]);
    }
    assert.ok(hi - lo < 24, `${style}: values from ${lo} to ${hi}`);
  }
});

const callout = (
  id: string,
  t: number,
  text: string,
  rect: { x: number; y: number; width: number; height: number } | null,
  extra: Partial<Extract<RecordedEvent, { type: "callout" }>> = {},
): RecordedEvent[] => [
  { type: "callout", t, id, target: id, text, ...extra },
  { type: "track", t, id, rects: rect ? [rect] : [] },
];

test("a callout fades in, follows its element, and goes when its element does", () => {
  const cfg = resolveConfig();
  const events: RecordedEvent[] = [
    ...callout("c1", 1000, "Here", { x: 100, y: 100, width: 50, height: 20 }),
    { type: "track", t: 2000, id: "c1", rects: [{ x: 100, y: 60, width: 50, height: 20 }] },
    { type: "track", t: 3000, id: "c1", rects: [] },
  ];
  const spans = planCallouts(events, cfg);
  assert.equal(calloutsAt(spans, 500, 500).length, 0);
  const fading = calloutsAt(spans, 1050, 1050)[0];
  assert.ok(fading.alpha > 0 && fading.alpha < 1);
  assert.equal(calloutsAt(spans, 1500, 1500)[0].alpha, 1);
  assert.equal(calloutsAt(spans, 2020, 2020)[0].rect.y, 60);
  // Scrolled away: no label pointing at nothing.
  assert.equal(calloutsAt(spans, 3020, 3020).length, 0);
});

test("labels go on the side with room, keep it while it fits, and stay clear of each other", () => {
  const cfg = resolveConfig();
  const spans = planCallouts(
    [
      ...callout("c1", 0, "First label", null),
      ...callout("c2", 0, "Second label", null, { side: "top" }),
    ],
    cfg,
  );
  const place = calloutPlacer(1920, 1080, 28, 600);
  // Near the top edge, a label cannot go above.
  const [a] = place([{ span: spans[0], box: { x: 900, y: 10, w: 120, h: 40 } }]);
  assert.equal(a.side, "bottom");
  // Moved down the frame, it keeps its side rather than jumping to the top.
  assert.equal(
    place([{ span: spans[0], box: { x: 900, y: 500, w: 120, h: 40 } }])[0].side,
    "bottom",
  );
  // Two elements side by side, both asking for the top: the second label moves along until clear.
  const two = calloutPlacer(
    1920,
    1080,
    28,
    600,
  )([
    { span: spans[1], box: { x: 900, y: 500, w: 60, h: 30 } },
    { span: { ...spans[1], id: "c3" }, box: { x: 980, y: 500, w: 60, h: 30 } },
  ]);
  assert.equal(two[0].side, "top");
  assert.ok(two[1].side !== "top" || two[1].shift !== 0, JSON.stringify(two));
});
