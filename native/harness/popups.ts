/**
 * Do the sheets, popovers and menus an app opens appear in the window capture? Three captures of
 * the fixture run side by side, one per ScreenCaptureKit filter:
 *   window   SCContentFilter(desktopIndependentWindow:)
 *   app      SCContentFilter(display:including:[app]) cropped to the window's frame
 *   windows  SCContentFilter(display:including:[window]) with includeChildWindows
 * while the fixture opens a sheet, a popover and its pop-up button's menu, each through AXPress.
 * Each is checked by how much the frames change where it opens, against the frame before it.
 *
 *   node popups.ts [--no-menu]
 *
 * --no-menu leaves the menu out: opening it puts it on screen and moves keyboard focus to the
 * fixture while it's open, so it waits for a time the owner is away.
 */
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  HARNESS,
  Helper,
  Monitor,
  Standin,
  judge,
  killOwned,
  launchFixture,
  sleep,
  type Rect,
} from "./lib.ts";

const { values } = parseArgs({ options: { "no-menu": { type: "boolean", default: false } } });
const withMenu = !values["no-menu"];
const out = join(HARNESS, "out", "popups");
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "samples"), { recursive: true });
const SCREEN = { width: 1800, height: 1169 };
const size = { width: 640, height: 520 };
const frame = { x: SCREEN.width - size.width - 8, y: SCREEN.height - size.height - 8, ...size };
const cover = { x: frame.x - 8, y: frame.y - 8, width: size.width + 16, height: size.height + 16 };
const FILTERS = ["window", "app", "windows"];

/** Mean absolute difference of two frames inside a stage rect, 0 to 255. */
async function diff(a: string, b: string, r: Rect, scale: number) {
  const read = async (f: string) => {
    const img = await loadImage(readFileSync(f));
    const c = createCanvas(img.width, img.height);
    c.getContext("2d").drawImage(img, 0, 0);
    return c
      .getContext("2d")
      .getImageData(
        Math.round(r.x * scale),
        Math.round(r.y * scale),
        Math.round(r.width * scale),
        Math.round(r.height * scale),
      ).data;
  };
  const [x, y] = await Promise.all([read(a), read(b)]);
  let sum = 0;
  for (let i = 0; i < x.length; i += 4)
    sum +=
      Math.abs(x[i]! - y[i]!) + Math.abs(x[i + 1]! - y[i + 1]!) + Math.abs(x[i + 2]! - y[i + 2]!);
  return Math.round((sum / (x.length / 4) / 3) * 10) / 10;
}

const standin = await Standin.start();
const helpers = FILTERS.map(() => Helper.start());
const actor = Helper.start();
let fixture: Awaited<ReturnType<typeof launchFixture>> | undefined;
const marks: { name: string; t: number }[] = [];
try {
  await standin.cover(cover);
  await sleep(200);
  fixture = await launchFixture({ frame, below: standin.window, log: join(out, "fixture.log") });
  await sleep(1200);
  const W = fixture.window;
  const inv = await actor.request("inventory", { windowId: W });
  const rect = (id: string) => (inv.nodes as any[]).find((n) => n.id === id)!.rect as Rect;
  const act = (target: unknown, verb = "press") =>
    actor.request("act", { windowId: W, target, verb }).catch((e) => ({ error: e.message }));
  const mon = await Monitor.start(join(out, "monitor.jsonl"), fixture.pid, standin.pid);
  // One at a time: three helpers asking ScreenCaptureKit for shareable content at once left
  // its completion handler unanswered for 30 s.
  const starts: any[] = [];
  for (const [i, h] of helpers.entries())
    starts.push(
      await h.request("captureStart", {
        windowId: W,
        dir: join(out, FILTERS[i]!),
        format: "jpeg",
        quality: 92,
        cursor: false,
        filter: FILTERS[i],
      }),
    );
  await sleep(600);
  const mark = (name: string) => marks.push({ name, t: Date.now() });
  const steps: Record<string, unknown> = {};
  mark("before");
  steps.openSheet = await act({ id: "openSheet" });
  await sleep(900);
  mark("sheet");
  steps.closeSheet = await act({ id: "closeSheet" });
  await sleep(700);
  mark("afterSheet");
  steps.openPopover = await act({ id: "openPopover" });
  await sleep(900);
  mark("popover");
  steps.closePopover = await act({ id: "closePopover" });
  await sleep(700);
  mark("afterPopover");
  if (withMenu) {
    steps.openMenu = await act({ id: "size" });
    await sleep(900);
    mark("menu");
    steps.closeMenu = await act({ role: "menuitem", name: "Small" });
    await sleep(700);
    mark("afterMenu");
  }
  const stops = await Promise.all(helpers.map((h) => h.request("captureStop")));
  const verdict = judge(await mon.stop(), fixture.pid);

  // Where each opens, in stage units: the sheet under the title bar, the popover under its
  // button (its arrow points up at it), the menu over the pop-up button.
  const sheetBox = { x: size.width / 2 - 160, y: 32, width: 320, height: 120 };
  const pb = rect("openPopover");
  const popoverBox = {
    x: Math.max(0, pb.x + pb.width / 2 - 120),
    y: pb.y + pb.height + 4,
    width: 240,
    height: 90,
  };
  const sz = rect("size");
  const menuBox = { x: sz.x, y: Math.max(0, sz.y - 10), width: sz.width + 20, height: 80 };
  const results: Record<string, unknown>[] = [];
  for (const [i, filter] of FILTERS.entries()) {
    const frames = stops[i].frames as { t: number; file: string }[];
    const at = (t: number) =>
      frames.reduce((best, f) => (Math.abs(f.t - t) < Math.abs(best.t - t) ? f : best), frames[0]!);
    const file = (name: string) =>
      join(out, filter, at(marks.find((m) => m.name === name)!.t).file);
    const scale = stops[i].frameSize.width / size.width;
    const row: Record<string, unknown> = {
      filter,
      frames: frames.length,
      frameSize: stops[i].frameSize,
      start: starts[i],
    };
    const boxes: [string, Rect][] = [
      ["sheet", sheetBox],
      ["popover", popoverBox],
    ];
    if (withMenu) boxes.push(["menu", menuBox]);
    for (const [name, box] of boxes) {
      row[name] = await diff(file("before"), file(name), box, scale);
      copyFileSync(file(name), join(out, "samples", `${filter}-${name}.jpg`));
    }
    copyFileSync(file("before"), join(out, "samples", `${filter}-before.jpg`));
    results.push(row);
    console.log(JSON.stringify(row));
  }
  writeFileSync(
    join(out, "results.json"),
    JSON.stringify({ results, steps, marks, verdict }, null, 2),
  );
  console.log("steps", JSON.stringify(steps));
  console.log(`monitor: ${verdict.pass ? "pass" : `DISTURBED ${verdict.caused.join("; ")}`}`);
} finally {
  for (const h of [...helpers, actor]) await h.quit().catch(() => {});
  fixture?.proc.kill("SIGTERM");
  standin.quit();
  await sleep(300);
  killOwned();
}
