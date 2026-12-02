/**
 * Measures how many of a page's frames a capture keeps, for docs/plans/deterministic-capture.md.
 *
 *   node scripts/capture-bench.mjs <mode> [url] [seconds] [WxHxDPR]
 *
 * It captures the page for the given seconds of page time (default: test/fixtures/heavy.html, 10 s,
 * 1920x1080x2) in one of four ways, then reads the page frame number each captured frame shows
 * in heavy.html's 16 squares, and prints one line of JSON:
 *
 * - screencast: the DevTools screencast, as screenplay's default capture runs it.
 * - realtime: a tab with begin-frame control, a frame begun on every 1/60 s of the wall clock and
 *   returned as the begin frame's screenshot. Page time is the wall clock.
 * - deterministic: begin frames on virtual time, one per 1/60 s of page time, each returned as
 *   its own screenshot, as `capture.mode: "deterministic"` runs it.
 * - deterministic-screencast: the same frames returned through the screencast instead, each image
 *   taken as the oldest frame drawn without one: faster, but see the doc for why it was dropped.
 *
 * Begin-frame control needs Chromium's headless shell on Linux. Frames are written to a temporary
 * folder and deleted afterwards.
 */
import { chromium } from "playwright";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [mode = "screencast", urlArg, secondsArg = "10", size = "1920x1080x2"] =
  process.argv.slice(2);
// An empty argument keeps the default page, so a later argument can be given.
const url = urlArg || new URL("../test/fixtures/heavy.html", import.meta.url).href;
const seconds = Number(secondsArg);
const [width, height, dpr] = size.split("x").map(Number);
const interval = 1000 / 60;
const out = mkdtempSync(join(tmpdir(), "capture-bench-"));

const args = [
  `--force-device-scale-factor=${dpr}`,
  "--hide-scrollbars",
  ...(process.platform === "darwin" ? ["--use-angle=metal", "--enable-gpu"] : []),
];
const browser = await chromium.launch({
  headless: true,
  args: mode === "screencast" ? args : [...args, "--deterministic-mode"],
});
const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: dpr });
let page = await context.newPage();
if (mode !== "screencast") {
  // Begin-frame control is set as a tab is made: make one over CDP, and Playwright adopts it.
  const cdp = await context.newCDPSession(page);
  const { targetInfo } = await cdp.send("Target.getTargetInfo");
  const [adopted] = await Promise.all([
    context.waitForEvent("page"),
    cdp.send("Target.createTarget", {
      url: "about:blank",
      browserContextId: targetInfo.browserContextId,
      enableBeginFrameControl: true,
    }),
  ]);
  await page.close();
  page = adopted;
}
const cdp = await context.newCDPSession(page);

/** Captured frames: their time on the take's clock and file. */
const frames = [];
/** Why an answer to a screencast frame failed, if one did: frames may have stopped coming. */
let ackFailed;
let writes = Promise.resolve();
const keep = (data, t) => {
  const file = `f${String(frames.length).padStart(6, "0")}.jpg`;
  frames.push({ t, file });
  writes = writes.then(() => writeFile(join(out, file), Buffer.from(data, "base64")));
};
const wallStart = Date.now();
let clock = () => Date.now() - wallStart;
let stop = async () => {};

if (mode === "screencast") {
  cdp.on("Page.screencastFrame", (ev) => {
    cdp
      .send("Page.screencastFrameAck", { sessionId: ev.sessionId })
      .catch((e) => (ackFailed ??= e.message));
    keep(ev.data, ev.metadata.timestamp * 1000 - wallStart);
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, everyNthFrame: 1 });
  stop = () => cdp.send("Page.stopScreencast");
} else {
  let running = true;
  let tick = 0;
  let pageTime = 0;
  /** Through the screencast: page times of the frames drawn whose image has not come back. */
  const drawn = [];
  let unanswered = 0;
  let budgetSpent;
  cdp.on("Emulation.virtualTimeBudgetExpired", () => budgetSpent?.());
  if (mode !== "realtime") clock = () => pageTime;
  if (mode === "deterministic-screencast") {
    cdp.on("Page.screencastFrame", (ev) => {
      keep(ev.data, drawn.shift() ?? pageTime);
      unanswered++;
      cdp.send("Page.screencastFrameAck", { sessionId: ev.sessionId }).then(
        () => unanswered--,
        (e) => {
          unanswered--;
          ackFailed ??= e.message;
        },
      );
    });
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, everyNthFrame: 1 });
  }
  const { virtualTimeTicksBase } =
    mode === "realtime"
      ? {}
      : await cdp.send("Emulation.setVirtualTimePolicy", { policy: "pause" });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const pump = (async () => {
    let pace = { wall: Date.now(), page: 0 };
    while (running) {
      if (mode === "realtime") {
        const due = wallStart + tick * interval - Date.now();
        if (due > 0) await sleep(due);
        const r = await cdp.send("HeadlessExperimental.beginFrame", {
          interval,
          screenshot: { format: "jpeg", quality: 92 },
        });
        if (r.screenshotData) keep(r.screenshotData, tick * interval);
        // The next tick that has not passed: a frame that took longer than a tick skips the ones it overran.
        tick = Math.max(tick + 1, Math.ceil((Date.now() - wallStart) / interval));
        continue;
      }
      await new Promise((resolve) => {
        budgetSpent = resolve;
        void cdp.send("Emulation.setVirtualTimePolicy", {
          policy: "advance",
          budget: interval,
          maxVirtualTimeTaskStarvationCount: 100,
        });
      });
      const at = ++tick * interval;
      if (mode === "deterministic") {
        const r = await cdp.send("HeadlessExperimental.beginFrame", {
          frameTimeTicks: virtualTimeTicksBase + at,
          interval,
          screenshot: { format: "jpeg", quality: 92 },
        });
        if (r.screenshotData) keep(r.screenshotData, at);
        pageTime = at;
      } else {
        drawn.push(at);
        const r = await cdp.send("HeadlessExperimental.beginFrame", {
          frameTimeTicks: virtualTimeTicksBase + at,
          interval,
        });
        if (!r.hasDamage && drawn.includes(at)) drawn.splice(drawn.indexOf(at), 1);
        pageTime = at;
        // At most one frame still to come back, so the screencast, which skips frames past two unanswered, skips none.
        const until = Date.now() + 2000;
        while (drawn.length + unanswered > 1 && Date.now() < until) await sleep(1);
      }
      const due = pace.wall + at - pace.page - Date.now();
      if (due > 0) await sleep(due);
      else if (-due > interval) pace = { wall: Date.now(), page: at };
    }
  })();
  stop = async () => {
    running = false;
    await pump;
    await sleep(300);
    if (mode === "deterministic-screencast") await cdp.send("Page.stopScreencast");
  };
}

/** Waits on the take's clock: page time when deterministic, the wall clock otherwise. */
const wait = async (ms) => {
  const until = clock() + ms;
  while (clock() < until) await new Promise((r) => setTimeout(r, 5));
};
await page.goto(url);
await wait(1500);
const first = await page.evaluate(() => globalThis.heavy?.frames ?? 0);
const [from, wallFrom] = [clock(), Date.now()];
await wait(seconds * 1000);
const last = await page.evaluate(() => globalThis.heavy?.frames ?? 0);
const [to, wallTo] = [clock(), Date.now()];
await stop();
await writes;
await browser.close();

const inWindow = frames.filter((f) => f.t >= from && f.t <= to);
const gaps = inWindow
  .slice(1)
  .map((f, i) => f.t - inWindow[i].t)
  .sort((a, b) => a - b);
const at = (p) =>
  gaps.length ? +gaps[Math.min(gaps.length - 1, Math.floor(p * gaps.length))].toFixed(1) : null;
const canvas = createCanvas(Math.ceil(420 * dpr), Math.ceil(60 * dpr));
const ctx = canvas.getContext("2d");
const numbers = [];
for (const f of inWindow) {
  ctx.drawImage(await loadImage(readFileSync(join(out, f.file))), 0, 0);
  let n = 0;
  for (let b = 0; b < 16; b++) {
    const [r, g, bl] = ctx.getImageData(
      Math.round((30 + 24 * b) * dpr),
      Math.round(30 * dpr),
      1,
      1,
    ).data;
    if ((r + g + bl) / 3 > 128) n |= 1 << b;
  }
  numbers.push(n);
}
rmSync(out, { recursive: true, force: true });
const distinct = [...new Set(numbers)].sort((a, b) => a - b);
const missed = distinct.slice(1).reduce((sum, n, i) => sum + n - distinct[i] - 1, 0);
console.log(
  JSON.stringify({
    mode,
    url,
    size,
    pageSeconds: +((to - from) / 1000).toFixed(2),
    wallSeconds: +((wallTo - wallFrom) / 1000).toFixed(2),
    ...(ackFailed ? { ackFailed } : {}),
    pageFramesDrawn: last - first,
    framesCaptured: inWindow.length,
    pageFramesKept: distinct.length,
    pageFramesMissed: missed,
    outOfOrder: numbers.filter((n, i) => i > 0 && n < numbers[i - 1]).length,
    gapMs: { p50: at(0.5), p95: at(0.95), max: at(1) },
  }),
);
