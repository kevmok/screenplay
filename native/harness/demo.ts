/**
 * A scripted native take, end to end: the fixture runs fully covered by the stand-in, the helper
 * records its window and acts on it over the protocol, and this writes a take folder in
 * screenplay's own format (manifest.json + frames/) that the unchanged compositor renders.
 *
 * Events are logged the way screenplay's runner logs them for the web: a drawn cursor's path to
 * each target's centre, mousedown and mouseup around a press, a key event per typed character,
 * scroll events, steps, all in stage units (the window's points, title bar included) on the
 * capture's clock.
 *
 *   node demo.ts [--take DIR] [--no-render]
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  HARNESS,
  Helper,
  Monitor,
  REPO,
  Standin,
  judge,
  killOwned,
  launchFixture,
  sleep,
  type Rect,
} from "./lib.ts";

const { values } = parseArgs({
  options: { take: { type: "string" }, "no-render": { type: "boolean", default: false } },
});
const take = values.take ?? join(HARNESS, "out", "native-take");
rmSync(take, { recursive: true, force: true });
mkdirSync(take, { recursive: true });

const SCREEN = { width: 1800, height: 1169 };
const size = { width: 960, height: 640 };
const frame = { x: SCREEN.width - size.width - 8, y: SCREEN.height - size.height - 8, ...size };
const cover = { x: frame.x - 8, y: frame.y - 8, width: size.width + 16, height: size.height + 16 };

type Ev = Record<string, unknown> & { type: string; t: number };
const events: Ev[] = [];
let origin = 0;
const now = () => Date.now() - origin;
const log = (e: Record<string, unknown> & { type: string }) => events.push({ t: now(), ...e });
let cursor = { x: size.width / 2, y: size.height / 2 };
const center = (r: Rect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });

/** The cursor's path to a point, eased, logged at 120 Hz as the web runner does. */
async function moveTo(p: { x: number; y: number }, ms = 520) {
  const from = { ...cursor };
  const start = performance.now();
  for (;;) {
    const k = Math.min(1, (performance.now() - start) / ms);
    const e = k < 0.5 ? 4 * k * k * k : 1 - (-2 * k + 2) ** 3 / 2;
    // A slight arc, so the move reads as a hand's.
    const arc = Math.sin(Math.PI * e) * Math.min(40, Math.hypot(p.x - from.x, p.y - from.y) * 0.08);
    cursor = { x: from.x + (p.x - from.x) * e, y: from.y + (p.y - from.y) * e - arc };
    log({ type: "mouse", ...cursor });
    if (k >= 1) break;
    await sleep(1000 / 120);
  }
  cursor = { ...p };
}

const helper = Helper.start();
const standin = await Standin.start();
const receipts: unknown[] = [];
let fixture: Awaited<ReturnType<typeof launchFixture>> | undefined;
try {
  await standin.cover(cover);
  await sleep(200);
  fixture = await launchFixture({
    frame,
    below: standin.window,
    log: join(take, "..", "demo-fixture.log"),
  });
  await sleep(1200);
  const W = fixture.window;
  const [win] = (await helper.request("windows", { app: { pid: fixture.pid } })).filter(
    (w: any) => w.windowId === String(W),
  );
  const inv = await helper.request("inventory", { windowId: W });
  const rect = (id: string) => (inv.nodes as any[]).find((n) => n.id === id)!.rect as Rect;
  const act = async (target: unknown, verb: string, args: Record<string, unknown> = {}) => {
    const r = await helper.request("act", { windowId: W, target, verb, args });
    receipts.push({ t: now(), verb, target, ...r });
    return r;
  };
  const press = async (id: string) => {
    log({ type: "mousedown", ...cursor, button: "left" });
    await act({ id }, "press");
    await sleep(70);
    log({ type: "mouseup", ...cursor, button: "left" });
  };

  // The whole take runs under the monitor, as one more check that nothing reached the user.
  const mon = await Monitor.start(join(take, "..", "demo-monitor.jsonl"), fixture.pid, standin.pid);
  const start = await helper.request("captureStart", {
    windowId: W,
    dir: join(take, "frames"),
    format: "jpeg",
    quality: 92,
    cursor: false,
  });
  origin = start.origin;
  await sleep(150);
  log({ type: "recording", state: "start" });
  log({ type: "mouse", ...cursor });
  await sleep(700);

  log({ type: "step", name: "click", detail: "Increment, three times" });
  await moveTo(center(rect("increment")));
  for (let i = 0; i < 3; i++) {
    await press("increment");
    await sleep(380);
  }

  await sleep(250);
  log({ type: "step", name: "type", detail: "Ada Lovelace" });
  const field = rect("name");
  await moveTo({ x: field.x + 40, y: field.y + field.height / 2 });
  log({ type: "mousedown", ...cursor, button: "left" });
  await sleep(70);
  log({ type: "mouseup", ...cursor, button: "left" });
  await sleep(200);
  for (const ch of "Ada Lovelace") {
    log({ type: "key", key: ch, ...cursor, source: "type" });
    await act({ id: "name" }, "type", { text: ch });
    await sleep(ch === " " ? 150 : 75);
  }
  await sleep(500);

  log({ type: "step", name: "setRange", detail: "Volume 50 to 85" });
  const s = rect("volume");
  const knob = (v: number) => ({ x: s.x + 10 + ((s.width - 20) * v) / 100, y: s.y + s.height / 2 });
  await moveTo(knob(50));
  log({ type: "mousedown", ...cursor, button: "left" });
  for (let v = 55; v <= 85; v += 5) {
    await moveTo(knob(v), 70);
    await act({ id: "volume" }, "setRange", { value: v });
  }
  log({ type: "mouseup", ...cursor, button: "left" });
  await sleep(500);

  log({ type: "step", name: "menu", detail: "Actions > Reset Count" });
  log({ type: "caption", text: "Actions › Reset Count", hold: 1600 });
  await sleep(400);
  await act(null, "menu", { path: ["Actions", "Reset Count"] });
  await sleep(1300);
  log({ type: "caption", text: null });

  log({ type: "step", name: "scroll", detail: "the list, down" });
  const list = rect("list");
  await moveTo(center(list));
  for (let i = 0; i < 3; i++) {
    log({ type: "scroll", dx: 0, dy: 160 });
    await act({ id: "list" }, "scroll", { dy: 160 });
    await sleep(380);
  }
  await sleep(800);
  log({ type: "recording", state: "stop" });
  const stop = await helper.request("captureStop");
  const duration = now();
  const verdict = judge(await mon.stop(), fixture.pid);

  const frames = (stop.frames as { t: number; file: string }[]).map((f) => ({
    t: Math.round(f.t - origin),
    file: f.file,
  }));
  const manifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    config: {
      name: "native-fixture-demo",
      viewport: {
        width: win.bounds.width,
        height: win.bounds.height,
        deviceScaleFactor: win.scale,
      },
      // The closest existing look to a "native" style: no drawn browser window (the capture has
      // the app's own title bar), corners rounded to hide the capture's transparent ones, and the
      // usual shadow and background.
      frame: { window: false, borderRadius: 24 },
    },
    viewport: { width: win.bounds.width, height: win.bounds.height, deviceScaleFactor: win.scale },
    frameSize: stop.frameSize,
    frames,
    events,
    duration,
  };
  writeFileSync(join(take, "manifest.json"), JSON.stringify(manifest, null, 2));
  writeFileSync(
    join(take, "..", "demo-receipts.json"),
    JSON.stringify({ receipts, stats: stop.stats, verdict }, null, 2),
  );
  console.log(
    `take: ${frames.length} frames over ${(duration / 1000).toFixed(1)} s, ${events.length} events, dropped ${stop.dropped}`,
  );
  console.log(
    `monitor: ${verdict.pass ? "pass" : `DISTURBED ${verdict.caused.join("; ")}`} ${verdict.ambient.join("; ")}`,
  );
  await helper.quit();
} finally {
  fixture?.proc.kill("SIGTERM");
  standin.quit();
  await sleep(300);
  killOwned();
}

if (!values["no-render"]) {
  const out = join(take, "native-demo.mp4");
  execFileSync("node", [join(REPO, "dist", "cli.js"), "render", take, "-o", out], {
    stdio: "inherit",
    cwd: REPO,
  });
  console.log(`rendered ${out}`);
}
