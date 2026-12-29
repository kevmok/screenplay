/**
 * The verb matrix: each verb through our helper's routes and through Cua Driver's equivalent,
 * with the target partly (A) then fully (B) covered by the stand-in, each trial under the
 * monitor. A route that makes the target frontmost, raises it above the stand-in or draws a menu
 * on screen is stopped there: it isn't tried again in a later condition.
 *
 *   node measure.ts [--apps fixture,textedit,calculator] [--conds A,B] [--no-cua]
 *
 * TextEdit and Calculator are used only if they aren't running already (the user may be).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  Cua,
  CuaDaemon,
  HARNESS,
  Helper,
  HelperError,
  Monitor,
  Standin,
  axplace,
  cuaToken,
  judge,
  killOwned,
  launchFixture,
  sleep,
  type Rect,
  type Verdict,
} from "./lib.ts";

const { values } = parseArgs({
  options: {
    apps: { type: "string", default: "fixture,textedit,calculator" },
    conds: { type: "string", default: "A,B" },
    "no-cua": { type: "boolean", default: false },
    /** Leave out the menu routes that open the menu on screen, once they're measured. */
    "closed-menus": { type: "boolean", default: false },
    tag: { type: "string", default: "" },
  },
});
/** Closed-menu routes first; the ones that open the menu draw it on screen, so they go last. */
const MENU_ROUTES = [
  "AXPress",
  "AXPick",
  "AXMenuItemCmdChar",
  "AXShowMenu.open",
  "AXPress.open",
].filter((r) => !(values["closed-menus"] && r.endsWith(".open")));
const OUT = join(HARNESS, "out", `measure${values.tag ? `-${values.tag}` : ""}`);
mkdirSync(OUT, { recursive: true });
const SCREEN = { width: 1800, height: 1169 };
const TMP = "/tmp/n-mac-spike";
mkdirSync(TMP, { recursive: true });

interface Outcome {
  ok: boolean;
  result?: unknown;
  error?: string;
}
interface Trial {
  verb: string;
  impl: "ours" | "cua";
  route: string;
  run: () => Promise<Outcome>;
  /** State read back through our own AX reads, before and after: the effect, independently. */
  check?: () => Promise<string>;
  /** Get the state ready before the trial, unmeasured. */
  setup?: () => Promise<void>;
  /** Put the state back after the trial, unmeasured. */
  reset?: () => Promise<void>;
}
interface Row {
  app: string;
  condition: string;
  verb: string;
  impl: string;
  route: string;
  worked: boolean | null;
  effect: string;
  latencyMs: number | null;
  helperMs?: number;
  verdict?: Verdict;
  skipped?: string;
  monitorFile?: string;
}

const rows: Row[] = [];
const stopped = new Map<string, string>();
const save = () => writeFileSync(join(OUT, "results.json"), JSON.stringify(rows, null, 2));

const helper = Helper.start(process.env.SCREENPLAY_NATIVE_LAUNCH ? {} : {});
const standin = await Standin.start();
const daemon = values["no-cua"] ? undefined : await CuaDaemon.start(join(TMP, "cua.sock"));
const cua = daemon ? await Cua.start(daemon.socket) : undefined;
const launched: { name: string; pid: number }[] = [];

const ours =
  (windowId: number, target: unknown, verb: string, args: Record<string, unknown> = {}) =>
  async (): Promise<Outcome> => {
    try {
      const r = await helper.request("act", { windowId, target, verb, args });
      return { ok: true, result: r };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  };
const viaCua =
  (tool: string, args: () => Promise<Record<string, unknown>>) => async (): Promise<Outcome> => {
    const a = await args();
    // set_value refuses delivery_mode as an unknown argument; it acts through accessibility only.
    const mode = tool === "set_value" ? {} : { delivery_mode: "background" };
    const r = await cua!.call(tool, { ...mode, ...a });
    return r.isError || r.error
      ? { ok: false, error: JSON.stringify(r).slice(0, 400), result: r }
      : { ok: true, result: r };
  };

async function node(windowId: number, pick: (n: any) => boolean) {
  const inv = await helper.request("inventory", { windowId, max: 3000 });
  return (inv.nodes as any[]).find(pick);
}
const valueOf =
  (windowId: number, pick: (n: any) => boolean, how: (n: any) => string = (n) => String(n.value)) =>
  async () => {
    const n = await node(windowId, pick);
    return n ? how(n) : "(missing)";
  };

async function trial(app: string, cond: string, pid: number, t: Trial) {
  const key = `${app}:${t.impl}:${t.verb}:${t.route}`;
  const base: Row = {
    app,
    condition: cond,
    verb: t.verb,
    impl: t.impl,
    route: t.route,
    worked: null,
    effect: "",
    latencyMs: null,
  };
  if (stopped.has(key)) {
    rows.push({ ...base, skipped: `stopped after ${stopped.get(key)}` });
    return;
  }
  if (t.setup) await t.setup().catch(() => {});
  const before = t.check ? await t.check().catch((e) => `(check failed: ${e.message})`) : "";
  const file = join(
    OUT,
    `${app}-${cond}-${t.impl}-${t.verb}-${t.route}.jsonl`.replace(/[^\w.\-/]/g, "_"),
  );
  const mon = await Monitor.start(file, pid, standin.pid);
  await sleep(250);
  const t0 = performance.now();
  const out = await t.run();
  const latencyMs = Math.round((performance.now() - t0) * 10) / 10;
  await sleep(400);
  const verdict = judge(await mon.stop(), pid);
  const after = t.check ? await t.check().catch((e) => `(check failed: ${e.message})`) : "";
  const receipt = out.result as { verified?: boolean; effect?: string; ms?: number } | undefined;
  const worked =
    t.impl === "ours"
      ? out.ok && !!receipt?.verified
      : out.ok && (t.check ? before !== after : true);
  const effect = !out.ok
    ? (out.error ?? "failed")
    : t.impl === "ours"
      ? (receipt?.effect ?? "")
      : t.check
        ? before === after
          ? `no change read back (${before.slice(0, 80)})`
          : `${before.slice(0, 60)} -> ${after.slice(0, 60)}`
        : "returned ok (not read back)";
  const row: Row = {
    ...base,
    worked,
    effect,
    latencyMs,
    helperMs: receipt?.ms,
    verdict,
    monitorFile: file,
  };
  rows.push(row);
  save();
  if (verdict.caused.some((c) => /frontmost|above the stand-in|menu or popup/.test(c)))
    stopped.set(key, `${cond}: ${verdict.caused.join("; ")}`);
  console.log(
    `${app} ${cond} ${t.impl} ${t.verb} ${t.route}: ${worked ? "worked" : "FAILED"} ${latencyMs}ms ${verdict.pass ? "pass" : `DISTURBED ${verdict.caused.join("; ")} ${verdict.ambient.join("; ")}`} | ${effect.slice(0, 120)}`,
  );
  if (t.reset) await t.reset().catch(() => {});
}

/** Launch an app under the monitor, and say what the launch did. */
async function monitoredLaunch(name: string, bundle: string, launch: () => Promise<number>) {
  const file = join(OUT, `${name}-launch.jsonl`);
  const mon = await Monitor.start(file, bundle, standin.pid);
  await sleep(200);
  const t0 = performance.now();
  const pid = await launch();
  launched.push({ name, pid });
  await sleep(2500);
  const run = await mon.stop();
  const v = judge(run, pid);
  const order = run.rows.filter((r) => r.ch === "windows" && r.targetIndex >= 0);
  const minAbove = order.length ? Math.min(...order.map((r) => r.aboveTarget)) : null;
  const row: Row = {
    app: name,
    condition: "launch",
    verb: "launch",
    impl: "",
    route: "",
    worked: true,
    effect: `pid ${pid}; fewest other windows above it: ${minAbove}`,
    latencyMs: Math.round(performance.now() - t0),
    verdict: v,
    monitorFile: file,
  };
  rows.push(row);
  save();
  console.log(
    `${name} launch: pid ${pid}, min windows above ${minAbove}, ${v.pass ? "pass" : `DISTURBED ${v.caused.join("; ")}`}`,
  );
  return pid;
}

async function windowOf(pid: number) {
  for (let i = 0; i < 40; i++) {
    const ws = (await helper.request("windows", { app: { pid } }).catch(() => [])) as any[];
    const w = ws.find((w) => w.onScreen && w.bounds.width > 100);
    // Cua Driver and axplace take the window's number, not the helper's string.
    if (w) return { windowId: Number(w.windowId), bounds: w.bounds as Rect };
    await sleep(250);
  }
  throw new Error(`no window for pid ${pid}`);
}

/** Bottom-right of the screen, and the stand-in rectangles that cover it partly and fully. */
function stage(width: number, height: number) {
  const frame = { x: SCREEN.width - width - 8, y: SCREEN.height - height - 8, width, height };
  return {
    frame,
    A: { x: frame.x + width / 2, y: frame.y - 8, width: width / 2 + 8, height: height + 16 },
    B: { x: frame.x - 8, y: frame.y - 8, width: width + 16, height: height + 16 },
  };
}

async function place(name: string, pid: number, windowId: number, frame: Rect, cover: Rect) {
  await standin.cover(cover);
  const file = join(OUT, `${name}-place.jsonl`);
  const mon = await Monitor.start(file, pid, standin.pid);
  await sleep(200);
  const r = await axplace(pid, windowId, frame);
  await sleep(500);
  const v = judge(await mon.stop(), pid);
  console.log(
    `${name} placed at ${JSON.stringify(r)}: ${v.pass ? "pass" : `DISTURBED ${v.caused.join("; ")}`}`,
  );
  rows.push({
    app: name,
    condition: "place",
    verb: "AXPosition",
    impl: "",
    route: "",
    worked: r.error === 0,
    effect: JSON.stringify(r),
    latencyMs: null,
    verdict: v,
    monitorFile: file,
  });
  // A launch may have put the window above the stand-in: put the stand-in back on top.
  await standin.cover(cover);
  return r;
}

try {
  const apps = values.apps!.split(",");
  const conds = values.conds!.split(",");
  const running = execFileSync("/bin/ps", ["-axo", "comm"], { encoding: "utf8" });
  for (const app of apps) {
    if (app === "textedit" && /\/TextEdit$/m.test(running)) {
      console.log("TextEdit is already running: the user may be using it, so it's skipped");
      continue;
    }
    if (app === "calculator" && /\/Calculator$/m.test(running)) {
      console.log("Calculator is already running: the user may be using it, so it's skipped");
      continue;
    }
    let pid = 0;
    let windowId = 0;
    let st = stage(640, 520);
    const trials: Trial[] = [];
    /** Undo what the trials changed in the app's saved settings, before it quits. */
    let restore: (() => Promise<void>) | undefined;
    if (app === "fixture") {
      await standin.cover(st.B);
      await sleep(200);
      pid = await monitoredLaunch("fixture", "dev.screenplay.native-fixture", async () => {
        const fx = await launchFixture({
          frame: st.frame,
          below: standin.window,
          log: join(OUT, "fixture.log"),
        });
        windowId = fx.window;
        return fx.pid;
      });
      await sleep(500);
      const W = windowId;
      const byId = (id: string) => (n: any) => n.id === id;
      const cuaTok = (match: (e: any) => boolean) => async () => ({
        pid,
        window_id: W,
        element_token: await cuaToken(cua!, pid, W, match),
      });
      const count = valueOf(W, byId("count"));
      const name = valueOf(
        W,
        byId("name"),
        (n) => `${JSON.stringify(n.value)} sel ${JSON.stringify(n.selection)}`,
      );
      const volume = valueOf(W, byId("volume"));
      const listBar = valueOf(W, (n) => n.nativeRole?.startsWith("AXScrollBar"));
      const clearName = async () =>
        void (await helper
          .request("act", {
            windowId: W,
            target: { id: "name" },
            verb: "setValue",
            args: { value: "" },
          })
          .catch(() => {}));
      const vol = async (v: number) =>
        void (await helper
          .request("act", {
            windowId: W,
            target: { id: "volume" },
            verb: "setRange",
            args: { value: v },
          })
          .catch(() => {}));
      const top = async () =>
        void (await helper
          .request("act", {
            windowId: W,
            target: { id: "row1" },
            verb: "scroll",
            args: { toVisible: true },
          })
          .catch(() => {}));
      trials.push(
        {
          verb: "press",
          impl: "ours",
          route: "AXPress",
          run: ours(W, { id: "increment" }, "press"),
          check: count,
        },
        {
          verb: "press",
          impl: "cua",
          route: "click",
          run: viaCua(
            "click",
            cuaTok((e) => e.role === "AXButton" && /Increment/.test(e.label ?? "")),
          ),
          check: count,
        },
        {
          verb: "type",
          impl: "ours",
          route: "AXSelectedText",
          run: ours(W, { id: "name" }, "type", { text: "Ada", route: "AXSelectedText" }),
          check: name,
          reset: clearName,
        },
        {
          verb: "type",
          impl: "ours",
          route: "AXValue",
          run: ours(W, { id: "name" }, "type", { text: "Ada", route: "AXValue" }),
          check: name,
          reset: clearName,
        },
        {
          verb: "type",
          impl: "ours",
          route: "CGEventPostToPid",
          run: ours(W, { id: "name" }, "type", { text: "Ada", route: "CGEventPostToPid" }),
          check: name,
          reset: clearName,
        },
        {
          verb: "type",
          impl: "cua",
          route: "type_text",
          run: viaCua("type_text", async () => ({
            ...(await cuaTok((e) => e.role === "AXTextField")()),
            text: "Ada",
          })),
          check: name,
        },
        {
          verb: "selectAll",
          impl: "ours",
          route: "AXSelectedTextRange",
          run: ours(W, { id: "name" }, "selectAll"),
          check: name,
        },
        {
          verb: "setValue",
          impl: "ours",
          route: "AXValue",
          run: ours(W, { id: "name" }, "setValue", { value: "Grace" }),
          check: name,
        },
        {
          verb: "selectAll",
          impl: "cua",
          route: "hotkey cmd+a",
          run: viaCua("hotkey", async () => ({
            ...(await cuaTok((e) => e.role === "AXTextField")()),
            keys: ["cmd", "a"],
          })),
          check: name,
        },
        {
          verb: "setValue",
          impl: "cua",
          route: "set_value",
          run: viaCua("set_value", async () => ({
            ...(await cuaTok((e) => e.role === "AXTextField")()),
            value: "Lovelace",
          })),
          check: name,
          reset: clearName,
        },
        {
          verb: "increment",
          impl: "ours",
          route: "AXIncrement",
          run: ours(W, { id: "volume" }, "increment"),
          check: volume,
        },
        {
          verb: "decrement",
          impl: "ours",
          route: "AXDecrement",
          run: ours(W, { id: "volume" }, "decrement"),
          check: volume,
        },
        {
          verb: "increment",
          impl: "cua",
          route: "click action AXIncrement",
          run: viaCua("click", async () => ({
            ...(await cuaTok((e) => e.role === "AXSlider")()),
            action: "AXIncrement",
          })),
          check: volume,
        },
        {
          verb: "setRange",
          impl: "ours",
          route: "AXValue",
          run: ours(W, { id: "volume" }, "setRange", { value: 80 }),
          check: volume,
          reset: () => vol(50),
        },
        {
          verb: "setRange",
          impl: "cua",
          route: "set_value",
          run: viaCua("set_value", async () => ({
            ...(await cuaTok((e) => e.role === "AXSlider")()),
            value: "80",
          })),
          check: volume,
          reset: () => vol(50),
        },
        {
          verb: "scroll",
          impl: "ours",
          route: "AXScrollBar.AXValue",
          run: ours(W, { id: "list" }, "scroll", { dy: 300 }),
          check: listBar,
          reset: top,
        },
        {
          verb: "scroll",
          impl: "ours",
          route: "AXScrollToVisible",
          run: ours(W, { id: "row50" }, "scroll", { toVisible: true }),
          check: listBar,
          reset: top,
        },
        {
          verb: "scroll",
          impl: "cua",
          route: "scroll",
          run: viaCua("scroll", async () => ({
            ...(await cuaTok((e) => e.role === "AXScrollArea")()),
            direction: "down",
            amount: 3,
          })),
          check: listBar,
          reset: top,
        },
      );
      // Menu commands: each candidate route on an item with an explicit target (Reset Count, Toggle
      // Mark) and on one AppKit sends down the responder chain (Increment Count).
      const last = valueOf(W, byId("last"));
      const state = async () => `${await count()} / ${await last()}`;
      for (const item of ["Reset Count", "Toggle Mark", "Increment Count"]) {
        const bump = async () => {
          await helper
            .request("act", { windowId: W, target: { id: "increment" }, verb: "press" })
            .catch(() => {});
        };
        for (const route of MENU_ROUTES)
          trials.push({
            verb: `menu ${item}`,
            impl: "ours",
            route,
            run: ours(W, null, "menu", { path: ["Actions", item], route }),
            check: state,
            reset: bump,
          });
        trials.push({
          verb: `menu ${item}`,
          impl: "cua",
          route: "invoke_menu",
          run: viaCua("invoke_menu", async () => ({ pid, window_id: W, path: ["Actions", item] })),
          check: state,
          reset: bump,
        });
      }
    } else if (app === "textedit") {
      const doc = join(TMP, "textedit-demo.txt");
      const text =
        Array.from(
          { length: 80 },
          (_, i) =>
            `Screenplay native spike, disposable test document. Line ${i + 1}: the quick brown fox jumps over the lazy dog.`,
        ).join("\n") + "\n";
      writeFileSync(doc, text);
      // Our launch route, measured once: NSWorkspace with activation off.
      pid = await monitoredLaunch("textedit", "com.apple.TextEdit", async () => {
        const h = Helper.start({ SCREENPLAY_NATIVE_LAUNCH: "nsworkspace" });
        const r = await h.request("launch", {
          app: { bundleId: "com.apple.TextEdit" },
          urls: [doc],
          args: ["-ApplePersistenceIgnoreState", "YES"],
        });
        await h.quit();
        return r.pid;
      });
      const w = await windowOf(pid);
      windowId = w.windowId;
      st = stage(w.bounds.width, w.bounds.height);
      await place("textedit", pid, windowId, st.frame, st.B);
      const W = windowId;
      const box = (n: any) => n.nativeRole === "AXTextArea";
      const cuaTok = (match: (e: any) => boolean) => async () => ({
        pid,
        window_id: W,
        element_token: await cuaToken(cua!, pid, W, match),
      });
      const body = valueOf(
        W,
        box,
        (n) =>
          `${String(n.value).length} chars, sel ${JSON.stringify(n.selection)}, ends ${JSON.stringify(String(n.value).slice(-12))}`,
      );
      const bar = valueOf(W, (n) => n.nativeRole?.startsWith("AXScrollBar"));
      const restore = async () => {
        await helper
          .request("act", {
            windowId: W,
            target: { role: "textbox" },
            verb: "setValue",
            args: { value: text },
          })
          .catch(() => {});
        await helper
          .request("act", {
            windowId: W,
            target: { role: "scrollarea" },
            verb: "scroll",
            args: { dy: -100000 },
          })
          .catch(() => {});
      };
      const caretEnd = async () =>
        void (await helper
          .request("act", {
            windowId: W,
            target: { role: "textbox" },
            verb: "type",
            args: { text: "" },
          })
          .catch(() => {}));
      trials.push(
        {
          verb: "scroll",
          impl: "ours",
          route: "AXScrollBar.AXValue",
          run: ours(W, { role: "scrollarea" }, "scroll", { dy: 200 }),
          check: bar,
          reset: restore,
        },
        {
          verb: "scroll",
          impl: "cua",
          route: "scroll",
          run: viaCua("scroll", async () => ({
            ...(await cuaTok((e) => e.role === "AXTextArea")()),
            direction: "down",
            amount: 3,
          })),
          check: bar,
          reset: restore,
        },
        {
          verb: "type",
          impl: "ours",
          route: "AXSelectedText",
          run: ours(W, { role: "textbox" }, "type", { text: " Hello", route: "AXSelectedText" }),
          check: body,
          reset: restore,
        },
        {
          verb: "type",
          impl: "ours",
          route: "AXValue",
          run: ours(W, { role: "textbox" }, "type", { text: " Hello", route: "AXValue" }),
          check: body,
          reset: restore,
        },
        {
          verb: "type",
          impl: "ours",
          route: "CGEventPostToPid",
          run: ours(W, { role: "textbox" }, "type", { text: " Hello", route: "CGEventPostToPid" }),
          check: body,
          reset: restore,
        },
        {
          verb: "type",
          impl: "cua",
          route: "type_text",
          run: viaCua("type_text", async () => ({
            ...(await cuaTok((e) => e.role === "AXTextArea")()),
            text: " Hello",
          })),
          check: body,
          reset: restore,
        },
        {
          verb: "selectAll",
          impl: "ours",
          route: "AXSelectedTextRange",
          run: ours(W, { role: "textbox" }, "selectAll"),
          check: body,
          reset: restore,
        },
        {
          verb: "selectAll",
          impl: "cua",
          route: "hotkey cmd+a",
          run: viaCua("hotkey", async () => ({
            ...(await cuaTok((e) => e.role === "AXTextArea")()),
            keys: ["cmd", "a"],
          })),
          check: body,
          reset: restore,
        },
        ...MENU_ROUTES.map((route) => ({
          verb: "menu Select All",
          impl: "ours" as const,
          route,
          run: ours(W, null, "menu", { path: ["Edit", "Select All"], route }),
          check: body,
          reset: restore,
        })),
        {
          verb: "menu Select All",
          impl: "cua",
          route: "invoke_menu",
          run: viaCua("invoke_menu", async () => ({
            pid,
            window_id: W,
            path: ["Edit", "Select All"],
          })),
          check: body,
          reset: restore,
        },
        {
          verb: "setValue",
          impl: "ours",
          route: "AXValue",
          run: ours(W, { role: "textbox" }, "setValue", { value: "Replaced by setValue." }),
          check: body,
          reset: restore,
        },
        {
          verb: "setValue",
          impl: "cua",
          route: "set_value",
          run: viaCua("set_value", async () => ({
            ...(await cuaTok((e) => e.role === "AXTextArea")()),
            value: "Replaced by Cua set_value.",
          })),
          check: body,
          reset: restore,
        },
      );
      void caretEnd;
    } else if (app === "calculator") {
      // Cua's background launch_app, the way round 2 launched it.
      pid = await monitoredLaunch("calculator", "com.apple.calculator", async () => {
        const r = await cua!.call("launch_app", { bundle_id: "com.apple.calculator" });
        return r.pid as number;
      });
      const w = await windowOf(pid);
      windowId = w.windowId;
      st = stage(w.bounds.width, w.bounds.height);
      await place("calculator", pid, windowId, st.frame, st.B);
      const W = windowId;
      const inv = await helper.request("inventory", { windowId: W, max: 3000 });
      writeFileSync(join(OUT, "calculator-inventory.json"), JSON.stringify(inv, null, 2));
      const display = async () => {
        const i = await helper.request("inventory", { windowId: W, max: 3000 });
        return (i.nodes as any[])
          .filter((n) => n.role === "text" || n.nativeRole === "AXStaticText")
          .map((n) => n.value ?? n.name)
          .join(" | ")
          .slice(0, 120);
      };
      const seven = (inv.nodes as any[]).find((n) => n.role === "button" && n.name === "7");
      const clear = (inv.nodes as any[]).find(
        (n) => n.role === "button" && /^(Clear|All Clear|AC|C)$/i.test(n.name),
      );
      const cuaTok = (match: (e: any) => boolean) => async () => ({
        pid,
        window_id: W,
        element_token: await cuaToken(cua!, pid, W, match),
      });
      const press = (name: string) =>
        helper.request("act", { windowId: W, target: { role: "button", name }, verb: "press" });
      const reset = async () => void (clear && (await press(clear.name).catch(() => {})));
      // macOS 26's Calculator names the item by what it will do, Show or Hide Thousands Separator,
      // and the separator changes nothing on a display that reads 0.
      const separators = (to: "Show" | "Hide") =>
        helper.request("act", {
          windowId: W,
          target: null,
          verb: "menu",
          args: { path: ["View", `${to} Thousands Separator`] },
        });
      // Only a Hide item means they were on. Hiding them on a 0 still fails as no_effect.
      const separatorsWereOn = await separators("Hide").then(
        () => true,
        (e) => !(e instanceof HelperError && e.code === "menu_not_found"),
      );
      restore = async () => void (separatorsWereOn && (await separators("Show")));
      const thousands = async () => {
        await reset();
        for (const d of "1234") await press(d);
      };
      const separatorsOff = async () => {
        await separators("Hide").catch(() => {});
        await reset();
      };
      if (seven) {
        trials.push(
          {
            verb: "press",
            impl: "ours",
            route: "AXPress",
            run: ours(W, { role: "button", name: "7" }, "press"),
            check: display,
            reset,
          },
          {
            verb: "press",
            impl: "cua",
            route: "click",
            run: viaCua(
              "click",
              cuaTok((e) => e.role === "AXButton" && (e.label ?? "").trim() === "7"),
            ),
            check: display,
            reset,
          },
        );
      }
      trials.push(
        {
          verb: "menu",
          impl: "ours",
          route: "AXPress",
          setup: thousands,
          run: ours(W, null, "menu", { path: ["View", "Show Thousands Separator"] }),
          check: display,
          reset: separatorsOff,
        },
        {
          verb: "menu",
          impl: "cua",
          route: "invoke_menu",
          setup: thousands,
          run: viaCua("invoke_menu", async () => ({
            pid,
            window_id: W,
            path: ["View", "Show Thousands Separator"],
          })),
          check: display,
          reset: separatorsOff,
        },
      );
    }
    for (const cond of conds) {
      await standin.cover(st[cond as "A" | "B"]);
      await sleep(400);
      for (const t of trials) {
        if (t.impl === "cua" && !cua) continue;
        await trial(app, cond, pid, t);
      }
    }
    if (restore) await restore().catch(() => {});
    // Done with this app: quit it by its pid.
    process.kill(pid, "SIGTERM");
    await sleep(800);
  }
} finally {
  save();
  for (const l of launched)
    try {
      process.kill(l.pid, 0);
      process.kill(l.pid, "SIGTERM");
    } catch {}
  cua?.close();
  await daemon?.stop();
  await helper.quit();
  standin.quit();
  await sleep(300);
  killOwned();
}
