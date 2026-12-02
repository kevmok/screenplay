import { beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Cause, Effect, Exit } from "effect";
import { chromium } from "playwright";
import { dryRun, record, type DryRunResult, type RecordResult } from "../src/runner/index.js";
import { renderRecording, type RenderResult } from "../src/compositor/render.js";
import { defineScenario } from "../src/scenario.js";
import type { StepError } from "../src/errors.js";
import type { RecordedEvent, RecordingManifest } from "../src/types.js";
import type { ChapterSelection } from "../src/runner/chapters.js";
import type { TakeManifest } from "../src/schema/take.js";

const hasChromium = existsSync(chromium.executablePath());

/** A counter the page keeps until it reloads: a chapter that starts where another ends can tell. */
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Counter</title>
<style>body { font-family: system-ui, sans-serif; margin: 40px; } button { margin: 8px; padding: 8px 16px; }</style></head>
<body><button onclick="n.textContent = 'Count: ' + (++window.count)">Add</button>
<button style="margin-left: 300px">Elsewhere</button>
<p role="status" id="n">Count: 0</p><script>window.count = 0;</script></body></html>`;

const button = (name: string) => ({ role: "button", name }) as const;

describe.skipIf(!hasChromium)("a scenario recorded in chapters", () => {
  let dir: string;
  let url: string;
  let out: string;
  let failTwo = true;
  const logs: string[] = [];
  const scenario = defineScenario(
    {
      name: "counter",
      viewport: { width: 640, height: 400, deviceScaleFactor: 1 },
      zoom: { auto: false },
      browser: { timeout: 1500 },
      output: { width: 320, height: 200, fps: 10, workers: 2, motionBlur: { enabled: false } },
    },
    async (s) => {
      await s.goto(url);
      await s.chapter("One", async () => {
        await s.click(button("Add"));
        await s.wait(300);
      });
      await s.chapter("Two", { setup: () => s.goto(url) }, async () => {
        await s.click(button("Add"));
        await s.click(button("Add"));
        if (failTwo) await s.click(button("Missing"));
        await s.waitFor({ text: "Count: 2" });
      });
      // No setup: it needs the count chapter 2 leaves.
      await s.chapter("Three", async () => {
        await s.click(button("Add"));
        await s.waitFor({ text: "Count: 3" });
        await s.move(button("Elsewhere"));
      });
      await s.chapter("Four", { setup: () => s.goto(url) }, async () => {
        await s.click(button("Add"));
        await s.wait(300);
      });
    },
  );
  const take = (chapters?: ChapterSelection) => Effect.runPromiseExit(record(scenario, { outDir: out, session: false, chapters, scenarioFile: "counter.ts", log: (l) => void logs.push(l) }));
  const takeJson = (): TakeManifest => JSON.parse(readFileSync(join(out, "take.json"), "utf8"));
  const chapterManifest = (n: number): RecordingManifest => JSON.parse(readFileSync(join(out, takeJson().chapters[n - 1].dir!, "manifest.json"), "utf8"));
  const pointer = (events: RecordedEvent[]) => events.filter((e): e is Extract<RecordedEvent, { type: "mouse" }> => e.type === "mouse");

  const ok = <A>(exit: Exit.Exit<A, unknown>): A => {
    if (Exit.isFailure(exit)) assert.fail(String(Cause.squash(exit.cause)));
    return exit.value;
  };

  /**
   * The runs, in order, each building on the take the one before left: a full run whose chapter 2
   * fails, then chapters recorded again one way after another, a render, and the runs that fail.
   */
  const runs = {} as {
    first: Exit.Exit<RecordResult, unknown>;
    afterFirst: TakeManifest;
    firstFolders: string[];
    failedFrames: number;
    oneRecordedAt?: string;
    two: Exit.Exit<RecordResult, unknown>;
    three: Exit.Exit<RecordResult, unknown>;
    threeLog: string[];
    afterThree: TakeManifest;
    four: Exit.Exit<RecordResult, unknown>;
    cursor: { ended: number[]; started: number[] };
    rest: Exit.Exit<RecordResult, unknown>;
    afterRest: TakeManifest;
    rendered: RenderResult;
    layouts: boolean[];
    takeLayout: boolean;
    named: RenderResult;
    unknown: Exit.Exit<RecordResult, unknown>;
    dry: DryRunResult;
    stray: Exit.Exit<RecordResult, unknown>;
    badSetup: Exit.Exit<RecordResult, unknown>;
    badSetupTake: TakeManifest;
  };
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "screenplay-chapters-"));
    writeFileSync(join(dir, "counter.html"), PAGE);
    url = pathToFileURL(join(dir, "counter.html")).href;
    out = join(dir, "take");

    runs.first = await take();
    runs.afterFirst = takeJson();
    runs.firstFolders = readdirSync(join(out, "chapters")).sort();
    runs.failedFrames = chapterManifest(2).frames.length;
    runs.oneRecordedAt = takeJson().chapters[0].recordedAt;

    failTwo = false;
    runs.two = await take({ only: ["two"] });
    logs.length = 0;
    runs.three = await take({ only: [3] });
    runs.threeLog = [...logs];
    runs.afterThree = takeJson();

    runs.four = await take({ from: "Four" });
    const ended = pointer(chapterManifest(3).events).at(-1)!;
    const recording = chapterManifest(4).events.findIndex((e) => e.type === "recording" && e.state === "start");
    const started = pointer(chapterManifest(4).events.slice(recording))[0];
    runs.cursor = { ended: [ended.x, ended.y], started: [started.x, started.y] };

    // As a take stopped in chapter 2 lists it: only the chapters it reached.
    const stopped = takeJson();
    writeFileSync(join(out, "take.json"), JSON.stringify({ ...stopped, chapters: stopped.chapters.slice(0, 2) }));
    runs.rest = await take({ from: 2 });
    runs.afterRest = takeJson();

    runs.rendered = await renderRecording({ recordingDir: out, contactSheet: false });
    // Each chapter's log opens with the page as the chapter began, at its first moment.
    runs.layouts = takeJson().chapters.map((c) => JSON.parse(readFileSync(join(out, c.dir!, "layout.jsonl"), "utf8").split("\n")[1]).t === 0);
    runs.takeLayout = existsSync(join(out, "layout.jsonl"));
    // A zoom onto an element by its name, found in that chapter's own layout log.
    runs.named = await renderRecording({ recordingDir: out, contactSheet: false, config: { camera: [{ chapter: "Two", zoom: { role: "button", name: "Add" }, at: 0.1, until: 0.4 }] } });
    runs.unknown = await take({ only: ["Five"] });
    runs.dry = await Effect.runPromise(dryRun(scenario, { outDir: join(dir, "dry"), session: false, fast: true }));
    const stray = defineScenario({ name: "stray", viewport: { width: 640, height: 400, deviceScaleFactor: 1 } }, async (s) => {
      await s.goto(url);
      await s.chapter("One", async () => void (await s.wait(100)));
      await s.startRecording();
    });
    runs.stray = await Effect.runPromiseExit(record(stray, { outDir: join(dir, "stray"), session: false }));
    // A chapter whose setup can't find what the chapter starts from.
    const wrongStart = defineScenario({ name: "wrong-start", viewport: { width: 640, height: 400, deviceScaleFactor: 1 } }, async (s) => {
      await s.goto(url);
      await s.chapter("One", async () => void (await s.click(button("Add"))));
      await s.chapter("Two", { setup: () => s.waitFor({ text: "Count: 9" }, { timeout: 500 }) }, async () => void (await s.click(button("Add"))));
    });
    runs.badSetup = await Effect.runPromiseExit(record(wrongStart, { outDir: join(dir, "wrong-start"), session: false, scenarioFile: "wrong-start.ts" }));
    runs.badSetupTake = JSON.parse(readFileSync(join(dir, "wrong-start", "take.json"), "utf8"));
  }, 180_000);

  test("a failed chapter fails the record, keeps the others, and says how to record it and the chapter that needs it", () => {
    assert.ok(Exit.isFailure(runs.first));
    const error = Cause.squash(runs.first.cause) as StepError;
    assert.equal(error._tag, "StepError");
    const { message } = error;
    assert.match(message, /^Chapter 2 "Two" failed: /);
    assert.match(message, /\nChapter 3 "Three" was not recorded: it has no setup, so it starts where chapter 2 "Two" ends, which failed\.\n/);
    assert.match(message, /\nKept in .*: chapters 1 "One", 4 "Four"\.\n/);
    assert.match(message, /\nRecord them again: screenplay record counter\.ts --chapter 2 --chapter 3 -o .*take$/);
    assert.deepEqual(runs.afterFirst.chapters.map((c) => [c.name, c.setup, c.status]), [["One", false, "recorded"], ["Two", true, "failed"], ["Three", false, "pending"], ["Four", true, "recorded"]]);
    // The failed chapter's frames up to the failure are kept, and the capture's own folder is gone.
    assert.ok(runs.failedFrames > 0);
    assert.deepEqual(runs.firstFolders, ["01-one", "02-two", "04-four"]);
  });

  test("recording one chapter keeps the others, and a chapter without a setup replays the one before it off camera", () => {
    const two = ok(runs.two);
    assert.deepEqual(two.chapters?.map((c) => c.chapter), [2]);
    assert.match(two.chapters![0].stepSheet ?? "", /02-two[/\\]steps\.jpg$/);
    ok(runs.three);
    assert.ok(runs.threeLog.includes(`Chapter 2 "Two", off camera: the chapter after it starts where it ends`), runs.threeLog.join("\n"));
    assert.deepEqual(runs.afterThree.chapters.map((c) => c.status), ["recorded", "recorded", "recorded", "recorded"]);
    assert.equal(runs.afterThree.chapters[0].recordedAt, runs.oneRecordedAt);
  });

  test("a chapter recorded alone starts with the cursor where the take's chapter before it ended", () => {
    ok(runs.four);
    assert.deepEqual(runs.cursor.started, runs.cursor.ended);
  });

  test("--from records the chapters after it that the take never reached, as a stopped take's are", () => {
    assert.deepEqual(ok(runs.rest).chapters?.map((c) => c.chapter), [2, 3, 4]);
    assert.deepEqual(runs.afterRest.chapters.map((c) => [c.name, c.status]), [["One", "recorded"], ["Two", "recorded"], ["Three", "recorded"], ["Four", "recorded"]]);
  });

  test("one render stitches every chapter, and lists where each starts", () => {
    const res = runs.rendered;
    assert.deepEqual(res.chapters?.map((c) => c.name), ["One", "Two", "Three", "Four"]);
    assert.ok(res.chapters!.every((c, i) => i === 0 || c.at > res.chapters![i - 1].at));
    // Four short chapters: YouTube would not show them.
    assert.ok(res.youtube && "skipped" in res.youtube && /10 s or more/.test(res.youtube.skipped));
    assert.ok(res.zooms.length === 0 && res.timeline.every((s) => "chapter" in s));
  });

  test("each chapter keeps its own layout log, so an edit can name an element in it", () => {
    assert.deepEqual(runs.layouts, [true, true, true, true]);
    assert.equal(runs.takeLayout, false);
    const added = runs.named.zooms.filter((z) => z.edit === "camera[0]");
    assert.deepEqual(added.map((z) => (z as { chapter?: number }).chapter), [2]);
  });

  test("asking for a chapter the take does not have names the ones it has", () => {
    assert.ok(Exit.isFailure(runs.unknown));
    assert.match(String(Cause.squash(runs.unknown.cause)), /--chapter "Five": .* has no such chapter\. Its chapters: 1 "One", 2 "Two", 3 "Three", 4 "Four"\./);
  });

  test("a dry run plays every chapter in line and marks each on the sheet", () => {
    assert.equal(runs.dry.error, undefined);
    assert.deepEqual(runs.dry.steps.filter((s) => s.name === "chapter").map((s) => s.detail), ["One", "Two", "Three", "Four"]);
  });

  test("a chapter whose setup fails says it did not reach its start state, and keeps nothing for it", () => {
    assert.ok(Exit.isFailure(runs.badSetup));
    const { message } = Cause.squash(runs.badSetup.cause) as StepError;
    assert.match(message, /^Chapter 2 "Two" did not reach its start state: its setup failed: waitFor text="Count: 9"/);
    assert.match(message, /Record it again: screenplay record wrong-start\.ts --chapter 2 -o /);
    assert.deepEqual(runs.badSetupTake.chapters.map((c) => [c.status, c.dir]), [["recorded", "chapters/01-one"], ["failed", undefined]]);
  });

  test("recording outside a chapter, once a scenario has one, fails", () => {
    assert.ok(Exit.isFailure(runs.stray));
    assert.match(String(Cause.squash(runs.stray.cause)), /s\.startRecording\(\) outside a chapter/);
  });
});
