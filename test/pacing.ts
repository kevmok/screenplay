/**
 * The pacing harness. Session's sleeps and waits are what a finished video looks like, so a change
 * to how Session runs must leave every step's duration and every event's moment where it was.
 *
 * It plays one fixed script against test/fixtures/app.html in headless Chromium, once as a
 * recording would and once as a rehearsal does (no pacing at all), and keeps each step's
 * wall-clock duration and the moment of each event the step logged, from the start of the step.
 *
 *   npx tsx test/pacing.ts measure --runs 3 --out /tmp/pacing.json   # this checkout
 *   npx tsx test/pacing.ts ab <other checkout> --runs 5              # it against this one
 *   npx tsx test/pacing.ts compare /tmp/before.json /tmp/after.json
 *
 * `ab` loads the other checkout's Session next to this one's and alternates their runs in one
 * browser, so the load on a shared machine falls on both alike. The other checkout needs its
 * node_modules (a symlink to these will do). Only Session's public API is used, so any commit
 * can be measured. test/pacing.e2e.test.ts runs the script once per mode as part of `npm test`.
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

/** The two things the harness needs from a checkout. */
export interface PacingLib {
  Session: typeof Session;
  resolveConfig: typeof resolveConfig;
}

export interface PacingRun {
  mode: PacingMode;
  /**
   * Each scripted call in script order: how long it took, and the events it logged, keyed by type
   * and ordinal within the step, at their time from the start of the step. An idle event also
   * gives its end, as `idle-end#n`. Cursor samples are only counted: how many fit in a move
   * follows the browser's speed, not the pacing.
   */
  steps: { name: string; ms: number; events: { key: string; t: number }[]; mouse: number }[];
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

/**
 * Steps that wait on the app rather than on Session's own pauses. They poll every 200 ms for
 * something the app does on its own timer, so where the answer falls between two looks moves
 * them by up to a poll from run to run.
 */
export const pollSteps = new Set(["waitFor text", "waitFor deployed"]);

/** Play the script once in a fresh tab. */
export async function runPacing(
  browser: Browser,
  mode: PacingMode,
  lib: PacingLib = { Session, resolveConfig },
): Promise<PacingRun> {
  const cfg = lib.resolveConfig({ viewport: { deviceScaleFactor: 1 } });
  const page = await browser.newPage({
    viewport: { width: cfg.viewport.width, height: cfg.viewport.height },
  });
  try {
    // tsx wraps named functions in a __name() helper, which the page does not have.
    await page.addInitScript("globalThis.__name = (f) => f");
    await page.goto(app);
    const t0 = performance.now();
    const clock = () => performance.now() - t0;
    // The recording mode is the runner's, without the screencast; the rehearsal is the session daemon's.
    const s =
      mode === "recording"
        ? new lib.Session(page, cfg, clock, { dry: false }, {}, async () => {})
        : new lib.Session(page, cfg, clock, { dry: true, fast: true, rehearsal: true });
    await s.startRecording();
    const steps: PacingRun["steps"] = [];
    for (const [name, call] of script) {
      const before = s.events.length;
      const start = clock();
      await call(s);
      steps.push({ name, ms: clock() - start, ...keyEvents(s.events.slice(before), start) });
    }
    await s.stopRecording();
    return { mode, steps };
  } finally {
    await page.close();
  }
}

function keyEvents(
  events: RecordedEvent[],
  start: number,
): { events: { key: string; t: number }[]; mouse: number } {
  const seen = new Map<string, number>();
  const out: { key: string; t: number }[] = [];
  const add = (kind: string, t: number) => {
    const n = (seen.get(kind) ?? 0) + 1;
    seen.set(kind, n);
    out.push({ key: `${kind}#${n}`, t: t - start });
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
  /** Per mode: each step's median duration, and each of its events' median time from the step's start. */
  modes: Record<
    PacingMode,
    { steps: Record<string, number>; events: Record<string, number>; mouse: number }
  >;
}

/** The median of each step and event over several runs of a mode. */
export function medians(runs: PacingRun[]): PacingMedians["modes"][PacingMode] {
  const collect = (pick: (r: PacingRun) => { key: string; v: number }[]) => {
    const all = new Map<string, number[]>();
    for (const r of runs)
      for (const { key, v } of pick(r)) all.set(key, [...(all.get(key) ?? []), v]);
    return Object.fromEntries([...all].map(([k, vs]) => [k, Math.round(median(vs) * 10) / 10]));
  };
  return {
    steps: collect((r) => r.steps.map((s) => ({ key: s.name, v: s.ms }))),
    events: collect((r) =>
      r.steps.flatMap((s) => s.events.map((e) => ({ key: `${s.name} / ${e.key}`, v: e.t }))),
    ),
    mouse: median(runs.map((r) => r.steps.reduce((n, s) => n + s.mouse, 0))),
  };
}

/** Within 5%, or within 10 ms for the short ones, where timer jitter is most of the number. */
export const withinGate = (before: number, after: number) =>
  Math.abs(after - before) <= Math.max(10, before * 0.05);

/** A markdown table of before and after, and whether every row passes the gate. Poll steps are listed, not gated. */
export function compare(
  before: PacingMedians,
  after: PacingMedians,
): { table: string; ok: boolean } {
  let ok = true;
  const lines: string[] = [];
  for (const mode of ["recording", "rehearsal"] as const) {
    const b = before.modes[mode],
      a = after.modes[mode];
    lines.push(
      ``,
      `### ${mode}`,
      ``,
      `| | before ms | after ms | Δ ms | |`,
      `|---|---:|---:|---:|---|`,
    );
    const row = (label: string, step: string, x: number | undefined, y: number | undefined) => {
      const pass = x !== undefined && y !== undefined && withinGate(x, y);
      const poll = pollSteps.has(step);
      if (!pass && !poll) ok = false;
      const d = x !== undefined && y !== undefined ? (y - x).toFixed(1) : "missing";
      lines.push(
        `| ${label} | ${x ?? "–"} | ${y ?? "–"} | ${d} | ${pass ? "ok" : poll ? "poll" : "**over**"} |`,
      );
    };
    for (const k of new Set([...Object.keys(b.steps), ...Object.keys(a.steps)]))
      row(`**${k}**`, k, b.steps[k], a.steps[k]);
    for (const k of new Set([...Object.keys(b.events), ...Object.keys(a.events)]))
      row(k, k.split(" / ")[0], b.events[k], a.events[k]);
    lines.push(``, `Cursor samples: ${b.mouse} before, ${a.mouse} after.`);
  }
  return { table: lines.join("\n"), ok };
}

/** Load Session and resolveConfig from another checkout of screenplay. */
async function libAt(dir: string): Promise<PacingLib> {
  const { Session } = await import(pathToFileURL(resolve(dir, "src/runner/session.ts")).href);
  const { resolveConfig } = await import(pathToFileURL(resolve(dir, "src/config.ts")).href);
  return { Session, resolveConfig };
}

const modes = ["recording", "rehearsal"] as const;

async function main(argv: string[]) {
  const [cmd, ...rest] = argv;
  const flag = (name: string) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const n = Number(flag("--runs") ?? 3);
  const progress = (label: string, r: PacingRun) =>
    console.error(
      `${label} ${r.mode}: ${r.steps.map((s) => `${s.name} ${Math.round(s.ms)}`).join(", ")}`,
    );

  if (cmd === "compare") {
    const [b, a] = rest.map((f) => JSON.parse(readFileSync(f, "utf8")) as PacingMedians);
    const { table, ok } = compare(b, a);
    console.log(table);
    process.exitCode = ok ? 0 : 1;
    return;
  }
  if (cmd !== "measure" && cmd !== "ab")
    throw new Error(
      "usage: pacing.ts measure [--runs N] [--out file] | ab <other checkout> [--runs N] [--out prefix] | compare <before.json> <after.json>",
    );

  const browser = await chromium.launch({ headless: true });
  try {
    if (cmd === "measure") {
      const result: PacingMedians = { runs: n, modes: {} as PacingMedians["modes"] };
      for (const mode of modes) {
        const runs: PacingRun[] = [];
        for (let i = 0; i < n; i++) {
          runs.push(await runPacing(browser, mode));
          progress(`run ${i + 1}`, runs.at(-1)!);
        }
        result.modes[mode] = medians(runs);
      }
      const out = flag("--out");
      if (out) writeFileSync(out, JSON.stringify(result, null, 2));
      else console.log(JSON.stringify(result, null, 2));
      return;
    }

    const other = await libAt(rest[0]);
    const here: PacingLib = { Session, resolveConfig };
    const before: PacingMedians = { runs: n, modes: {} as PacingMedians["modes"] };
    const after: PacingMedians = { runs: n, modes: {} as PacingMedians["modes"] };
    for (const mode of modes) {
      const a: PacingRun[] = [],
        b: PacingRun[] = [];
      for (let i = 0; i < n; i++) {
        // Alternate which goes first, so neither always runs on the warmer browser.
        const order =
          i % 2
            ? ([
                [here, a, "after"],
                [other, b, "before"],
              ] as const)
            : ([
                [other, b, "before"],
                [here, a, "after"],
              ] as const);
        for (const [lib, runs, label] of order) {
          runs.push(await runPacing(browser, mode, lib));
          progress(`${label} ${i + 1}`, runs.at(-1)!);
        }
      }
      before.modes[mode] = medians(b);
      after.modes[mode] = medians(a);
    }
    const out = flag("--out");
    if (out) {
      writeFileSync(`${out}-before.json`, JSON.stringify(before, null, 2));
      writeFileSync(`${out}-after.json`, JSON.stringify(after, null, 2));
    }
    const { table, ok } = compare(before, after);
    console.log(table);
    process.exitCode = ok ? 0 : 1;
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
