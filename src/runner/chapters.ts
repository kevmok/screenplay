/**
 * Recording a scenario in chapters. Sequential chapters share one screencast.
 * Each independent tab in a parallel batch supplies its own screencast and clock.
 * Each `s.chapter()` notes when it began and ended, and the save splits the frames and events into
 * a folder per chapter, each an ordinary one-take manifest on the chapter's own clock, listed in
 * order by `take.json`. A run can record every chapter, or only some of an existing take's, and
 * keep the rest. See docs/plans/chapters.md.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { Effect } from "effect";
import type {
  FrameIndexEntry,
  Point,
  RecordedEvent,
  RecordingManifest,
  ScenarioConfig,
} from "../types.js";
import { ConfigError, StepError, messageOf, type RenderError } from "../errors.js";
import { recordingSegments } from "../compositor/plan.js";
import {
  chapterList,
  findChapter,
  readTake,
  TAKE_FILE,
  type TakeChapter,
  type TakeManifest,
} from "../schema/take.js";
import { entryKey, LAYOUT_FILE, LAYOUT_VERSION, readLayoutLog, toEntry } from "../layout-log.js";
import type { ChapterSpec, Session } from "./session.js";

/** The command that records chapters of the take again: these, or this one and every one after it. */
export type Rerecord = (which: { chapters: number[] } | { from: number }) => string;

/** Which chapters a run records. Neither: every one, into a new take. */
export interface ChapterSelection {
  /** Only these chapters, by name or number from 1. The take's others are kept. */
  only?: ReadonlyArray<string | number>;
  /** This chapter and every one after it. */
  from?: string | number;
}

/**
 * What a run does with a chapter. `replay` runs it off camera because a chapter to record starts
 * where it ends; `skip` leaves its code unrun and the take's recording of it as it was.
 */
type Mode = "record" | "replay" | "skip";

export interface ChapterReview {
  steps: { t: number; name: string; detail?: string; loading?: string }[];
  loadingAtStart: { t: number; busy: string }[];
  pageProblems: { t: number; problem: string }[];
}

/** A complete recording from a separate tab, staged below the take's frames directory. */
export interface ChapterSource {
  dir: string;
  events: RecordedEvent[];
  frames: FrameIndexEntry[];
  frameSize: { width: number; height: number } | null;
  review: ChapterReview;
}

export type RecordTab = (
  index: number,
  run: (session: Session, now: () => number) => Promise<void>,
) => Promise<ChapterSource>;

interface ChapterRun {
  cursor?: Point;
  isolated?: boolean;
  source?: ChapterSource;
  /** Its place in the scenario, from 1. */
  index: number;
  name: string;
  setup: boolean;
  mode: Mode;
  /** Why a chapter this run was to record or replay did not run. */
  skipped?: string;
  /** On the capture's clock, from before its setup to after its body. */
  start?: number;
  end?: number;
  /** Its events in the session's log. */
  eventsFrom?: number;
  eventsTo?: number;
  failure?: StepError;
  /** The session's notes from its steps, warnings it carries. */
  notes: string[];
}

/** A chapter recorded by this run, as saved. */
export interface SavedChapter {
  review?: ChapterReview;
  index: number;
  name: string;
  /** The chapter's folder, absolute. */
  dir: string;
  manifest: RecordingManifest;
  manifestPath: string;
  /** Where the chapter sat on the capture's clock, to find its steps and page problems. */
  start: number;
  end: number;
  status: "recorded" | "failed";
  error?: string;
  notes: string[];
}

export interface SavedTake {
  takePath: string;
  take: TakeManifest;
  chapters: SavedChapter[];
  /** Frames kept, over every chapter. */
  kept: number;
}

const label = (index: number, name: string) => `chapter ${index} ${JSON.stringify(name)}`;
const Label = (index: number, name: string) => `Chapter ${index} ${JSON.stringify(name)}`;
/** A chapter's failure as a sentence about the chapter. A failed setup already names it. */
const failedLine = (index: number, name: string, e: StepError) =>
  e.message.startsWith(Label(index, name))
    ? e.message
    : `${Label(index, name)} failed: ${e.message}`;

/** `Promote to production` -> `promote-to-production`, for the chapter's folder. */
const slug = (name: string) =>
  name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "") || "chapter";

/**
 * The newest take of a scenario under `recordings/` that was recorded in chapters: where
 * `record --chapter` goes when no `-o` names one.
 */
export function latestTake(name: string, root = "recordings"): string | undefined {
  if (!existsSync(root)) return undefined;
  const found = readdirSync(root)
    .filter((d) => d.startsWith(`${name}-`) && existsSync(join(root, d, TAKE_FILE)))
    .sort();
  const newest = found.at(-1);
  return newest ? join(root, newest) : undefined;
}

/** Where a chapter's cursor stood when it ended: its last pointer event on camera. */
function endCursor(manifestPath: string): Point | undefined {
  try {
    const m = JSON.parse(readFileSync(manifestPath, "utf8")) as { events?: RecordedEvent[] };
    const last = (m.events ?? [])
      .filter((e) => e.type === "mouse" || e.type === "mousedown" || e.type === "mouseup")
      .at(-1);
    return last && "x" in last ? { x: last.x, y: last.y } : undefined;
  } catch {
    // Unreadable, the chapter starts where the cursor is: a jump the render glides over.
    return undefined;
  }
}

/** Move only the opening and the start of the first glide. Its target and all presses stay put. */
function alignOpeningCursor(events: RecordedEvent[], at: Point): Point | undefined {
  const start = events.findIndex((e) => e.type === "recording" && e.state === "start");
  if (start < 0) return;
  const opening = events[start + 1];
  if (opening?.type !== "mouse") return;
  const dx = at.x - opening.x;
  const dy = at.y - opening.y;
  opening.x = at.x;
  opening.y = at.y;
  const glide: Extract<RecordedEvent, { type: "mouse" }>[] = [];
  for (let i = start + 2; i < events.length; i++) {
    const event = events[i];
    if (event.type === "mousedown" || event.type === "mouseup") {
      if (!glide.length) return;
      break;
    }
    if (event.type === "step" && glide.length) break;
    if (event.type === "mouse") glide.push(event);
  }
  // A chapter without any movement passes its corrected opening to the next tab.
  if (!glide.length) return at;
  if (glide.length < 2) return;
  const end = glide[glide.length - 1].t;
  const duration = end - glide[0].t;
  if (duration <= 0) return;
  for (const sample of glide) {
    const weight = (end - sample.t) / duration;
    sample.x += dx * weight;
    sample.y += dy * weight;
  }
}

/** An event moved to a chapter's clock. */
const shifted = (e: RecordedEvent, by: number): RecordedEvent =>
  e.type === "idle" || e.type === "loading"
    ? { ...e, t: e.t - by, end: e.end - by }
    : { ...e, t: e.t - by };

/**
 * The loading spans on screen during a chapter, cut to it. The take logs them by the time the page
 * showed them, after the session's events, so they are not in any chapter's run of events, and one
 * may run across two chapters.
 */
export const loadingIn = (
  events: readonly RecordedEvent[],
  start: number,
  end: number,
): RecordedEvent[] =>
  events.flatMap((e) =>
    e.type === "loading" && e.end > start && e.t < end
      ? [{ ...e, t: Math.max(e.t, start), end: Math.min(e.end, end) }]
      : [],
  );

/**
 * The redactions still on as the event at `from` is logged, with where their elements last were.
 * A redaction is logged once, as it begins, which may be in an earlier chapter or before the
 * first (a config's are armed at the first `goto`), and the page reports an element only when it
 * moves. A chapter's manifest without them would show what the take hides.
 */
export function redactionsOn(events: readonly RecordedEvent[], from: number): RecordedEvent[] {
  const on = new Map<string, { redact: RecordedEvent; track?: RecordedEvent }>();
  for (const e of events.slice(0, from)) {
    if (e.type === "redact") on.set(e.id, { redact: e });
    else if (e.type === "unredact") on.delete(e.id);
    else if (e.type === "track") {
      const rule = on.get(e.id);
      if (rule) rule.track = e;
    }
  }
  return [...on.values()].flatMap((r) => (r.track ? [r.redact, r.track] : [r.redact]));
}

/**
 * The chapters of one run: which to record, replay or skip, what each did, and how to save them.
 * Inert for a scenario that never calls `s.chapter()` and was not asked for chapters.
 */
export class ChapterRecorder {
  readonly runs: ChapterRun[] = [];
  /** The scenario's code returned: every chapter it has was seen. */
  finished = false;
  /**
   * The take was saved. An interrupted scenario's code runs on until its tab closes; the chapters
   * it reaches after that are not the take's.
   */
  private closed = false;
  /** What the save wrote, for the layout log to be split by once its reads are done. */
  private saved: SavedTake | undefined;
  private readonly tab = new AsyncLocalStorage<Session>();

  /** Closures over the scenario's session follow their own batch tab, too. */
  scenarioSession(session: Session) {
    return new Proxy(session, {
      get: (target, key) => Reflect.get(this.tab.getStore() ?? target, key),
      set: (target, key, value) => Reflect.set(this.tab.getStore() ?? target, key, value),
    });
  }

  private constructor(
    readonly outDir: string,
    /** The take this run adds to, when it records only some chapters. */
    readonly previous: TakeManifest | undefined,
    /** By name: the chapters to record, and the ones to replay off camera before them. */
    private readonly record: Set<string> | undefined,
    private readonly replay: Set<string>,
    readonly scenarioFile: string | undefined,
    private readonly rerecord: Rerecord,
    /** `--from`'s chapter: it and every chapter after it are recorded, ones the take never reached too. */
    private readonly from?: string,
  ) {}

  /** `--from`'s chapter has begun. */
  private fromReached = false;

  /** Whether the run is about chapters: it was asked for some, or the scenario has them. */
  get active() {
    return this.record !== undefined || this.runs.length > 0;
  }

  /** Recording only some chapters adds to the take in `outDir`; recording all starts a new one. */
  get selective() {
    return this.record !== undefined;
  }

  /**
   * The run's plan. Recording only some chapters needs the take they belong to, whose list says
   * which chapters have a setup: a chapter without one is replayed off camera from the nearest
   * chapter before it that has one, because the scenario's chapters are only known as it runs.
   */
  static plan = Effect.fnUntraced(function* (
    outDir: string,
    selection: ChapterSelection | undefined,
    scenarioName: string | undefined,
    scenarioFile: string | undefined,
    rerecord: Rerecord = (which) => rerecordCommand(scenarioFile, outDir, which),
  ): Effect.fn.Return<ChapterRecorder, ConfigError | RenderError> {
    const wanted = [
      ...(selection?.only ?? []),
      ...(selection?.from !== undefined ? [selection.from] : []),
    ];
    if (!wanted.length)
      return new ChapterRecorder(outDir, undefined, undefined, new Set(), scenarioFile, rerecord);
    const take = yield* readTake(outDir);
    if (!take) {
      return yield* new ConfigError({
        message: `${outDir} has no chapters recorded yet (no ${TAKE_FILE}), so there is nothing to keep. Record every chapter first, without --chapter or --from.`,
      });
    }
    if (scenarioName && take.name && take.name !== scenarioName) {
      return yield* new ConfigError({
        message: `${outDir} is a take of "${take.name}", not of "${scenarioName}". Pass the take of this scenario with -o.`,
      });
    }
    const pick = (want: string | number, flag: string) => {
      const i = findChapter(take.chapters, want);
      return i === undefined
        ? Effect.fail(
            new ConfigError({
              message: `${flag} ${JSON.stringify(want)}: ${outDir} has no such chapter. Its chapters: ${chapterList(take.chapters)}.`,
            }),
          )
        : Effect.succeed(i);
    };
    const record = new Set<string>();
    for (const want of selection?.only ?? [])
      record.add(take.chapters[yield* pick(want, "--chapter")].name);
    if (selection?.from !== undefined)
      for (const c of take.chapters.slice(yield* pick(selection.from, "--from")))
        record.add(c.name);
    const needed = new Set(record);
    for (let i = take.chapters.length - 1; i > 0; i--)
      if (needed.has(take.chapters[i].name) && !take.chapters[i].setup)
        needed.add(take.chapters[i - 1].name);
    const replay = new Set([...needed].filter((n) => !record.has(n)));
    const from =
      selection?.from !== undefined
        ? take.chapters[yield* pick(selection.from, "--from")].name
        : undefined;
    return new ChapterRecorder(outDir, take, record, replay, scenarioFile, rerecord, from);
  });

  private modeOf(name: string): Mode {
    if (!this.record) return "record";
    if (name === this.from) this.fromReached = true;
    // A take stopped early lists only the chapters it reached, so the ones after are named as they come.
    if (this.fromReached) this.record.add(name);
    return this.record.has(name) ? "record" : this.replay.has(name) ? "replay" : "skip";
  }

  /** Did a chapter run to its end, so the chapter after it can start where it ended? */
  private static ranThrough(run: ChapterRun) {
    return run.mode !== "skip" && !run.skipped && !run.failure && run.end !== undefined;
  }

  /** Reserve indices before opening tabs. Completion order never changes the take. */
  private register(spec: ChapterSpec): ChapterRun {
    const index = this.runs.length + 1;
    if (this.runs.some((r) => r.name === spec.name)) {
      throw new StepError({
        step: `chapter ${spec.name}`,
        message: `Two chapters are named ${JSON.stringify(spec.name)}. Give each its own name: a chapter is re-recorded by its name.`,
      });
    }
    const run: ChapterRun = {
      index,
      name: spec.name,
      setup: !!spec.setup,
      mode: this.modeOf(spec.name),
      notes: [],
    };
    this.runs.push(run);
    return run;
  }

  hook(session: Session, now: () => number, log: (s: string) => void) {
    return async (spec: ChapterSpec) => {
      if (!this.closed) await this.execute(this.register(spec), spec, session, now, log);
    };
  }

  batchHook(session: Session, now: () => number, log: (s: string) => void, recordTab: RecordTab) {
    return async (specs: readonly ChapterSpec[]) => {
      for (let i = 0; i < specs.length && !this.closed;) {
        // Keep the last chapter on the original tab. A dependent chapter or arbitrary
        // scenario code after the batch can continue from exactly where it ended.
        let end = i + 1;
        const redactions = session.snapshotRedactions();
        if (redactions && specs[i].setup)
          while (end < specs.length && specs[end].setup && end - i < 4) end++;
        const group = specs.slice(i, end).map((spec) => ({ spec, run: this.register(spec) }));
        const done = await Promise.allSettled(
          group.map(async ({ spec, run }, j) => {
            if (!redactions || j === group.length - 1 || run.mode === "skip")
              return this.execute(run, spec, session, now, log, j > 0);
            run.isolated = true;
            try {
              run.source = await recordTab(run.index, (tab, clock) =>
                this.tab.run(tab, async () => {
                  await tab.installRedactions(redactions);
                  await this.execute(run, spec, tab, clock, log, j > 0);
                }),
              );
            } catch (cause) {
              run.failure ??= new StepError({
                step: label(run.index, run.name),
                message: messageOf(cause),
                cause,
              });
            }
          }),
        );
        for (const result of done) if (result.status === "rejected") throw result.reason;
        // The preceding tab may have finished last. Only now are its coordinates known.
        for (const { run } of group.slice(1)) {
          if (run.mode !== "record" || run.eventsFrom === undefined) continue;
          const at = this.runs[run.index - 2]?.cursor ?? this.endOfChapterBefore(run.index);
          if (!at) continue;
          const events = run.isolated ? run.source?.events : session.events;
          if (!events) continue;
          const parked = alignOpeningCursor(events.slice(run.eventsFrom, run.eventsTo), at);
          if (parked) {
            run.cursor = parked;
            if (!run.isolated) await session.placeCursor(parked);
          }
        }
        i = end;
      }
    };
  }

  private async execute(
    run: ChapterRun,
    spec: ChapterSpec,
    session: Session,
    now: () => number,
    log: (s: string) => void,
    deferCursor = false,
  ) {
    if (this.closed) return;
    const { index } = run;
    const title = Label(index, spec.name);
    if (run.mode === "skip") {
      log(`${title}: not recorded this time; the take's recording of it is kept`);
      return;
    }
    const before = this.runs[index - 2];
    if (!spec.setup && before && !ChapterRecorder.ranThrough(before)) {
      const why = before.failure
        ? "which failed"
        : before.skipped
          ? "which was not recorded"
          : "which this run did not play";
      run.skipped = `it has no setup, so it starts where ${label(before.index, before.name)} ends, ${why}`;
      if (before.mode === "skip" && !before.skipped)
        run.skipped += `. Record it with --chapter ${before.index} too, or give it a setup`;
      log(`${title} was not ${run.mode === "replay" ? "played" : "recorded"}: ${run.skipped}.`);
      return;
    }
    // A structural mistake, such as a chapter that begins while recording, fails the run.
    session.beginChapter(spec.name, index);
    run.start = run.isolated ? 0 : now();
    run.eventsFrom = session.events.length;
    log(
      run.mode === "replay"
        ? `${title}, off camera: the chapter after it starts where it ends`
        : title,
    );
    const previousReplay = run.mode === "replay" ? session.setReplay(true) : undefined;
    try {
      if (spec.setup) {
        try {
          await spec.setup(session);
        } catch (cause) {
          throw new StepError({
            step: `${label(index, spec.name)} setup`,
            message: `${title} did not reach its start state: its setup failed: ${messageOf(cause)}`,
            cause,
          });
        }
      }
      if (run.mode === "record") {
        // The cursor starts where the chapter before left it, so the cut between them doesn't jump.
        const at = deferCursor ? undefined : (before?.cursor ?? this.endOfChapterBefore(index));
        const here = session.cursorPosition;
        if (at && Math.hypot(at.x - here.x, at.y - here.y) > 0.5) await session.placeCursor(at);
        await session.startRecording();
      }
      await spec.body(session);
    } catch (cause) {
      // The run goes on: a later chapter with a setup of its own can still be recorded.
      run.failure =
        cause instanceof StepError
          ? cause
          : new StepError({ step: label(index, spec.name), message: messageOf(cause), cause });
      if (!this.closed) log(failedLine(index, spec.name, run.failure).split("\n")[0]);
    } finally {
      if (previousReplay !== undefined) session.setReplay(previousReplay);
      await session.endChapter();
      run.end = now();
      run.eventsTo = session.events.length;
      run.notes = session.drainNotes();
      run.cursor = session.cursorPosition;
    }
  }

  /** Where the take's recording of the chapter before `index` left the cursor. */
  private endOfChapterBefore(index: number): Point | undefined {
    const before = this.runs[index - 2];
    const entry = before && this.previous?.chapters.find((c) => c.name === before.name);
    return entry?.dir && entry.status === "recorded"
      ? endCursor(join(this.outDir, entry.dir, "manifest.json"))
      : undefined;
  }

  /**
   * Split the run's frames and events into a folder per chapter it recorded, and write take.json.
   * Synchronous, so a second signal can call it. Frames no chapter kept are deleted with the
   * capture's folder. `config` is the config as a manifest keeps it.
   */
  save(
    { duration, events }: { duration: number; events: RecordedEvent[] },
    frames: FrameIndexEntry[],
    frameSize: { width: number; height: number } | null,
    config: ScenarioConfig,
    framesDir: string,
    log: (s: string) => void,
  ): SavedTake {
    this.closed = true;
    const outDir = resolve(this.outDir);
    const chaptersDir = join(outDir, "chapters");
    const at = new Date().toISOString();
    const takePath = join(outDir, TAKE_FILE);
    // Asked for chapters the scenario never reached, or no longer has: the take stays as it was.
    if (this.selective && this.previous && !this.runs.length) {
      rmSync(framesDir, { recursive: true, force: true });
      return { takePath, take: this.previous, chapters: [], kept: 0 };
    }
    // Recording every chapter starts the take again; an older take or single take in the folder goes.
    if (!this.selective) {
      rmSync(chaptersDir, { recursive: true, force: true });
      rmSync(join(outDir, "manifest.json"), { force: true });
    }
    // A chapter whose recording never started (its setup failed) has nothing on camera to keep.
    const recorded = this.runs.filter(
      (r) =>
        r.mode === "record" &&
        r.start !== undefined &&
        (!r.isolated || !!r.source) &&
        (r.source?.events ?? events)
          .slice(r.eventsFrom, r.eventsTo)
          .some((e) => e.type === "recording" && e.state === "start"),
    );
    const plans = recorded.map((run) => {
      const start = run.start!;
      const end = run.end ?? duration;
      const logEvents = run.source?.events ?? events;
      const own = logEvents
        .slice(run.eventsFrom, run.eventsTo ?? events.length)
        .filter((e) => e.type !== "loading");
      const evs = [
        ...redactionsOn(logEvents, run.eventsFrom ?? 0),
        ...own,
        ...loadingIn(logEvents, start, end),
      ].map((e) => shifted(e, start));
      const length = end - start;
      // As for a single take: the frames inside the recording, and the one on screen as each part starts.
      const segments = recordingSegments(evs, length);
      const mine = (run.source?.frames ?? frames).map((f) => ({ t: f.t - start, file: f.file }));
      const opening = segments.map(([a]) => mine.filter((f) => f.t <= a).pop());
      const kept = mine.filter(
        (f) => opening.includes(f) || segments.some(([a, b]) => f.t >= a - 100 && f.t <= b + 100),
      );
      const dir = join(chaptersDir, `${String(run.index).padStart(2, "0")}-${slug(run.name)}`);
      return { run, start, end, evs, length, kept, dir, fromDir: run.source?.dir ?? framesDir };
    });
    // A frame two chapters show (one held through a setup that never repainted) is copied for the first.
    const users = new Map<string, number>();
    for (const p of plans)
      for (const f of p.kept) {
        const path = join(p.fromDir, f.file);
        users.set(path, (users.get(path) ?? 0) + 1);
      }

    const saved: SavedChapter[] = [];
    for (const p of plans) {
      const old = this.previous?.chapters.find((c) => c.name === p.run.name)?.dir;
      if (old) rmSync(join(outDir, old), { recursive: true, force: true });
      rmSync(p.dir, { recursive: true, force: true });
      mkdirSync(join(p.dir, "frames"), { recursive: true });
      for (const f of p.kept) {
        const from = join(p.fromDir, f.file),
          to = join(p.dir, "frames", f.file);
        const left = users.get(from)! - 1;
        users.set(from, left);
        if (left > 0) copyFileSync(from, to);
        else renameSync(from, to);
      }
      const layout = join(p.fromDir, LAYOUT_FILE);
      if (p.run.source && existsSync(layout)) renameSync(layout, join(p.dir, LAYOUT_FILE));
      const manifest: RecordingManifest = {
        version: 1,
        createdAt: at,
        config,
        viewport: config.viewport,
        frameSize: p.run.source?.frameSize ??
          frameSize ?? {
            width: config.viewport.width * config.viewport.deviceScaleFactor,
            height: config.viewport.height * config.viewport.deviceScaleFactor,
          },
        frames: p.kept,
        events: p.evs,
        duration: p.length,
      };
      const manifestPath = join(p.dir, "manifest.json");
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      const interrupted = p.run.end === undefined;
      const error = p.run.failure?.message ?? (interrupted ? STOPPED : undefined);
      saved.push({
        review: p.run.source?.review,
        index: p.run.index,
        name: p.run.name,
        dir: p.dir,
        manifest,
        manifestPath,
        start: p.start,
        end: p.end,
        status: error ? "failed" : "recorded",
        error,
        notes: p.run.notes,
      });
      log(
        `${Label(p.run.index, p.run.name)}: ${p.kept.length} frames over ${(p.length / 1000).toFixed(1)}s -> ${manifestPath}`,
      );
    }
    rmSync(framesDir, { recursive: true, force: true });

    const entries: TakeChapter[] = this.runs.map((run) => {
      const mine = saved.find((c) => c.index === run.index);
      if (mine)
        return {
          name: run.name,
          dir: relative(outDir, mine.dir),
          setup: run.setup,
          status: mine.status,
          ...(mine.error ? { error: mine.error } : {}),
          recordedAt: at,
        };
      const old = this.selective
        ? this.previous?.chapters.find((c) => c.name === run.name)
        : undefined;
      const why = run.failure?.message ?? run.skipped;
      // Asked for and not recorded, the take keeps the recording it had, and says why.
      if (old) return { ...old, setup: run.setup };
      // One whose setup failed has nothing on camera; it failed all the same.
      return {
        name: run.name,
        setup: run.setup,
        status: run.failure ? ("failed" as const) : ("pending" as const),
        ...(why ? { error: why } : {}),
      };
    });
    const seen = new Set(this.runs.map((r) => r.name));
    for (const c of this.previous?.chapters ?? []) {
      if (seen.has(c.name)) continue;
      // A run that stopped early never reached them, so they stay as they were. One that ran to
      // its end has every chapter the scenario has: one it no longer has goes.
      if (!this.finished) entries.push(c);
      else if (c.dir) {
        rmSync(join(outDir, c.dir), { recursive: true, force: true });
        log(`Chapter ${JSON.stringify(c.name)} is no longer in the scenario; removed ${c.dir}`);
      }
    }
    const take: TakeManifest = {
      version: 1,
      ...(config.name ? { name: config.name } : {}),
      ...(this.scenarioFile ? { scenario: this.scenarioFile } : {}),
      createdAt: (this.selective && this.previous?.createdAt) || at,
      updatedAt: at,
      config,
      ...(this.selective && this.previous?.renderConfig
        ? { renderConfig: this.previous.renderConfig }
        : {}),
      chapters: entries,
    };
    writeFileSync(`${takePath}.tmp`, JSON.stringify(take, null, 2));
    renameSync(`${takePath}.tmp`, takePath);
    // Counted in the run's own log: a chapter's manifest repeats the redactions still on as it starts.
    const redactions =
      events.filter((e) => e.type === "redact").length +
      this.runs.reduce(
        (n, r) => n + (r.source?.events.filter((e) => e.type === "redact").length ?? 0),
        0,
      );
    if (redactions) {
      log(
        `Redacted ${redactions} target${redactions > 1 ? "s" : ""} in every video, GIF and sheet made from this take; its raw frames and layout logs in ${outDir} are not, so share what you render, never the take folder`,
      );
    }
    this.saved = {
      takePath,
      take,
      chapters: saved,
      kept: saved.reduce((n, c) => n + c.manifest.frames.length, 0),
    };
    return this.saved;
  }

  /**
   * Give each chapter this run saved its part of the take's layout log, on its own clock, and
   * remove the take's: a later run that records other chapters writes the take's again. Run once
   * the log's last reads are written. A chapter without one renders all the same; only an edit
   * that names an element needs it.
   */
  splitLayout(outDir: string, log: (s: string) => void) {
    return Effect.gen({ self: this }, function* () {
      const file = join(outDir, LAYOUT_FILE);
      const saved = this.saved;
      if (!saved || !existsSync(file)) return;
      const layout = yield* readLayoutLog(outDir);
      if (!layout) return;
      for (const ch of saved.chapters) {
        if (ch.review) continue; // A separate tab already supplied its own log.
        const header = JSON.stringify({ layout: LAYOUT_VERSION, viewport: layout.viewport });
        const lines = [header];
        let last = new Map<string, string>();
        // The log writes a snapshot only when the page changed, so the one in force as the chapter
        // began opens its log, at its first moment. A read is timed as it starts, so reads queued
        // behind a slow one can all land after the chapter began: its first read opens it then.
        const within = layout.snapshots.filter((x) => x.t > ch.start && x.t <= ch.end);
        const opening = layout.snapshots.filter((x) => x.t <= ch.start).at(-1) ?? within.shift();
        for (const snap of opening ? [{ ...opening, t: ch.start }, ...within] : within) {
          const next = new Map(
            snap.elements.map((e) => [entryKey(e.role, e.name, e.nth), JSON.stringify(toEntry(e))]),
          );
          const set = [...next]
            .filter(([k, v]) => last.get(k) !== v)
            .map(([, v]) => JSON.parse(v) as unknown);
          const gone = [...last.keys()]
            .filter((k) => !next.has(k))
            .map((k) => k.split("\u0000").map((x, i) => (i === 2 ? Number(x) : x)));
          last = next;
          if (lines.length > 1 && !set.length && !gone.length) continue;
          lines.push(JSON.stringify({ t: snap.t - ch.start, why: snap.why, set, gone }));
        }
        writeFileSync(join(ch.dir, LAYOUT_FILE), lines.join("\n") + "\n");
      }
      rmSync(file, { force: true });
    }).pipe(
      // The chapters are saved; a log that cannot be split costs only edits that name an element.
      Effect.catchTag("RenderError", (e) =>
        Effect.sync(() => log(`The layout log was not split into the chapters: ${e.message}`)),
      ),
    );
  }

  /**
   * What went wrong with the chapters this run was to record, as the record's failure: each that
   * failed or could not run, the ones kept, and the command that records the rest. Undefined when
   * every chapter it was asked for was recorded.
   */
  failure(saved: SavedTake | undefined): StepError | undefined {
    const lines: string[] = [];
    const redo: number[] = [];
    let cause: unknown;
    const wanted = this.runs.filter((r) => r.mode === "record");
    for (const run of wanted) {
      const mine = saved?.chapters.find((c) => c.index === run.index);
      if (mine && mine.status === "recorded") continue;
      redo.push(run.index);
      cause ??= run.failure;
      if (run.failure) lines.push(failedLine(run.index, run.name, run.failure));
      else if (run.skipped)
        lines.push(`${Label(run.index, run.name)} was not recorded: ${run.skipped}.`);
      else lines.push(`${Label(run.index, run.name)} was stopped before it ended.`);
    }
    const missing = this.record
      ? [...this.record].filter((n) => !this.runs.some((r) => r.name === n))
      : [];
    if (this.finished && missing.length)
      lines.push(`The scenario no longer has ${missing.map((n) => JSON.stringify(n)).join(", ")}.`);
    if (this.selective && this.finished && !this.runs.length)
      lines.push("The scenario has no s.chapter() calls, so there is no chapter to record.");
    if (!lines.length) return undefined;
    const kept = (saved?.take.chapters ?? []).flatMap((c, i) =>
      c.status === "recorded" && !redo.includes(i + 1)
        ? [`${i + 1} ${JSON.stringify(c.name)}`]
        : [],
    );
    if (kept.length)
      lines.push(
        `Kept in ${this.outDir}: chapter${kept.length > 1 ? "s" : ""} ${kept.join(", ")}.`,
      );
    const partial =
      saved?.chapters.filter((c) => c.status === "failed" && c.manifest.frames.length) ?? [];
    for (const c of partial)
      lines.push(
        `The frames of ${label(c.index, c.name)} up to the failure are in ${relative(process.cwd(), c.dir) || c.dir}; \`screenplay render\` on that folder renders them alone.`,
      );
    if (redo.length)
      lines.push(
        `Record ${redo.length > 1 ? "them" : "it"} again: ${this.rerecord({ chapters: redo })}`,
      );
    const first = this.runs.find((r) => r.index === redo[0]);
    return new StepError({
      step: first ? label(first.index, first.name) : "chapters",
      message: lines.join("\n"),
      cause,
    });
  }

  /**
   * What an interrupted take kept, as its last line says it: the chapters recorded, and the
   * command that records the one stopped and every one after it.
   */
  stoppedNote(saved: SavedTake): string {
    const kept = saved.take.chapters.flatMap((c, i) =>
      c.status === "recorded" ? [`${i + 1} ${JSON.stringify(c.name)}`] : [],
    );
    // The first chapter this run was to record and did not finish: the one stopped, even in its setup.
    const from =
      this.runs.find(
        (r) =>
          r.mode === "record" &&
          saved.chapters.find((c) => c.index === r.index)?.status !== "recorded",
      )?.index ?? this.runs.length + 1;
    return `${kept.length ? `Kept chapter${kept.length > 1 ? "s" : ""} ${kept.join(", ")}.` : "No chapter was recorded to its end."} Record the rest: ${this.rerecord({ from })}`;
  }
}

/** Why a chapter that a signal stopped is not recorded. */
const STOPPED = "Stopped before it ended.";

/** The command that records these chapters of the take again. */
export const rerecordCommand = (
  scenarioFile: string | undefined,
  outDir: string,
  which: { chapters: number[] } | { from: number },
) =>
  `screenplay record ${scenarioFile ?? "<scenario>"} ${"from" in which ? `--from ${which.from}` : which.chapters.map((n) => `--chapter ${n}`).join(" ")} -o ${outDir}`;

/** Take.json and the chapter folders, removed when a single take is recorded into the folder. */
export function clearChapters(outDir: string) {
  rmSync(join(outDir, TAKE_FILE), { force: true });
  rmSync(join(outDir, "chapters"), { recursive: true, force: true });
}
