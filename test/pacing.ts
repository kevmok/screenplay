/**
 * The pacing harness. Session's sleeps and waits are what a finished video looks like, so a change
 * to how Session runs must leave every step's duration and every event's moment where it was.
 *
 * It plays one fixed script against test/fixtures/app.html in headless Chromium, once as a
 * recording would and once as a rehearsal does (no pacing at all), and keeps each step's
 * wall-clock duration and each logged event's time from the start of the script.
 *
 *   npx tsx test/pacing.ts measure --runs 3 --out /tmp/pacing-before.json
 *   npx tsx test/pacing.ts compare /tmp/pacing-before.json /tmp/pacing-after.json
 *
 * It only uses Session's public API, so it measures an older commit too: copy this file there.
 * test/pacing.e2e.test.ts runs it once per mode as part of `npm test`.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { chromium, type Browser } from "playwright";
import { Session } from "../src/runner/session.js";
import { resolveConfig } from "../src/config.js";
import type { RecordedEvent } from "../src/types.js";

export type PacingMode = "recording" | "rehearsal";

export interface PacingRun {
  mode: PacingMode;
  /** Each scripted call and how long it took, in script order. */
  steps: { name: string; ms: number }[];
  /**
   * Every logged event but the cursor samples, keyed by type and ordinal, with its time from the
   * start of the script. An idle event also gives its end, as `idle-end#n`.
   */
  events: { key: string; t: number }[];
  /** Cursor samples: their number follows the browser's speed, not the pacing, so only counted. */
  mouse: number;
}

const app = pathToFileURL(resolve("test/fixtures/app.html")).href;

/** The script, one labelled call per step. Each name is unique so runs line up by name. */
const script: [string, (s: Session) => Promise<unknown>][] = [
  ["ready", (s) => s.ready()],
  ["move", (s) => s.move({ role: "link", name: "Projects" })],
  ["hover", (s) => s.hover({ role: "button", name: "Deploy" })],
  ["type", (s) => s.type({ role: "textbox", name: "Project name" }, "acme-prod")],
  ["click", (s) => s.click({ role: "button", name: "Create project" })],
  // The app answers 300 ms after the click, so this polls a text target that is not there yet.
  ["waitFor text", (s) => s.waitFor({ text: "Created acme-prod" })],
  ["press", (s) => s.press("Tab")],
  ["zoom", (s) => s.zoom({ text: "Created acme-prod" })],
  ["zoomOut", (s) => s.zoomOut()],
  ["spotlight", (s) => s.spotlight({ role: "button", name: "Deploy" })],
  ["caption", (s) => s.caption("Deploying")],
  ["wait", (s) => s.wait(400)],
  ["spotlightOff", (s) => s.spotlightOff()],
  ["click deploy", (s) => s.click({ role: "button", name: "Deploy" })],
  // Deploying takes 1.5 s, so this one polls several times.
  ["waitFor deployed", (s) => s.waitFor({ text: "Deployed" })],
  ["waitFor css", (s) => s.waitFor("[role=progressbar]", { state: "detached" })],
  ["scroll", (s) => s.scroll({ dy: 400 })],
  ["scrollTo", (s) => s.scrollTo({ text: "Project 30" })],
];

export const stepNames = script.map(([name]) => name);

/** Play the script once in a fresh tab. */
export async function runPacing(browser: Browser, mode: PacingMode): Promise<PacingRun> {
  const cfg = resolveConfig({ viewport: { deviceScaleFactor: 1 } });
  const page = await browser.newPage({ viewport: { width: cfg.viewport.width, height: cfg.viewport.height } });
  try {
    // tsx wraps named functions in a __name() helper, which the page does not have.
    await page.addInitScript("globalThis.__name = (f) => f");
    await page.goto(app);
    let t0 = performance.now();
    const clock = () => performance.now() - t0;
    // The recording mode is the runner's, without the screencast; the rehearsal is the session daemon's.
    const s = mode === "recording"
      ? new Session(page, cfg, clock, { dry: false }, {}, async () => {})
      : new Session(page, cfg, clock, { dry: true, fast: true, rehearsal: true });
    await s.startRecording();
    t0 = performance.now();
    const before = s.events.length;
    const steps: PacingRun["steps"] = [];
    for (const [name, call] of script) {
      const start = performance.now();
      await call(s);
      steps.push({ name, ms: performance.now() - start });
    }
    await s.stopRecording();
    return { mode, steps, ...keyEvents(s.events.slice(before)) };
  } finally {
    await page.close();
  }
}

function keyEvents(events: RecordedEvent[]): Pick<PacingRun, "events" | "mouse"> {
  const seen = new Map<string, number>();
  const out: PacingRun["events"] = [];
  const add = (kind: string, t: number) => {
    const n = (seen.get(kind) ?? 0) + 1;
    seen.set(kind, n);
    out.push({ key: `${kind}#${n}`, t });
  };
  let mouse = 0;
  for (const e of events) {
    if (e.type === "mouse") {
      mouse++;
      continue;
    }
    add(e.type === "step" ? `step:${e.name}` : e.type, e.t);
    if (e.type === "idle") add("idle-end", e.end);
  }
  return { events: out, mouse };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export interface PacingMedians {
  runs: number;
  modes: Record<PacingMode, { steps: Record<string, number>; events: Record<string, number>; mouse: number }>;
}

/** The median of each step and event over several runs of a mode. */
export function medians(runs: PacingRun[]): PacingMedians["modes"][PacingMode] {
  const collect = (pick: (r: PacingRun) => { key: string; v: number }[]) => {
    const all = new Map<string, number[]>();
    for (const r of runs) for (const { key, v } of pick(r)) all.set(key, [...(all.get(key) ?? []), v]);
    return Object.fromEntries([...all].map(([k, vs]) => [k, Math.round(median(vs) * 10) / 10]));
  };
  return {
    steps: collect((r) => r.steps.map((s) => ({ key: s.name, v: s.ms }))),
    events: collect((r) => r.events.map((e) => ({ key: e.key, v: e.t }))),
    mouse: median(runs.map((r) => r.mouse)),
  };
}

/** Within 5%, or within 10 ms for the short ones, where timer jitter is most of the number. */
export const withinGate = (before: number, after: number) => Math.abs(after - before) <= Math.max(10, before * 0.05);

/** A markdown table of before and after, and whether every row passes the gate. */
export function compare(before: PacingMedians, after: PacingMedians): { table: string; ok: boolean } {
  let ok = true;
  const lines: string[] = [];
  for (const mode of ["recording", "rehearsal"] as const) {
    const b = before.modes[mode], a = after.modes[mode];
    lines.push(``, `### ${mode}`, ``, `| | before ms | after ms | Δ | |`, `|---|---:|---:|---:|---|`);
    const row = (label: string, x: number | undefined, y: number | undefined) => {
      const pass = x !== undefined && y !== undefined && withinGate(x, y);
      if (!pass) ok = false;
      const d = x !== undefined && y !== undefined ? (y - x).toFixed(1) : "missing";
      lines.push(`| ${label} | ${x ?? "–"} | ${y ?? "–"} | ${d} | ${pass ? "ok" : "**over**"} |`);
    };
    for (const k of new Set([...Object.keys(b.steps), ...Object.keys(a.steps)])) row(`step \`${k}\``, b.steps[k], a.steps[k]);
    for (const k of new Set([...Object.keys(b.events), ...Object.keys(a.events)])) row(`event \`${k}\``, b.events[k], a.events[k]);
    lines.push(``, `Cursor samples: ${b.mouse} before, ${a.mouse} after.`);
  }
  return { table: lines.join("\n"), ok };
}

async function main(argv: string[]) {
  const [cmd, ...rest] = argv;
  if (cmd === "compare") {
    const [b, a] = rest.map((f) => JSON.parse(readFileSync(f, "utf8")) as PacingMedians);
    const { table, ok } = compare(b, a);
    console.log(table);
    process.exitCode = ok ? 0 : 1;
    return;
  }
  if (cmd !== "measure") throw new Error("usage: pacing.ts measure [--runs N] [--out file] | compare <before.json> <after.json>");
  const flag = (name: string) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const n = Number(flag("--runs") ?? 3);
  const browser = await chromium.launch({ headless: true });
  try {
    const result: PacingMedians = { runs: n, modes: {} as PacingMedians["modes"] };
    for (const mode of ["recording", "rehearsal"] as const) {
      const runs: PacingRun[] = [];
      for (let i = 0; i < n; i++) {
        const r = await runPacing(browser, mode);
        runs.push(r);
        console.error(`${mode} run ${i + 1}: ${r.steps.map((s) => `${s.name} ${Math.round(s.ms)}`).join(", ")}`);
      }
      result.modes[mode] = medians(runs);
    }
    const out = flag("--out");
    if (out) writeFileSync(out, JSON.stringify(result, null, 2));
    else console.log(JSON.stringify(result, null, 2));
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
