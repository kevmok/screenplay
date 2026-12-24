import { describe, it, test } from "@effect/vitest";
import assert from "node:assert/strict";
import { Effect } from "effect";
import {
  chapterEdits,
  planChapters,
  singleTakeEditError,
  youtubeChapters,
  youtubeStamp,
  type ChapteredTake,
} from "../src/compositor/chapters.js";
import { planRender } from "../src/compositor/render.js";
import { planRedactions } from "../src/compositor/redact.js";
import { loadingIn, redactionsOn } from "../src/runner/chapters.js";
import { resolveConfig } from "../src/config.js";
import { decodeManifestSync } from "../src/schema/manifest.js";
import { decodeTake, findChapter } from "../src/schema/take.js";
import type {
  Edit,
  RecordedEvent,
  RecordingManifest,
  ScenarioConfig,
  UserScenarioConfig,
} from "../src/types.js";
import type { Unedited } from "../src/compositor/edits.js";
import { boxMisses, manifest } from "./helpers.js";

/** Output at 10 fps without motion blur, so frame counts are easy to read. */
const look = (config: UserScenarioConfig = {}) =>
  resolveConfig(
    { output: { fps: 10, width: 640, height: 360, motionBlur: { enabled: false } } },
    config,
  );

/** A chapter's plan as a render makes one, without a voiceover. */
const planOne = (m: RecordingManifest, c: ScenarioConfig, unedited: Unedited) =>
  planRender(m, c, null, null, unedited);

/** A take of these chapters, as the render reads one. */
const take = (chapters: { name: string; manifest: RecordingManifest }[]): ChapteredTake => ({
  dir: "/tmp/take",
  takePath: "/tmp/take/take.json",
  take: {
    version: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    config: resolveConfig(),
    chapters: chapters.map((c, i) => ({
      name: c.name,
      dir: `chapters/0${i + 1}`,
      setup: i > 0,
      status: "recorded" as const,
    })),
  },
  chapters: chapters.map((c, i) => ({
    index: i + 1,
    name: c.name,
    rel: `chapters/0${i + 1}`,
    manifest: c.manifest,
    layout: null,
  })),
  manifest: chapters[0].manifest,
  dropped: false,
  left: [],
});

const at = (x: number, y: number, t = 0): RecordedEvent => ({ type: "mouse", t, x, y });

describe("a take recorded in chapters renders", () => {
  test("each chapter on its own clock, joined in order, with its sounds moved to where it plays", () => {
    const a = manifest([at(100, 100)], { duration: 2000 });
    const b = manifest([at(100, 100), { type: "sound", t: 500, file: "/tmp/chime.wav" }], {
      duration: 3000,
    });
    const plan = planChapters(
      take([
        { name: "Intro", manifest: a },
        { name: "Deploy", manifest: b },
      ]),
      look(),
      planOne,
    );
    assert.equal(plan.instructions.length, 20 + 30);
    assert.match(plan.instructions[0].file, /^chapters\/01\/frames\//);
    assert.match(plan.instructions[20].file, /^chapters\/02\/frames\//);
    assert.deepEqual(plan.chapterStarts, [
      { chapter: 1, name: "Intro", at: 0 },
      { chapter: 2, name: "Deploy", at: 2000 },
    ]);
    assert.deepEqual(
      plan.sounds.map((s) => s.at),
      [2500],
    );
    assert.equal(plan.outDuration, 5000);
  });

  test("a cut keeps the cursor still when the next chapter starts where the last one ended", () => {
    const a = manifest([at(100, 100)], { duration: 2000 });
    const b = manifest([at(100, 100)], { duration: 2000 });
    const plan = planChapters(
      take([
        { name: "A", manifest: a },
        { name: "B", manifest: b },
      ]),
      look(),
      planOne,
    );
    const alone = planRender(b, { ...look(), cards: {} });
    assert.deepEqual(
      plan.instructions.slice(20).map((f) => f.cursor),
      alone.instructions.map((f) => f.cursor),
    );
  });

  test("a cut glides the cursor from where the last chapter left it, ending before the next chapter's first click", () => {
    const a = manifest([at(100, 100)], { duration: 2000 });
    const b = manifest(
      [
        at(500, 300),
        { type: "mousedown", t: 300, x: 500, y: 300, button: "left" },
        { type: "mouseup", t: 400, x: 500, y: 300, button: "left" },
      ],
      { duration: 2000 },
    );
    const plan = planChapters(
      take([
        { name: "A", manifest: a },
        { name: "B", manifest: b },
      ]),
      look(),
      planOne,
    );
    const before = plan.instructions[19].cursor!,
      own = planRender(b, look()).instructions.map((f) => f.cursor!);
    const glide = plan.instructions.slice(20, 24).map((f) => f.cursor!);
    // The first frame of B has the cursor where A left it; it then closes in on B's own.
    assert.deepEqual([glide[0].x, glide[0].y], [before.x, before.y]);
    for (let j = 1; j < 3; j++)
      assert.ok(Math.abs(glide[j].x - own[j].x) < Math.abs(glide[j - 1].x - own[j - 1].x));
    // The click at 300 ms is frame 3, and the cursor is on its own path by then.
    assert.deepEqual([glide[3].x, glide[3].y], [own[3].x, own[3].y]);
  });

  test("a card names the next chapter, fading in over one chapter's last frame and out into the next one's first", () => {
    const a = manifest([at(100, 100)], { duration: 2000 });
    const b = manifest([at(100, 100)], { duration: 2000 });
    const plan = planChapters(
      take([
        { name: "Intro", manifest: a },
        { name: "Deploy", manifest: b },
      ]),
      look({ chapters: { transition: "card" } }),
      planOne,
    );
    // 600 ms of fade in after A, then 1800 ms of card before B: 2400 ms, the default card.
    assert.equal(plan.instructions.length, 20 + 6 + 18 + 20);
    assert.equal(plan.instructions[19].card, null);
    assert.equal(plan.instructions[22].card?.title, "Deploy");
    assert.ok(plan.instructions[22].card!.alpha < 1);
    assert.deepEqual(plan.instructions[26].card, {
      title: "Deploy",
      subtitle: "Chapter 2",
      alpha: 1,
    });
    assert.ok((plan.instructions[43].card?.alpha ?? 0) < 0.2);
    // The card belongs to the chapter it names.
    assert.deepEqual(
      plan.chapterStarts.map((c) => c.at),
      [0, 2600],
    );
  });

  test("the take's intro card opens only the first chapter, and its outro closes only the last", () => {
    const m = () => manifest([at(100, 100)], { duration: 1000 });
    const cards = {
      intro: { title: "Acme", duration: 1000 },
      outro: { title: "Thanks", duration: 1000 },
    };
    const plan = planChapters(
      take([
        { name: "A", manifest: m() },
        { name: "B", manifest: m() },
        { name: "C", manifest: m() },
      ]),
      look({ cards }),
      planOne,
    );
    assert.equal(plan.instructions.length, 10 + 10 + 10 + 10 + 10);
    assert.equal(plan.instructions[0].card?.title, "Acme");
    assert.equal(plan.instructions.at(-1)!.card?.title, "Thanks");
    assert.ok(plan.instructions.slice(10, 40).every((f) => !f.card));
  });

  test("a fade holds both frames and dissolves one into the other, so neither chapter loses time", () => {
    const a = manifest([at(100, 100)], { duration: 2000 });
    const b = manifest([at(100, 100)], { duration: 3000 });
    const plan = planChapters(
      take([
        { name: "A", manifest: a },
        { name: "B", manifest: b },
      ]),
      look({ chapters: { transition: "fade" } }),
      planOne,
    );
    assert.equal(plan.instructions.length, 20 + 5 + 30);
    const fades = plan.instructions.slice(20, 25);
    assert.ok(
      fades.every(
        (f) =>
          f.fade?.from.file === plan.instructions[19].file && f.file === plan.instructions[25].file,
      ),
    );
    const alphas = fades.map((f) => f.fade!.alpha);
    assert.ok(
      alphas.every((x, i) => x > 0 && x < 1 && (i === 0 || x > alphas[i - 1])),
      String(alphas),
    );
    assert.equal(plan.instructions[24].fade && plan.instructions[25].fade, undefined);
    assert.deepEqual(
      plan.chapterStarts.map((c) => c.at),
      [0, 2000],
    );
  });
});

describe("edits in a take recorded in chapters", () => {
  const zoomed = () =>
    manifest(
      [
        at(100, 100),
        {
          type: "zoom",
          t: 500,
          target: { cx: 960, cy: 540, scale: 2 },
          duration: 300,
          easing: "smooth",
          source: "manual",
        },
        { type: "zoomOut", t: 1500, duration: 300, easing: "smooth", source: "manual" },
      ],
      { duration: 2500 },
    );
  const chapters = () =>
    take([
      { name: "Intro", manifest: manifest([at(100, 100)], { duration: 1000 }) },
      { name: "Deploy", manifest: zoomed() },
    ]);
  const errorOf = (edits: Edit[]) => {
    const edited = chapterEdits(chapters(), look({ edits }));
    assert.ok("error" in edited, "the edit was made");
    return edited.error;
  };

  test("number zooms within their chapter, and time them in seconds into it", () => {
    const edited = chapterEdits(
      chapters(),
      look({ edits: [{ chapter: "deploy", zoom: 1, remove: true }] }),
    );
    assert.ok(!("error" in edited), "error" in edited ? edited.error : "");
    const { zooms } = edited as { zooms: import("../src/compositor/chapters.js").ChapterZoom[] };
    assert.deepEqual(
      zooms.map((z) => [z.chapter, z.zoom, z.at, z.until, z.edit, z.removed]),
      [[2, 1, 0.5, 1.5, "edits[0]", true]],
    );
  });

  test("take a zoom out of its chapter only", () => {
    const plan = planChapters(
      chapters(),
      look({ edits: [{ chapter: 2, zoom: 1, remove: true }] }),
      planOne,
    );
    assert.ok(plan.instructions.every((f) => f.cam.scale === plan.instructions[0].cam.scale));
  });

  test("name the edit by its place in the look when it can't be made", () => {
    const edits = [
      { chapter: 1, at: 0.1, until: 0.5, box: { x: 0, y: 0, width: 400, height: 300 } },
      { chapter: "Deploy", zoom: 4, remove: true as const },
    ];
    assert.deepEqual(
      errorOf(edits),
      `In chapter 2 "Deploy", edits[1] names zoom 4, but the take has 1 zoom, numbered in the render's zooms list.`,
    );
  });

  test("need a chapter, one the take has", () => {
    assert.match(errorOf([{ zoom: 1, remove: true }]), /^edits\[0\] doesn't say which chapter/);
    assert.equal(
      errorOf([{ chapter: "Rollback", zoom: 1, remove: true }]),
      `edits[0] names chapter "Rollback", but the take's chapters are 1 "Intro", 2 "Deploy".`,
    );
  });

  test("in a single take, an edit that names a chapter is refused", () => {
    assert.match(
      singleTakeEditError(look({ edits: [{ chapter: 2, zoom: 1, remove: true }] }))!,
      /edits\[0\] names chapter 2, but this take was not recorded in chapters/,
    );
    assert.equal(singleTakeEditError(look({ edits: [{ zoom: 1, remove: true }] })), undefined);
  });
});

describe("the YouTube chapter list", () => {
  const starts = (...ats: number[]) =>
    ats.map((a, i) => ({ chapter: i + 1, name: `Part ${i + 1}`, at: a }));

  test("lists each chapter at its start, the first at 0:00", () => {
    assert.deepEqual(youtubeChapters(starts(0, 12.7, 75.2), 100), {
      list: "0:00 Part 1\n0:12 Part 2\n1:15 Part 3",
    });
  });

  test("is not written for fewer than 3 chapters, or one shorter than 10 s, and says why", () => {
    assert.deepEqual(youtubeChapters(starts(0, 20), 40), {
      skipped: "YouTube shows chapters only when there are 3 or more, and this video has 2",
    });
    assert.deepEqual(youtubeChapters(starts(0, 12, 21), 40), {
      skipped:
        'chapter 2 "Part 2" lasts 9 s in the video, and YouTube needs every chapter to last 10 s or more',
    });
    // The last chapter runs to the end of the video.
    assert.match(
      (youtubeChapters(starts(0, 12, 24), 30) as { skipped: string }).skipped,
      /^chapter 3 "Part 3" lasts 6 s/,
    );
  });

  test("writes hours past an hour", () => {
    assert.equal(youtubeStamp(3725.9), "1:02:05");
    assert.equal(youtubeStamp(59), "0:59");
  });
});

describe("take.json", () => {
  it.effect("names the key a hand edit broke", () =>
    Effect.gen(function* () {
      const json = {
        version: 1,
        createdAt: "x",
        updatedAt: "x",
        config: {},
        chapters: [{ name: "Intro", setup: false, status: "done" }],
      };
      const error = yield* Effect.flip(decodeTake(json, "rec/take.json"));
      assert.equal(
        error.message,
        `rec/take.json is not valid: chapters[0].status must be "recorded", "failed" or "pending", not "done".`,
      );
    }),
  );

  test("chapters are found by name, number, or name in any case", () => {
    const list = [{ name: "Intro" }, { name: "Promote to production" }, { name: "2024" }];
    assert.equal(findChapter(list, "Promote to production"), 1);
    assert.equal(findChapter(list, "2"), 1);
    assert.equal(findChapter(list, 3), 2);
    assert.equal(findChapter(list, "2024"), 2);
    assert.equal(findChapter(list, "promote TO production"), 1);
    assert.equal(findChapter(list, "Rollback"), undefined);
    assert.equal(findChapter(list, 4), undefined);
  });

  test("a single take's manifest from before chapters existed decodes with the default transition", () => {
    const old = JSON.parse(JSON.stringify(manifest([at(100, 100)])));
    delete old.config.chapters;
    assert.deepEqual(decodeManifestSync(old).config.chapters, {
      transition: "cut",
      parallel: true,
    });
  });
});

describe("redactions across chapters", () => {
  test("a chapter's manifest keeps the redactions still on as it starts, where their elements last were", () => {
    const at = (y: number) => ({ x: 100, y, width: 400, height: 40 });
    const run: RecordedEvent[] = [
      { type: "redact", t: 100, id: "r1", target: ".name" },
      { type: "track", t: 120, id: "r1", rects: [at(500)] },
      { type: "redact", t: 200, id: "r2", target: ".total" },
      { type: "track", t: 210, id: "r2", rects: [at(700)] },
      { type: "unredact", t: 300, id: "r2" },
      { type: "track", t: 400, id: "r1", rects: [at(300)] },
      // The second chapter starts here; its element does not move again.
      { type: "mouse", t: 5000, x: 0, y: 0 },
    ];
    const carried = redactionsOn(run, 6);
    assert.deepEqual(
      carried.map((e) => [e.type, e.t]),
      [
        ["redact", 100],
        ["track", 400],
      ],
    );

    const cfg = resolveConfig();
    const chapter2 = manifest(
      [...carried, ...run.slice(6)].map((e) => ({ ...e, t: e.t - 5000 })),
      { config: cfg },
    );
    // Frames from the chapter's start on hide where the element was when the chapter began.
    assert.deepEqual(
      planRedactions(chapter2, cfg)
        .at(0, 0)
        .map((r) => r.y),
      [297],
    );
    assert.deepEqual(
      planRedactions(chapter2, cfg)
        .at(2000, 2000)
        .map((r) => r.y),
      [297],
    );
  });

  test("a look's box hides what screenplay frame --chapter showed between its times, after a card and a zoom the look adds", () => {
    // 1 s into chapter 2 is 8 s into its wait played at 8x, counted from the chapter's start
    // without cards and without edits, as screenplay frame --chapter counts it. The card
    // before the chapter and a zoom added in it both move the lapse later in the video.
    const lapse = manifest(
      [at(10, 10), { type: "idle", t: 0, end: 10_000, reason: "build", edit: 8 }],
      { duration: 10_000 },
    );
    const ct = take([
      { name: "Intro", manifest: manifest([at(10, 10)], { duration: 2000 }) },
      { name: "Build", manifest: lapse },
    ]);
    const cfg = look({
      output: { fps: 60 },
      chapters: { transition: "card" },
      redact: { boxes: [{ box: { x: 100, y: 100, width: 200, height: 40 }, from: 1, until: 1.1 }] },
      edits: [{ chapter: 2, at: 0.2, until: 0.6, box: { x: 0, y: 0, width: 960, height: 540 } }],
    });
    const plan = planChapters(ct, cfg, planOne);
    const misses = boxMisses(
      plan.instructions.filter((f) => f.file.startsWith("chapters/02/")),
      8000,
      8800,
    );
    assert.ok(misses.inside > 0, "chapter 2 shows no frame between the box's times");
    assert.deepEqual(misses.showing, [], "frames left showing");
    assert.deepEqual(misses.hidden, [], "frames hidden outside the box's times");
  });
});

describe("loading spans across chapters", () => {
  test("each chapter gets the spans on screen during it, cut to it, and its plan speeds them up", () => {
    const run: RecordedEvent[] = [
      { type: "mouse", t: 100, x: 0, y: 0 },
      // Logged after the session's events, as a take logs them: one inside chapter 1, one across the cut.
      { type: "loading", t: 1000, end: 3000, what: ".spinner" },
      { type: "loading", t: 4500, end: 7000, what: "aria-busy" },
    ];
    assert.deepEqual(
      loadingIn(run, 0, 5000).map((e) => e.type === "loading" && [e.t, e.end]),
      [
        [1000, 3000],
        [4500, 5000],
      ],
    );
    assert.deepEqual(
      loadingIn(run, 5000, 9000).map((e) => e.type === "loading" && [e.t, e.end]),
      [[5000, 7000]],
    );

    const a = manifest([at(100, 100), { type: "loading", t: 500, end: 2500, what: ".spinner" }], {
      duration: 3000,
    });
    const b = manifest([at(100, 100)], { duration: 2000 });
    const plan = planChapters(
      take([
        { name: "Intro", manifest: a },
        { name: "Deploy", manifest: b },
      ]),
      look(),
      planOne,
    );
    assert.equal(plan.loading.length, 1);
    assert.ok(plan.outDuration < 5000, `${plan.outDuration} ms, shorter than the 5000 recorded`);
  });
});
