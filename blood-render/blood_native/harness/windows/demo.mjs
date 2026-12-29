// Run after `blood build blood_native.main --opt 3 -o target/screenplay-engine.exe`,
// blood-render/blood_native/harness/windows/build.ps1, and `bun run build`. All visible windows
// belong to the fixture.
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { client, delay, metrics } from "./client.mjs";
import { resolveConfig } from "../../../../dist/config.js";
import { decodeManifestSync } from "../../../../dist/schema/manifest.js";

const bloodRender = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const { positionals } = parseArgs({ allowPositionals: true });
const root = positionals[0] || join(homedir(), "screenplay-native-test", "native-spike");
const take = positionals[1] || join(root, `take-${Date.now()}`);
const logs = join(take, "monitor");
mkdirSync(logs, { recursive: true });
const note = (s) =>
  appendFileSync(join(root, "results.md"), `\n${new Date().toISOString()} Demo: ${s}\n`);
const monitor = client(join(root, "MonitorFixture.exe"), [logs], join(logs, "monitor.jsonl"));
let helper;
let seq = 0;
const call = async (cmd, params = {}) => {
  const result = await helper.request({ id: ++seq, cmd, ...params });
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.result;
};
async function measured(name, fn) {
  await delay(150);
  const start = Date.now();
  const result = await fn();
  const end = Date.now();
  await delay(150);
  const m = metrics(join(logs, "samples.csv"), start - 75, end + 75);
  note(`${name}: ${JSON.stringify({ result, monitor: m })}`);
  if (!m.valid || m.disturbance) throw new Error(`Monitor rejected ${name}`);
  return result;
}
try {
  await delay(250);
  const f = await measured("launch fixture", () => monitor.request({ op: "fixture" }));
  helper = client(
    join(bloodRender, "target", "screenplay-engine.exe"),
    ["native"],
    join(logs, "helper.jsonl"),
  );
  const { windowId } = f;
  const windows = await measured("windows", () => call("windows", { app: { pid: f.pid } }));
  const window = windows.find((w) => w.windowId === windowId);
  const inventory = await measured("inventory", () => call("inventory", { windowId }));
  const target = (id) => {
    const node = inventory.nodes.find((n) => n.id === id);
    if (!node) throw new Error(`Missing fixture target ${id}`);
    return { ref: node.ref };
  };
  const started = await measured("captureStart", () =>
    call("captureStart", {
      windowId,
      dir: join(take, "frames"),
      format: "jpeg",
      quality: 92,
      cursor: false,
    }),
  );
  const { origin } = started;
  const events = [{ type: "recording", state: "start", t: 0 }];
  const at = () => Date.now() - origin;
  const record = (event) => events.push({ ...event, t: at() });
  await delay(500);
  for (const [name, id, verb, args] of [
    ["Write a title", "DemoText", "type", { text: "Screenplay native demo" }],
    ["Apply the change", "Apply", "press", {}],
    ["Set intensity to 75", "Intensity", "setRange", { value: 75 }],
    ["Select the text", "DemoText", "selectAll", {}],
  ]) {
    const t = target(id);
    const r = await measured(`rect ${id}`, () => call("rects", { windowId, targets: [t] }));
    const rect = r.rects[0];
    if (!rect) throw new Error(`No rectangle for ${id}`);
    const x = rect.x + rect.width / 2,
      y = rect.y + rect.height / 2;
    record({ type: "step", name });
    record({ type: "mouse", x, y });
    await delay(400);
    if (verb === "press") record({ type: "mousedown", x, y, button: "left" });
    if (verb === "type") record({ type: "key", key: args.text, source: "type", x, y });
    if (verb === "selectAll") record({ type: "key", key: "Control+A", source: "press", x, y });
    await measured(`${verb} ${id}`, () => call("act", { windowId, target: t, verb, args }));
    if (verb === "press") record({ type: "mouseup", x, y, button: "left" });
    await delay(550);
  }
  await delay(800);
  const duration = at();
  record({ type: "recording", state: "stop" });
  const stopped = await measured("captureStop", () => call("captureStop"));
  if (!stopped.frames.length) throw new Error("Capture produced no frames");
  // The wire uses epoch ms; the renderer uses the same clock relative to origin. The files keep
  // the helper's names, screenplay's own (f000000-t<ms from origin>.jpg).
  const frames = stopped.frames.map((f) => ({ ...f, t: f.t - origin }));
  if (frames.some((f) => f.t < 0)) throw new Error("Frame timestamp predates capture origin");
  const viewport = {
    width: window.bounds.width,
    height: window.bounds.height,
    deviceScaleFactor: window.scale,
  };
  const config = resolveConfig({
    viewport,
    output: { width: 720, height: 800, fps: 30, motionBlur: { enabled: false } },
    frame: { padding: 32 },
    zoom: { auto: false },
    idleTrim: { enabled: false },
    keys: { platform: "windows" },
  });
  const manifest = {
    version: 1,
    createdAt: new Date(origin).toISOString(),
    config,
    viewport,
    frameSize: stopped.frameSize,
    frames,
    events,
    duration,
  };
  decodeManifestSync(manifest);
  writeFileSync(join(take, "manifest.json"), JSON.stringify(manifest, null, 2));
  writeFileSync(
    join(take, "native-receipt.json"),
    JSON.stringify(
      { origin, window, inventoryCount: inventory.nodes.length, capture: stopped },
      null,
      2,
    ),
  );
  note(
    `Wrote ${join(take, "manifest.json")}; ${frames.length} JPEG frames, ${duration.toFixed(1)} ms. ${JSON.stringify(metrics(join(logs, "samples.csv"), origin, origin + duration))}`,
  );
  console.log(
    JSON.stringify({ take, frames: frames.length, duration, frameSize: stopped.frameSize }),
  );
} finally {
  if (helper)
    await helper.close({ id: ++seq, cmd: "quit" }).catch((e) => note(`Helper cleanup ${e}`));
  await monitor.close({ op: "quit" }).catch((e) => note(`Monitor cleanup ${e}`));
  note("Closed owned helper, fixture, cover, and monitor.");
}
