import { test, beforeAll, afterAll } from "vitest";
import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { resolveConfig } from "../src/config.js";
import { runPacing, stepNames, type PacingRun } from "./pacing.js";

// Each run gets its own tab, so this checks what the script did, not how fast this machine is:
// `npx tsx test/pacing.ts` measures and compares. The bounds below are the sleeps Session owes
// each step, which a slow machine can only lengthen.
let browser: Browser | undefined;
let skip: string | false = false;

beforeAll(async () => {
  try {
    browser = await chromium.launch({ headless: true });
  } catch (e) {
    skip = `Chromium is not installed: ${(e as Error).message.split("\n")[0]}`;
  }
});
afterAll(async () => browser?.close());

const cfg = resolveConfig();
const ms = (run: PacingRun, name: string) => run.steps.find((s) => s.name === name)!.ms;
const at = (run: PacingRun, key: string) => run.events.find((e) => e.key === key)?.t;

test("a recording takes every pause it owes", async (t) => {
  if (skip) return t.skip(skip);
  const run = await runPacing(browser!, "recording");
  assert.deepEqual(run.steps.map((s) => s.name), stepNames);
  const { motion, zoom } = cfg;
  // Three counts 300 ms apart, two of them equal.
  assert.ok(ms(run, "ready") >= 900, `ready took ${ms(run, "ready")}`);
  assert.ok(ms(run, "move") >= motion.minMoveDuration);
  assert.ok(ms(run, "click") >= motion.clickHold + 150);
  assert.ok(at(run, "mouseup#1")! - at(run, "mousedown#1")! >= motion.clickHold);
  // Nine keys, each at least the fastest jittered gap after it, then the settle.
  const fastestKey = (60000 / (motion.wpm * 5)) * (1 - motion.typingJitter);
  assert.equal(run.events.filter((e) => e.key.startsWith("key#")).length, 9 + 1, "nine typed keys and one press");
  assert.ok(ms(run, "type") >= 80 + 9 * fastestKey + 200, `type took ${ms(run, "type")}`);
  assert.ok(ms(run, "press") >= 150);
  assert.ok(ms(run, "zoom") >= zoom.duration && ms(run, "zoomOut") >= zoom.duration);
  assert.ok(ms(run, "spotlight") >= 300);
  assert.ok(ms(run, "wait") >= 400);
  assert.ok(ms(run, "waitFor deployed") >= 1000, "the deploy shows its result after 1.5 s");
  assert.ok(ms(run, "scroll") >= motion.scrollDuration + 100 && ms(run, "scrollTo") >= motion.scrollDuration + 100);
});

test("a rehearsal skips the pauses but still waits for the page", async (t) => {
  if (skip) return t.skip(skip);
  const run = await runPacing(browser!, "rehearsal");
  assert.deepEqual(run.steps.map((s) => s.name), stepNames);
  for (const name of ["wait", "zoom", "zoomOut", "spotlight", "press", "caption"]) assert.ok(ms(run, name) < 150, `${name} took ${ms(run, name)}`);
  // Text goes in as one insert.
  assert.equal(run.events.filter((e) => e.key.startsWith("key#")).length, 1 + 1);
  assert.ok(ms(run, "waitFor deployed") >= 1000);
  assert.ok(ms(run, "ready") >= 900, "settling is not pacing, so a rehearsal waits for it too");
});
