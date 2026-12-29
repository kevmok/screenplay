import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { client, delay, metrics } from "./client.mjs";

const bloodRender = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    contracts: { type: "boolean" },
    inspect: { type: "boolean" },
    "capture-only": { type: "boolean" },
    charmap: { type: "boolean" },
  },
});
const root = positionals[0] || join(homedir(), "screenplay-native-test", "native-spike");
const run = join(root, `run-${Date.now()}`);
mkdirSync(run, { recursive: true });
const report = join(root, "results.md");
const note = (s) => appendFileSync(report, `\n${new Date().toISOString()} ${s}\n`);
const monitor = client(join(root, "MonitorFixture.exe"), [run], join(run, "monitor.jsonl"));
let helper;
let sequence = 0;
const rows = [];
const request = async (cmd, params = {}) => helper.request({ id: ++sequence, cmd, ...params });
async function step(name, action) {
  await delay(200);
  const start = Date.now();
  let result;
  try {
    result = await action();
  } catch (e) {
    result = { error: String(e) };
  }
  const end = Date.now();
  await delay(200);
  const m = metrics(join(run, "samples.csv"), start - 100, end + 100);
  const row = { name, start, end, latency: end - start, result, monitor: m };
  rows.push(row);
  appendFileSync(join(run, "rows.jsonl"), `${JSON.stringify(row)}\n`);
  note(`Step ${name}: ${JSON.stringify({ latency: row.latency, result, monitor: m })}`);
  console.log(
    JSON.stringify({
      ...row,
      result: result?.result?.nodes
        ? { ok: result.ok, count: result.result.nodes.length, complete: result.result.complete }
        : result?.result?.frames
          ? {
              ok: result.ok,
              count: result.result.frames.length,
              frameSize: result.result.frameSize,
              dropped: result.result.dropped,
            }
          : result,
    }),
  );
  if (!m.valid || m.disturbance) throw new Error(`Monitor rejected ${name}`);
  return result;
}
try {
  await delay(250);
  const f = await step("fixture launch", () => monitor.request({ op: "fixture" }));
  writeFileSync(join(run, "target.json"), JSON.stringify(f));
  helper = client(
    join(bloodRender, "target", "screenplay-engine.exe"),
    ["native"],
    join(run, "helper.jsonl"),
  );
  await step("hello", () => request("hello"));
  await step("windows fixture", () => request("windows", { app: { pid: f.pid } }));
  const windowId = f.windowId;
  const inventory = await step("inventory fixture", () => request("inventory", { windowId }));
  writeFileSync(join(run, "inventory.json"), JSON.stringify(inventory, null, 2));
  if (flags.contracts) {
    const assert = await import("node:assert/strict");
    const text = inventory.result.nodes.find((n) => n.id === "DemoText");
    const t = { ref: text.ref };
    const original = await step("rect by ref", () => request("rects", { windowId, targets: [t] }));
    const identity = await step("rect by id", () =>
      request("rects", { windowId, targets: [{ id: "DemoText" }] }),
    );
    const named = await step("rect by role/name", () =>
      request("rects", { windowId, targets: [{ role: "textbox", name: "DemoText" }] }),
    );
    assert.deepEqual(original.result.rects, identity.result.rects);
    assert.deepEqual(original.result.rects, named.result.rects);
    const limit = await step("inventory limit", () => request("inventory", { windowId, max: 1 }));
    assert.equal(limit.result.nodes.length, 1);
    assert.equal(limit.result.complete, false);
    const stale = await step("stale ref", () =>
      request("act", { windowId, target: t, verb: "selectAll" }),
    );
    assert.equal(stale.error.code, "stale_ref");
    const empty = await step("invalid window invalidates refs", () =>
      request("inventory", { windowId: "0" }),
    );
    assert.equal(empty.error.code, "window_not_found");
    const none = await step("missing rect is null", () =>
      request("rects", { windowId, targets: [{ id: "does-not-exist" }] }),
    );
    assert.deepEqual(none.result.rects, [null]);
    const unsupported = await step("launch refuses unknown executable", () =>
      request("launch", { app: { path: "C:\\does-not-exist.exe" } }),
    );
    assert.equal(unsupported.error.code, "no_background_launch");
    const unsafe = await step("capture refuses cursor", () =>
      request("captureStart", {
        windowId,
        dir: join(run, "unsafe"),
        format: "jpeg",
        quality: 92,
        cursor: true,
      }),
    );
    assert.equal(unsafe.error.code, "bad_params");
    const noCapture = await step("stop without capture", () => request("captureStop"));
    assert.equal(noCapture.error.code, "capture_not_running");
    const unknownRoute = await step("unknown route on unsupported control", () =>
      request("act", {
        windowId,
        target: { id: "Apply" },
        verb: "type",
        args: { text: "x", route: "unknown" },
      }),
    );
    assert.equal(unknownRoute.error.code, "bad_params");
    const unknown = await step("unknown command preserves id", () => request("unknown"));
    assert.equal(unknown.error.code, "unknown_cmd");
    assert.equal(unknown.id, sequence);
    const unchanged = await step("unchanged setValue fails", () =>
      request("act", {
        windowId,
        target: { id: "DemoText" },
        verb: "setValue",
        args: { value: "seed" },
      }),
    );
    assert.equal(unchanged.error.code, "no_effect");
    const noRoute = await step("unsupported verb route names isolated mode", () =>
      request("act", { windowId, target: { id: "Apply" }, verb: "type", args: { text: "x" } }),
    );
    assert.equal(noRoute.error.code, "no_safe_route");
    assert.match(noRoute.error.message, /isolated mode/);
    note("All live protocol contract assertions passed.");
  }
  if (flags.inspect || flags.contracts) {
    console.log(`RUN ${run}`);
  } else {
    const nodes = inventory.result.nodes;
    const byName = (name) => {
      const n = nodes.find((n) => n.name === name);
      if (!n) throw new Error(`No ${name}`);
      return { ref: n.ref };
    };
    for (const [name, verb, args] of flags["capture-only"]
      ? []
      : [
          ["DemoText", "type", { text: "Native screenplay" }],
          ["Apply", "press", {}],
          ["Preview", "press", {}],
          ["Intensity", "setRange", { value: 65 }],
          ["Intensity", "increment", {}],
          ["Intensity", "decrement", {}],
          ["Items", "scroll", { dx: 0, dy: 120 }],
          ["DemoText", "selectAll", {}],
          ["DemoText", "setValue", { value: "Replaced safely" }],
          ["DemoText", "menu", { path: ["Demo", "Increment"] }],
        ]) {
      await step(`fixture ${verb} ${name}`, () =>
        request("act", { windowId, target: byName(name), verb, args }),
      );
    }
    if (flags.charmap) {
      throw new Error(
        "Character Map hidden launch was measured unsafe; do not retry it on the shared desktop.",
      );
    }
    const dir = join(run, "capture");
    const start = await step("captureStart fixture", () =>
      request("captureStart", { windowId, dir, format: "jpeg", quality: 92, cursor: false }),
    );
    if (start.ok) {
      const at = Date.now();
      await delay(5000);
      const stopped = await step("captureStop fixture", () => request("captureStop"));
      writeFileSync(join(run, "capture.json"), JSON.stringify({ start, stop: stopped }, null, 2));
      note(
        `Five-second capture monitor: ${JSON.stringify(metrics(join(run, "samples.csv"), at, Date.now() - 200))}`,
      );
    }
  }
} finally {
  if (helper)
    await helper.close({ id: ++sequence, cmd: "quit" }).catch((e) => note(`Helper cleanup ${e}`));
  await monitor.close({ op: "quit" }).catch((e) => note(`Monitor cleanup ${e}`));
  writeFileSync(join(run, "rows.json"), JSON.stringify(rows, null, 2));
  note(`Run artifacts: ${run}; owned fixture/helper/monitor closed.`);
}
