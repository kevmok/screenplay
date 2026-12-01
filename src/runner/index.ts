import { mkdirSync, writeFileSync, unlinkSync, existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Page } from "playwright";
import type { FrameIndexEntry, RecordingManifest, ScenarioConfig, UserScenarioConfig } from "../types.js";
import { resolveConfig } from "../config.js";
import { launchBrowser, openSessionTab, type LaunchedBrowser } from "../browser.js";
import { readSession, sessionAlive, sessionMismatch, type SessionInfo } from "./session-store.js";
import { FrameCapture, SessionCapture, type Capture } from "./capture.js";
import { Session } from "./session.js";
import type { Scenario } from "../scenario.js";
import { makeContactSheet } from "../contact-sheet.js";

export interface RecordOptions {
  /** Directory to write frames and manifest into. */
  outDir: string;
  /** Config overrides applied on top of the scenario config. */
  config?: UserScenarioConfig;
  log?: (msg: string) => void;
  /**
   * Record in a new tab of the running `screenplay session` browser, when there is one that
   * matches the scenario's browser settings: the same login and warm cache the rehearsal had,
   * and no browser to start. Default true; false always launches a fresh browser.
   */
  session?: boolean;
}

/** Where the run happens: a tab of the live session when it fits, a fresh browser otherwise. */
async function openBrowser(config: ScenarioConfig, viewport: ScenarioConfig["viewport"], useSession: boolean | undefined, capture: boolean, log: (s: string) => void): Promise<LaunchedBrowser & { session?: SessionInfo }> {
  if (useSession !== false) {
    const info = readSession();
    if (info && (await sessionAlive(info))) {
      const why = sessionMismatch(info, config.browser, capture ? viewport.deviceScaleFactor : undefined);
      if (!why) {
        log(`Using a new tab of the session browser (${viewport.width}x${viewport.height} @${viewport.deviceScaleFactor}x). --no-session launches a fresh one.`);
        return { ...(await openSessionTab(info.cdpUrl, config.browser, viewport)), session: info };
      }
      log(`Not using the session browser: ${why}. Launching a fresh one.`);
    }
  }
  log(`Launching Chromium (${viewport.width}x${viewport.height} @${viewport.deviceScaleFactor}x)`);
  return launchBrowser(config.browser, viewport, log);
}

export interface RecordResult {
  outDir: string;
  manifestPath: string;
  manifest: RecordingManifest;
  /** Steps that ran but probably did not do what was meant: a zoom that could not fit, typing into nothing. */
  warnings: string[];
  /** One labelled frame per step of the take. */
  stepSheet?: string;
}

/**
 * Drive a scenario in a real browser and capture raw frames plus the event log.
 * Nothing here depends on the agent's speed: the scenario's own pacing is the clock.
 */
export async function recordScenario(scenario: Scenario, opts: RecordOptions): Promise<RecordResult> {
  const log = opts.log ?? (() => {});
  const config = resolveConfig(scenario.config, opts.config);
  const outDir = resolve(opts.outDir);
  const framesDir = join(outDir, "frames");
  if (existsSync(framesDir)) rmSync(framesDir, { recursive: true, force: true });
  mkdirSync(framesDir, { recursive: true });

  const launched = await openBrowser(config, config.viewport, opts.session, true, log);
  const page = launched.page ?? (await getPage(launched.context));
  const capture: Capture = launched.session
    ? new SessionCapture(launched.session, page, framesDir, config.capture)
    : new FrameCapture(page, framesDir, config.capture);

  // The screencast runs for the whole scenario so the recording boundary can be placed anywhere.
  await capture.start();
  const started = Date.now();
  let error: unknown;
  // Each step's moment, so the take can be reviewed as one labelled sheet without a dry run.
  const stepTimes: { t: number; name: string; detail?: string }[] = [];
  // What the take showed that the author probably did not want on camera.
  const review: string[] = [];
  // A scenario that never calls startRecording() records the whole run, so all of it is on camera.
  const onCamera = () => session.isRecording || !session.events.some((e) => e.type === "recording");
  const busyAt = async (when: string) => {
    const busy = await page.evaluate(loadingIndicator).catch(() => null);
    if (busy && review.filter((r) => r.includes("loading indicator")).length < 3)
      review.push(`${when}: a loading indicator (${busy}) was on screen. If the video should not show it, wait-for what appears after it.`);
  };
  const stamp = () => {
    const t = Math.max(0, capture.now() - (session.events.find((e) => e.type === "recording")?.t ?? 0));
    return `${Math.floor(t / 60000)}:${String(Math.floor((t / 1000) % 60)).padStart(2, "0")}`;
  };
  const pageProblems = new Set<string>();
  page.on("pageerror", (e) => { if (onCamera()) pageProblems.add(`${stamp()} page error: ${e.message.split("\n")[0].slice(0, 160)}`); });
  page.on("response", (r) => {
    const type = r.request().resourceType();
    if (onCamera() && r.status() >= 400 && /^(document|xhr|fetch)$/.test(type)) pageProblems.add(`${stamp()} HTTP ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`);
  });
  const session = new Session(page, config, () => capture.now(), { dry: false }, {
    onStep: async (name, detail) => {
      if (!onCamera() || name === "mark") return;
      stepTimes.push({ t: capture.now(), name, detail });
      if (!/^(zoom|zoomOut|caption|sound|spotlight|spotlightOff|move)$/.test(name)) await busyAt(`step ${stepTimes.length} (${name}${detail ? ` ${detail.slice(0, 40)}` : ""})`);
    },
  }, async (state) => {
    if (state === "start") setTimeout(() => void busyAt("the first frame"), 0);
    capture.setWriting(state === "start" || state === "resume");
    log(`Recording ${state}`);
  });
  // Don't write frames until the scenario opts in; if it never does we keep everything.
  capture.setWriting(true);

  /** Trim the frames to the recording segments and write the manifest. Synchronous, so a signal handler can call it. */
  const save = (frames: FrameIndexEntry[], duration: number) => {
    // Trim frames that fall outside recording segments (pre-roll setup), but keep the frame on
    // screen as each segment starts: a page that is not repainting sends no new one.
    const segments = recordingSegments(session.events, duration);
    const opening = segments.map(([a]) => frames.filter((f) => f.t <= a).pop());
    const kept = frames.filter((f) => opening.includes(f) || segments.some(([a, b]) => f.t >= a - 100 && f.t <= b + 100));
    for (const f of frames) if (!kept.includes(f)) safeUnlink(join(framesDir, f.file));

    const manifest: RecordingManifest = {
      version: 1,
      createdAt: new Date().toISOString(),
      config,
      viewport: config.viewport,
      frameSize: capture.frameSize ?? {
        width: config.viewport.width * config.viewport.deviceScaleFactor,
        height: config.viewport.height * config.viewport.deviceScaleFactor,
      },
      frames: kept,
      events: session.events,
      duration,
    };
    const manifestPath = join(outDir, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    log(`Captured ${kept.length} frames over ${(duration / 1000).toFixed(1)}s -> ${manifestPath}`);
    return { manifest, manifestPath };
  };

  // Ctrl-C or a kill mid-take keeps what was captured, the way a failed run does. The
  // manifest is written before exiting; Playwright's exit handler then kills the browser.
  let interrupted = false;
  const interrupt = (signal: NodeJS.Signals) => {
    interrupted = true;
    const duration = Date.now() - started;
    const exit = () => process.exit(signal === "SIGINT" ? 130 : 143);
    // A session capture answers over HTTP; one that does not answer soon still lets the process go.
    setTimeout(exit, 3000).unref();
    void Promise.resolve(capture.written()).then((frames) => {
      const kept = save(frames, duration).manifest.frames.length;
      log(`Stopped by ${signal}.${kept ? ` The ${kept} frames captured so far were kept. \`screenplay render ${opts.outDir}\` renders them as a partial video.` : ""}`);
    }).finally(() => void launched.close().finally(exit));
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);

  try {
    log("Running scenario");
    await scenario.run(session);
    if (session.isRecording) await session.stopRecording();
  } catch (e) {
    error = e;
  }
  // Closing the tab on an interrupt fails the step in progress; the interrupt finishes the take.
  if (interrupted) await new Promise(() => {});
  const frames = await capture.stop();
  const duration = Date.now() - started;
  await launched.close();
  const { manifest, manifestPath } = save(frames, duration);
  const kept = manifest.frames;
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
  // A failed run keeps what it captured: minutes of footage should never vanish with the error.
  if (error) {
    const e = error instanceof Error ? error : new Error(String(error));
    if (kept.length) e.message += `\n\nThe ${kept.length} frames captured before the failure were kept. \`screenplay render ${opts.outDir}\` renders them as a partial video.`;
    throw e;
  }
  const warnings = [...session.drainNotes(), ...review, ...[...pageProblems].slice(0, 6), ...(await stillStretches(manifest))];
  for (const w of warnings) log(`! ${w}`);
  const stepSheet = await takeSheet(manifest, stepTimes, outDir, config).catch((e) => {
    log(`Step sheet failed: ${(e as Error).message}`);
    return undefined;
  });
  if (stepSheet) log(`Step sheet -> ${stepSheet}`);
  return { outDir, manifestPath, manifest, warnings, stepSheet };
}

/** Runs inside the page. A visible loading indicator's description, or null. */
const loadingIndicator = () => {
  const sel = '[aria-busy="true"], [role="progressbar"], .spinner, .loading, .skeleton, [class*="skeleton" i], [class*="spinner" i]';
  for (const el of Array.from(document.querySelectorAll(sel))) {
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none" || Number(cs.opacity) < 0.1) continue;
    const role = el.getAttribute("role");
    return role ? `role=${role}` : el.getAttribute("aria-busy") ? "aria-busy" : `.${String(el.className).split(/\s+/)[0]}`;
  }
  return null;
};

/**
 * Stretches of the finished video where nothing moves: no repaint, cursor, camera or overlay
 * change. A long one reads as the video having frozen.
 */
async function stillStretches(manifest: RecordingManifest): Promise<string[]> {
  const { planRender } = await import("../compositor/render.js");
  const fps = 10;
  const cfg = resolveConfig(manifest.config, { output: { fps, motionBlur: { enabled: false } }, cards: { intro: false, outro: false } });
  let plan;
  try {
    plan = planRender(manifest, cfg);
  } catch {
    return [];
  }
  const key = (f: (typeof plan.instructions)[number]) =>
    JSON.stringify([f.file, Math.round(f.cam.px), Math.round(f.cam.py), f.cam.scale.toFixed(3), f.cursor && [Math.round(f.cursor.x), Math.round(f.cursor.y), f.cursor.pressed], f.caption?.text, f.hud?.groups, f.spotlight && Math.round(f.spotlight.x)]);
  const out: string[] = [];
  let start = 0;
  for (let i = 1; i <= plan.instructions.length; i++) {
    if (i < plan.instructions.length && key(plan.instructions[i]) === key(plan.instructions[start])) continue;
    const secs = (i - start) / fps;
    if (secs >= 4) {
      const at = start / fps;
      out.push(`${Math.floor(at / 60)}:${String(Math.floor(at % 60)).padStart(2, "0")}: ${secs.toFixed(1)}s with nothing moving. Shorten the wait, wrap it in s.trim(), or give the viewer something to look at (a zoom, a caption).`);
    }
    start = i;
  }
  return out.slice(0, 4);
}

/**
 * One labelled frame per step, from the take itself: what a dry run's contact sheet shows, at no
 * extra cost. Each tile is the frame on screen a moment after its step, once the page repainted.
 */
async function takeSheet(manifest: RecordingManifest, steps: { t: number; name: string; detail?: string }[], outDir: string, config: ScenarioConfig) {
  if (!steps.length || !config.dryRun.contactSheet || !manifest.frames.length) return undefined;
  const { frameIndexAt } = await import("../compositor/plan.js");
  const items = steps.map((st, i) => {
    const f = manifest.frames[frameIndexAt(manifest.frames, st.t + 150)];
    return { file: join(outDir, "frames", f.file), label: `${i + 1}. ${st.name}${st.detail ? " · " + st.detail : ""}` };
  });
  const sheet = join(outDir, "steps.jpg");
  await makeContactSheet(items, sheet, {
    columns: config.dryRun.columns, cellWidth: Math.round(config.viewport.width * config.dryRun.scale),
    aspect: config.viewport.width / config.viewport.height, browser: config.browser,
  });
  return sheet;
}

/** Recording segments as [start, end] in ms. Implicit whole-run segment if the scenario never opted in. */
export function recordingSegments(events: RecordingManifest["events"], duration: number): [number, number][] {
  const segs: [number, number][] = [];
  let open: number | null = null;
  let sawAny = false;
  // In time order, so a pause and resume added to the end of a hand-edited manifest still apply.
  for (const ev of [...events].sort((a, b) => a.t - b.t)) {
    if (ev.type !== "recording") continue;
    sawAny = true;
    if ((ev.state === "start" || ev.state === "resume") && open === null) open = ev.t;
    if ((ev.state === "pause" || ev.state === "stop") && open !== null) {
      segs.push([open, ev.t]);
      open = null;
    }
  }
  if (open !== null) segs.push([open, duration]);
  if (!sawAny) return [[0, duration]];
  return segs;
}

async function getPage(context: import("playwright").BrowserContext): Promise<Page> {
  const pages = context.pages();
  return pages[0] ?? (await context.newPage());
}

function safeUnlink(p: string) {
  try {
    unlinkSync(p);
  } catch {}
}

// ---------------------------------------------------------------------------
// Dry run
// ---------------------------------------------------------------------------

export interface DryRunOptions {
  outDir: string;
  /** Skip pacing (instant typing, no waits). Quicker, but no longer the same run the recording will be. */
  fast?: boolean;
  config?: UserScenarioConfig;
  log?: (msg: string) => void;
  /** Run in a tab of the live session's browser when it fits. See RecordOptions.session. */
  session?: boolean;
}

export interface DryRunResult {
  outDir: string;
  steps: { index: number; name: string; detail?: string; file: string }[];
  contactSheet?: string;
  error?: string;
  warnings: string[];
}

/**
 * Execute the scenario exactly as a recording would (same typing cadence, waits, cursor
 * travel and click holds) but without capturing or rendering, taking a screenshot after
 * every action. Because the page sees the same input at the same pace, a dry run that
 * passes is a recording that will pass. `fast` trades that guarantee for speed.
 */
export async function dryRunScenario(scenario: Scenario, opts: DryRunOptions): Promise<DryRunResult> {
  const log = opts.log ?? (() => {});
  const config = resolveConfig(scenario.config, opts.config);
  const outDir = resolve(opts.outDir);
  const shotsDir = join(outDir, "dry-run");
  if (existsSync(shotsDir)) rmSync(shotsDir, { recursive: true, force: true });
  mkdirSync(shotsDir, { recursive: true });

  const scale = config.dryRun.scale;
  // Render at a lower device scale factor so screenshots are cheap.
  const viewport = { ...config.viewport, deviceScaleFactor: Math.max(0.25, config.viewport.deviceScaleFactor * scale) };
  const launched = await openBrowser(config, viewport, opts.session, false, log);
  const page = launched.page ?? (await getPage(launched.context));
  const steps: DryRunResult["steps"] = [];
  let index = 0;
  const start = Date.now();

  const session = new Session(page, { ...config, viewport }, () => Date.now() - start, { dry: true, fast: opts.fast }, {
    onStep: async (name, detail) => {
      index++;
      const file = `step-${String(index).padStart(3, "0")}.jpg`;
      // A click can kick off a navigation; screenshots fail mid-navigation, so retry briefly.
      for (let attempt = 0; ; attempt++) {
        try {
          await page.screenshot({ path: join(shotsDir, file), type: "jpeg", quality: 80 });
          break;
        } catch (e) {
          if (attempt >= 5) throw e;
          await page.waitForLoadState("load", { timeout: 3000 }).catch(() => {});
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      steps.push({ index, name, detail, file });
      log(`  ${index}. ${name}${detail ? ` ${detail}` : ""}`);
    },
  });

  let error: string | undefined;
  try {
    await scenario.run(session);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    index++;
    const file = `step-${String(index).padStart(3, "0")}-error.jpg`;
    await page.screenshot({ path: join(shotsDir, file), type: "jpeg", quality: 80 }).catch(() => {});
    steps.push({ index, name: "error", detail: error, file });
    log(`  ! ${error}`);
  }
  await launched.close();
  const warnings = session.drainNotes();
  for (const w of warnings) log(`  ! ${w}`);

  writeFileSync(join(shotsDir, "steps.json"), JSON.stringify({ steps, error, warnings, config }, null, 2));
  let contactSheet: string | undefined;
  if (config.dryRun.contactSheet && steps.length) {
    const sheetPath = join(shotsDir, "contact-sheet.jpg");
    contactSheet = sheetPath;
    await makeContactSheet(
      steps.map((s) => ({ file: join(shotsDir, s.file), label: `${s.index}. ${s.name}${s.detail ? " · " + s.detail : ""}` })),
      sheetPath,
      { columns: config.dryRun.columns, cellWidth: Math.round(config.viewport.width * scale), aspect: config.viewport.width / config.viewport.height, browser: config.browser },
    );
    log(`Contact sheet -> ${contactSheet}`);
  }
  return { outDir, steps, contactSheet, error, warnings };
}

export { Session } from "./session.js";
export type { ScenarioConfig };
