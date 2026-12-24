import { afterAll, beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { resolveConfig } from "../src/config.js";
import { runPacing, stepNames, type PacingRun } from "./pacing.js";

// This checks what the script did, not how fast this machine is: `npx tsx test/pacing.ts`
// measures and compares. The bounds below are the pauses Session owes each step, which a slow
// machine can only lengthen.
let browser: Browser | undefined;
let skip: string | false = false;

beforeAll(async () => {
  try {
    browser = await chromium.launch({ headless: true });
  } catch (e) {
    skip = `Chromium is not installed: ${(e as Error).message.split("\n")[0]}`;
  }
}, 60_000);
afterAll(async () => browser?.close());

const cfg = resolveConfig();
const step = (run: PacingRun, name: string) => run.steps.find((s) => s.name === name)!;
const ms = (run: PacingRun, name: string) => step(run, name).ms;
const at = (run: PacingRun, name: string, key: string) =>
  step(run, name).events.find((e) => e.key === key)!.t;
const keys = (run: PacingRun, name: string) =>
  step(run, name).events.filter((e) => e.key.startsWith("key#")).length;

/** One play of the script: about 12 s paced, about 4 s as a rehearsal, longer on a busy machine. */
const PLAY_MS = 120_000;

// Each hook plays the script and keeps every step's duration; the test checks them.
describe("a recording", () => {
  let run: PacingRun;
  beforeAll(async () => {
    if (!skip) run = await runPacing(browser!, "recording");
  }, PLAY_MS);

  test("a recording takes every pause it owes", (t) => {
    if (skip) return t.skip(skip);
    assert.deepEqual(
      run.steps.map((s) => s.name),
      stepNames,
    );
    const { motion, zoom } = cfg;
    // Two matching samples after two 100 ms intervals, allowing for timer precision.
    assert.ok(ms(run, "ready") >= 180, `ready took ${ms(run, "ready")}`);
    assert.ok(ms(run, "move") >= motion.minMoveDuration);
    assert.ok(ms(run, "click") >= motion.clickHold + 150);
    assert.ok(at(run, "click", "mouseup#1") - at(run, "click", "mousedown#1") >= motion.clickHold);
    // Nine keys, each at least the fastest jittered gap after it, then the settle.
    const fastestKey = (60000 / (motion.wpm * 5)) * (1 - motion.typingJitter);
    assert.equal(keys(run, "type"), 9);
    assert.ok(ms(run, "type") >= 80 + 9 * fastestKey + 200, `type took ${ms(run, "type")}`);
    assert.ok(ms(run, "press") >= 150);
    assert.ok(ms(run, "zoom") >= zoom.duration && ms(run, "zoomOut") >= zoom.duration);
    assert.ok(ms(run, "spotlight") >= 300);
    // A timer fires by libuv's clock, which is read once per turn of the event loop, so on a busy
    // machine a 400 ms sleep can end a few ms early by performance.now().
    assert.ok(ms(run, "wait") >= 390, `wait took ${ms(run, "wait")}`);
    assert.ok(ms(run, "waitFor deployed") >= 1000, "the deploy shows its result after 1.5 s");
    assert.ok(
      ms(run, "scroll") >= motion.scrollDuration + 100 &&
        ms(run, "scrollTo") >= motion.scrollDuration + 100,
    );
  });
});

describe("a rehearsal", () => {
  let run: PacingRun;
  beforeAll(async () => {
    if (!skip) run = await runPacing(browser!, "rehearsal");
  }, PLAY_MS);

  test("a rehearsal skips the pauses but still waits for the page", (t) => {
    if (skip) return t.skip(skip);
    assert.deepEqual(
      run.steps.map((s) => s.name),
      stepNames,
    );
    // Each took less than the pause a recording takes on it, so it skipped it, however busy the
    // machine. A caption pauses in neither, and is held to the shortest of them.
    const pauses = {
      wait: 400,
      zoom: cfg.zoom.duration,
      zoomOut: cfg.zoom.duration,
      spotlight: 300,
      press: 150,
      caption: 150,
    };
    for (const [name, pause] of Object.entries(pauses))
      assert.ok(ms(run, name) < pause, `${name} took ${ms(run, name)}, its pause ${pause}`);
    // Text goes in as one insert.
    assert.equal(keys(run, "type"), 1);
    assert.ok(ms(run, "waitFor deployed") >= 1000);
    assert.ok(ms(run, "ready") >= 180, "settling is not pacing, so a rehearsal waits for it too");
  });
});
