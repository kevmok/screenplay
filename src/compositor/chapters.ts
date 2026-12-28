/**
 * Rendering a take recorded in chapters. Each chapter is planned on its own clock with the take's
 * look, so idle trim, lapses, captions, spotlights and sounds stay inside it; the plans are joined
 * into one, with a cut, a title card or a crossfade between chapters, and the chapters' start
 * times in the finished video become a YouTube chapter list. See docs/plans/chapters.md.
 */
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { Effect } from "effect";
import type { Edit, RecordingManifest, ScenarioConfig, UserScenarioConfig } from "../types.js";
import { resolveConfig, resolveProgressBar } from "../config.js";
import { RenderError, messageOf } from "../errors.js";
import { clamp, lerp, resolveEasing } from "../motion.js";
import { decodeManifest } from "../schema/manifest.js";
import {
  chapterList,
  decodeTake,
  findChapter,
  readTake,
  TAKE_FILE,
  type TakeManifest,
} from "../schema/take.js";
import {
  applyEdits,
  type CalloutInfo,
  type CaptionInfo,
  type Edited,
  type SpotlightInfo,
  type StepInfo,
  type Unedited,
  type ZoomInfo,
} from "./edits.js";
import { readLayoutLog, type LayoutLog } from "../layout-log.js";
import type { FrameInstruction } from "./draw.js";
import type { RenderPlan } from "./render.js";

/** A recorded chapter, read for rendering. */
export interface TakeChapterFootage {
  /** Its number in the take, from 1. */
  index: number;
  name: string;
  /** Its folder, from the take's: where its frames are found. */
  rel: string;
  manifest: RecordingManifest;
  /** Its layout log, which an edit naming an element needs; null for a chapter without one. */
  layout: LayoutLog | null;
}

/** Where a chapter starts in the finished video. */
export interface ChapterStart {
  chapter: number;
  name: string;
  /** Seconds into the video. */
  at: number;
}

/** A zoom, caption, spotlight, callout or step of a chaptered take: numbered, and timed in seconds into its chapter. */
export type ChapterZoom = ZoomInfo & { chapter: number };
export type ChapterCaption = CaptionInfo & { chapter: number };
export type ChapterSpotlight = SpotlightInfo & { chapter: number };
export type ChapterCallout = CalloutInfo & { chapter: number };
export type ChapterStep = StepInfo & { chapter: number };

/** The YouTube chapter list a render wrote, or why it wrote none. */
export type YoutubeChapters = { file: string; list: string } | { skipped: string };

/** Frame range of one chapter in a joined `ChapteredPlan`. */
export interface ChapterFrameRange {
  chapter: number;
  name: string;
  startFrame: number;
  endFrame: number;
}

/** A plan for a whole chaptered take, with where each chapter starts, in output ms. */
export interface ChapteredPlan extends RenderPlan {
  chapterStarts: { chapter: number; name: string; at: number }[];
  chapterRanges: ChapterFrameRange[];
}

/** A take recorded in chapters, as a render reads it. */
export interface ChapteredTake {
  dir: string;
  takePath: string;
  take: TakeManifest;
  /** The recorded chapters, in order. */
  chapters: TakeChapterFootage[];
  /**
   * What the render starts from: the first chapter's manifest with the take's config and saved
   * look, so the render resolves its config as it does a single take's.
   */
  manifest: RecordingManifest;
  /** The saved look was dropped (`--reset-look`), so the take must be written again. */
  dropped: boolean;
  /** Chapters the video leaves out, and why. */
  left: string[];
}

/** A card's fade in over the chapter before it, and its fade out into its own chapter, ms. */
const CARD_FADE = 600;
const smooth = resolveEasing("smooth");

/**
 * The take in `dir` when it was recorded in chapters, or nothing for a single take. A chapter
 * that is not recorded is left out, with why and the command that records it.
 */
export const openChapters = Effect.fnUntraced(function* (
  dir: string,
  withoutLook = false,
): Effect.fn.Return<ChapteredTake | undefined, RenderError> {
  const take = yield* readTake(dir, withoutLook);
  if (!take) return undefined;
  const takePath = join(dir, TAKE_FILE);
  const hadLook =
    withoutLook && JSON.parse(readFileSync(takePath, "utf8")).renderConfig !== undefined;
  const chapters: TakeChapterFootage[] = [];
  const left: string[] = [];
  const redo = (n: number) =>
    `screenplay record ${take.scenario ?? "<scenario>"} --chapter ${n} -o ${relative(process.cwd(), dir) || "."}`;
  for (const [i, c] of take.chapters.entries()) {
    const about = `chapter ${i + 1} ${JSON.stringify(c.name)}`;
    if (c.status !== "recorded" || !c.dir) {
      const why =
        c.status === "failed"
          ? `it failed${c.error ? `: ${c.error.split("\n")[0]}` : ""}`
          : `it is not recorded yet${c.error ? `: ${c.error.split("\n")[0]}` : ""}`;
      left.push(`${about} is left out of the video: ${why}. Record it: ${redo(i + 1)}`);
      continue;
    }
    const file = join(dir, c.dir, "manifest.json");
    if (!existsSync(file)) {
      left.push(`${about} is left out of the video: ${file} is missing. Record it: ${redo(i + 1)}`);
      continue;
    }
    const json = yield* Effect.try({
      try: (): unknown => JSON.parse(readFileSync(file, "utf8")),
      catch: (cause) =>
        new RenderError({
          message: `${file} is not valid JSON: ${messageOf(cause)}`,
          recording: dir,
          cause,
        }),
    });
    const layout = yield* readLayoutLog(join(dir, c.dir));
    chapters.push({
      index: i + 1,
      name: c.name,
      rel: c.dir.split("\\").join("/"),
      manifest: yield* decodeManifest(json, file),
      layout,
    });
  }
  const first = chapters.find((c) => c.manifest.frames.length);
  if (!first) {
    return yield* new RenderError({
      message: `No chapter of ${dir} is recorded yet, so there is nothing to render. Its chapters: ${chapterList(take.chapters)}.`,
      recording: dir,
    });
  }
  return {
    dir,
    takePath,
    take,
    chapters,
    left,
    dropped: hadLook,
    manifest: { ...first.manifest, config: take.config, renderConfig: take.renderConfig },
  };
});

/**
 * Each edit's chapter, from its `chapter` key. An edit without one, or naming a chapter
 * the take does not have or did not record, is the error.
 */
function editsByChapter(
  ct: ChapteredTake,
  cfg: ScenarioConfig,
): Map<number, { edit: Edit; label: number }[]> | { error: string } {
  const by = new Map<number, { edit: Edit; label: number }[]>();
  for (const [i, e] of (cfg.edits ?? []).entries()) {
    if (e.chapter === undefined) {
      return {
        error: `edits[${i}] doesn't say which chapter it changes. In a take recorded in chapters, give it "chapter": the chapter's name or number, as the render's zooms list shows it.`,
      };
    }
    const at = findChapter(ct.take.chapters, e.chapter);
    if (at === undefined)
      return {
        error: `edits[${i}] names chapter ${JSON.stringify(e.chapter)}, but the take's chapters are ${chapterList(ct.take.chapters)}.`,
      };
    if (!ct.chapters.some((c) => c.index === at + 1))
      return {
        error: `edits[${i}] changes chapter ${at + 1} ${JSON.stringify(ct.take.chapters[at].name)}, which is not recorded.`,
      };
    const { chapter: _chapter, ...edit } = e;
    by.set(at + 1, [...(by.get(at + 1) ?? []), { edit, label: i }]);
  }
  return by;
}

/** An edit's message names it by its place in the chapter's list; this names it by its place in the look's. */
const relabel = (text: string, labels: number[]) =>
  text.replace(/edits\[(\d+)\]/g, (_, j: string) => `edits[${labels[Number(j)] ?? j}]`);

/** A chapter's config, as its zooms and times are counted: its own edits, no cards. */
export function chapterConfig(cfg: ScenarioConfig, edits: { edit: Edit }[]): ScenarioConfig {
  return { ...cfg, edits: edits.map((e) => e.edit), cards: { intro: false, outro: false } };
}

/**
 * Each chapter with its edits made, and the clock they were timed on; or why one can't be made,
 * named by its place in the look.
 */
function editEach(
  ct: ChapteredTake,
  cfg: ScenarioConfig,
):
  | { ch: TakeChapterFootage; edited: Edited; unedited: Unedited; labels: number[] }[]
  | { error: string } {
  const by = editsByChapter(ct, cfg);
  if ("error" in by) return by;
  const out: { ch: TakeChapterFootage; edited: Edited; unedited: Unedited; labels: number[] }[] =
    [];
  for (const ch of ct.chapters) {
    const edits = by.get(ch.index) ?? [];
    const labels = edits.map((e) => e.label);
    const unedited = { manifest: ch.manifest, cfg: chapterConfig(cfg, edits) };
    const edited = applyEdits(unedited.manifest, unedited.cfg, ch.layout);
    if ("error" in edited)
      return {
        error: `In chapter ${ch.index} ${JSON.stringify(ch.name)}, ${relabel(edited.error, labels)}`,
      };
    out.push({ ch, edited, unedited, labels });
  }
  return out;
}

/**
 * The look's edits made to every chapter, as a render lists them: each zoom, caption, spotlight,
 * callout and step with its chapter, numbered and timed within it, and each note naming its chapter. Or
 * why an edit can't be made.
 */
export function chapterEdits(ct: ChapteredTake, cfg: ScenarioConfig): Edited | { error: string } {
  const each = editEach(ct, cfg);
  if ("error" in each) return each;
  const tag = <T extends { edit?: string }>(list: T[], chapter: number, labels: number[]) =>
    list.map((x) => ({ chapter, ...x, ...(x.edit ? { edit: relabel(x.edit, labels) } : {}) }));
  return {
    manifest: ct.manifest,
    zooms: each.flatMap(({ ch, edited, labels }) => tag(edited.zooms, ch.index, labels)),
    captions: each.flatMap(({ ch, edited, labels }) => tag(edited.captions, ch.index, labels)),
    spotlights: each.flatMap(({ ch, edited, labels }) => tag(edited.spotlights, ch.index, labels)),
    callouts: each.flatMap(({ ch, edited, labels }) => tag(edited.callouts, ch.index, labels)),
    timeline: each.flatMap(({ ch, edited }) =>
      edited.timeline.map((step) => ({ chapter: ch.index, ...step })),
    ),
    notes: each.flatMap(({ ch, edited, labels }) =>
      edited.notes.map(
        (n) => `chapter ${ch.index} ${JSON.stringify(ch.name)}: ${relabel(n, labels)}`,
      ),
    ),
  };
}

/** Each chapter's manifest with the look's edits made, as `planChapters` plans it: what a voiceover speaks. */
export function editedChapters(ct: ChapteredTake, cfg: ScenarioConfig): RecordingManifest[] {
  const each = editEach(ct, cfg);
  // render checks the edits first, so an edit that can't be made never gets here.
  return "error" in each ? [] : each.map((c) => c.edited.manifest);
}

/** In a single take, an edit that names a chapter can't be made. */
export function singleTakeEditError(cfg: ScenarioConfig): string | undefined {
  const i = (cfg.edits ?? []).findIndex((e) => e.chapter !== undefined);
  return i < 0
    ? undefined
    : `edits[${i}] names chapter ${JSON.stringify(cfg.edits![i].chapter)}, but this take was not recorded in chapters. Leave "chapter" out.`;
}

/**
 * The chapter `screenplay frame --chapter` draws a moment of: its folder, its manifest, and the
 * take's saved look with the chapter's edits, timed in the chapter without cards.
 */
export const chapterSource = Effect.fnUntraced(function* (
  ct: ChapteredTake,
  want: string | number | undefined,
) {
  if (want === undefined) {
    return yield* new RenderError({
      message: `${ct.dir} was recorded in chapters, and --at counts from the start of one: add --chapter <name or number>. Its chapters: ${chapterList(ct.take.chapters)}.`,
      recording: ct.dir,
    });
  }
  const at = findChapter(ct.take.chapters, want);
  const ch = at === undefined ? undefined : ct.chapters.find((c) => c.index === at + 1);
  if (!ch) {
    const why =
      at === undefined
        ? `has no chapter ${JSON.stringify(want)}`
        : `has not recorded chapter ${at + 1} ${JSON.stringify(ct.take.chapters[at].name)}`;
    return yield* new RenderError({
      message: `${ct.dir} ${why}. Its chapters: ${chapterList(ct.take.chapters)}.`,
      recording: ct.dir,
    });
  }
  const cfg = resolveConfig(ct.take.config, ct.take.renderConfig);
  const by = editsByChapter(ct, cfg);
  return {
    dir: join(ct.dir, ch.rel),
    manifest: ch.manifest,
    layout: ch.layout,
    cfg: chapterConfig(cfg, "error" in by ? [] : (by.get(ch.index) ?? [])),
    chapter: ch.index,
  };
});

/** A frame held still through a crossfade: nothing on it moves, so nothing is blurred. */
const still = (f: FrameInstruction): FrameInstruction => ({
  ...f,
  blur: undefined,
  ripples: [],
  cursor: f.cursor ? { ...f.cursor, trail: undefined } : null,
});

/**
 * At a cut, the cursor glides from where the chapter before left it onto the next chapter's
 * path, over that chapter's first 400 ms and before its first click. Recording puts each
 * chapter's cursor where the one before ended, so this only moves a cursor that would jump: a
 * chapter recorded again after the one after it, or a camera that changes at the cut.
 */
function glideCursor(from: FrameInstruction | undefined, frames: FrameInstruction[], fps: number) {
  const a = from?.cursor,
    b = frames[0]?.cursor;
  if (!a || !b || !a.visible || !b.visible || Math.hypot(a.x - b.x, a.y - b.y) <= 2) return;
  const press = frames.findIndex((f) => f.cursor?.pressed);
  const n = Math.min(Math.round(0.4 * fps), press < 0 ? frames.length : press, frames.length);
  for (let j = 0; j < n; j++) {
    const e = smooth(j / n);
    const toward = <P extends { x: number; y: number }>(p: P): P => ({
      ...p,
      x: lerp(a.x, p.x, e),
      y: lerp(a.y, p.y, e),
    });
    const f = frames[j];
    frames[j] = {
      ...f,
      cursor: f.cursor ? { ...toward(f.cursor), trail: undefined } : null,
      blur: f.blur?.map((s) => ({ ...s, cursor: s.cursor ? toward(s.cursor) : null })),
    };
  }
}

/**
 * The whole take's plan: each chapter's own, from `planOne`, joined in order. The intro card opens
 * the first chapter and the outro closes the last. A `card` transition is an outro on one
 * chapter's plan, fading in over its last frame, and an intro on the next, fading out into its
 * first, so it is the title card a single take has. A `fade` holds both frames and dissolves one
 * into the other, so neither chapter loses time.
 */
export function planChapters(
  ct: ChapteredTake,
  cfg: ScenarioConfig,
  planOne: (
    m: RecordingManifest,
    cfg: ScenarioConfig,
    unedited: Unedited,
    ch: TakeChapterFootage,
  ) => RenderPlan,
): ChapteredPlan {
  const { fps } = cfg.output;
  const each = editEach(ct, cfg);
  // render checks the edits before it plans, so this is for callers that don't.
  if ("error" in each) throw new Error(each.error);
  const transition = cfg.chapters.transition;
  const cardMs = Math.max(2 * CARD_FADE, cfg.chapters.duration ?? 2400);
  const fadeFrames = Math.max(1, Math.round(((cfg.chapters.duration ?? 500) / 1000) * fps));
  const card = (ch: TakeChapterFootage, duration: number) => ({
    title: ch.name,
    subtitle: `Chapter ${ch.index}`,
    duration,
  });

  const instructions: FrameInstruction[] = [];
  const sounds: RenderPlan["sounds"] = [];
  const sfx: NonNullable<RenderPlan["sfx"]> = [];
  // Each on its own chapter's clock: the render only counts them, for its log.
  const loading: RenderPlan["loading"] = [];
  const chapterStarts: ChapteredPlan["chapterStarts"] = [];
  const chapterStartFrames: number[] = [];
  const chapterRanges: ChapterFrameRange[] = [];
  let setup: RenderPlan["setup"] | undefined;
  let cleanStart = 0;
  for (const [i, { ch, edited, unedited }] of each.entries()) {
    const next = ct.chapters[i + 1];
    const cards = {
      ...(cfg.cards.entrance && { entrance: cfg.cards.entrance }),
      intro:
        i === 0 ? cfg.cards.intro : transition === "card" ? card(ch, cardMs - CARD_FADE) : false,
      outro: !next ? cfg.cards.outro : transition === "card" ? card(next, CARD_FADE) : false,
    } satisfies ScenarioConfig["cards"];
    // Edits are timed in the chapter without cards, so they were made before the cards are added.
    // The look's redaction boxes are timed the same way, so the plan gets that clock too.
    const plan = planOne(edited.manifest, { ...cfg, edits: [], cards }, unedited, ch);
    setup ??= plan.setup;
    const frames = plan.instructions.map((f) => ({ ...f, file: `${ch.rel}/frames/${f.file}` }));
    // A chapter card is split across two plans. Its reveal already played
    // over the previous chapter, so the second half starts fully revealed.
    if (i > 0 && transition === "card" && cfg.cards.entrance) {
      for (const frame of frames) {
        if (!frame.card) break;
        delete frame.card.entrance;
      }
    }
    const before = instructions.at(-1);
    let overlap = 0;
    if (
      before &&
      (transition === "whip-pan" || transition === "slide" || transition === "zoom-through")
    ) {
      // Use the tail and head once. Leave a clean frame on each side and
      // never overlap a previous join, even for very short chapters.
      const previous = chapterRanges.at(-1)!;

      const n = Math.min(fadeFrames, instructions.length - cleanStart - 1, frames.length - 1);
      if (n > 0) {
        overlap = n;
        const outgoing = instructions.splice(instructions.length - n);
        previous.endFrame = instructions.length;
        for (let k = 0; k < n; k++) {
          const t = (k + 1) / (n + 1);
          const u = t * t * (3 - 2 * t);
          const whip = transition === "whip-pan";
          const alpha = whip ? u * u * (3 - 2 * u) : u;
          // Travel during a shutter interval, in fractions of screen width.
          const speed = 6 * t * (1 - t) * (whip ? 6 * u * (1 - u) : 1);
          const blur = clamp((speed * (whip ? 0.95 : 0.35)) / (n + 1), 0, 0.24);
          frames[k].fade = { from: outgoing[k], alpha, motion: { kind: transition, blur } };
        }
      }
    }
    cleanStart = instructions.length + overlap;
    chapterStartFrames.push(instructions.length);
    chapterStarts.push({
      chapter: ch.index,
      name: ch.name,
      at: (instructions.length * 1000) / fps,
    });
    if (before && transition === "fade") {
      for (let k = 1; k <= fadeFrames; k++)
        instructions.push({
          ...still(frames[0]),
          fade: { from: still(before), alpha: smooth(k / (fadeFrames + 1)) },
        });
    }
    if (transition === "cut") glideCursor(before, frames, fps);
    const offset = (instructions.length * 1000) / fps;
    const rangeStart = instructions.length;
    if (plan.setup.backdropMotion?.animatedMesh) {
      for (const [index, frame] of frames.entries())
        frame.backdropTime = (rangeStart + index) / fps;
    }
    for (const s of plan.sounds) sounds.push({ ...s, at: s.at + offset });
    for (const s of plan.sfx ?? []) sfx.push({ ...s, at: s.at + offset });
    loading.push(...plan.loading);
    instructions.push(...frames);
    chapterRanges.push({
      chapter: ch.index,
      name: ch.name,
      startFrame: rangeStart,
      endFrame: instructions.length,
    });
  }
  const pb = resolveProgressBar(cfg.chapters.progressBar, cfg.theme);
  let finalSetup = setup!;
  if (pb && instructions.length) {
    const total = instructions.length;
    const segments = chapterStarts.map((c, i) => ({
      label: c.name,
      start: chapterStartFrames[i] / total,
      end: (chapterStartFrames[i + 1] ?? total) / total,
    }));
    finalSetup = {
      ...finalSetup,
      progressBar: { ...pb, height: pb.height * finalSetup.uiBase, segments },
    };
    for (let idx = 0; idx < total; idx++) {
      instructions[idx] = { ...instructions[idx], progress: total > 1 ? idx / (total - 1) : 1 };
    }
  }
  return {
    setup: finalSetup,
    instructions,
    outDuration: (instructions.length * 1000) / fps,
    sounds,
    ...(sfx.length ? { sfx } : {}),
    loading,
    chapterStarts,
    chapterRanges,
  };
}

/** `75` -> `1:15`, `3725` -> `1:02:05`: a timestamp as YouTube reads it. */
export function youtubeStamp(seconds: number): string {
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600),
    m = Math.floor((s % 3600) / 60),
    ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/**
 * A YouTube description's chapter list, or why YouTube would not show one: it needs the first at
 * 0:00, at least 3 chapters in ascending order, and each 10 s or longer.
 */
export function youtubeChapters(
  starts: ChapterStart[],
  videoSeconds: number,
): { list: string } | { skipped: string } {
  if (starts.length < 3)
    return {
      skipped: `YouTube shows chapters only when there are 3 or more, and this video has ${starts.length}`,
    };
  const stamps = starts.map((s) => Math.floor(s.at));
  if (stamps[0] !== 0)
    return {
      skipped: `the first chapter starts at ${youtubeStamp(stamps[0])}, and YouTube needs it at 0:00`,
    };
  for (const [i, s] of starts.entries()) {
    const length = (stamps[i + 1] ?? Math.floor(videoSeconds)) - stamps[i];
    if (length < 10)
      return {
        skipped: `chapter ${s.chapter} ${JSON.stringify(s.name)} lasts ${length} s in the video, and YouTube needs every chapter to last 10 s or more`,
      };
  }
  return { list: starts.map((s, i) => `${youtubeStamp(stamps[i])} ${s.name}`).join("\n") };
}

/**
 * Write the chapter list next to the video: `chapters.txt` in the take for its own
 * `output.<format>`, `<name>-chapters.txt` for a file of another name, as keyframe sheets are
 * named. One that would break YouTube's rules is not written, and a stale one is removed.
 */
export function writeYoutubeChapters(
  video: string,
  takeDir: string,
  starts: ChapterStart[],
  videoSeconds: number,
  log: (m: string) => void,
): YoutubeChapters {
  const own =
    resolve(dirname(video)) === resolve(takeDir) && /^output\.[^.]+$/.test(basename(video));
  const file = own
    ? join(takeDir, "chapters.txt")
    : video.replace(/\.[^./\\]+$/, "") + "-chapters.txt";
  const made = youtubeChapters(starts, videoSeconds);
  if ("skipped" in made) {
    rmSync(file, { force: true });
    log(`No chapters.txt: ${made.skipped}.`);
    return made;
  }
  writeFileSync(file, `${made.list}\n`);
  log(`YouTube chapters -> ${file}\n${made.list}`);
  return { file, list: made.list };
}

/** Save the look in take.json, as a single take saves it in its manifest. Re-read first, so edits made meanwhile survive. */
export const saveTakeLook = (takePath: string, look: UserScenarioConfig) =>
  Effect.gen(function* () {
    const json = yield* Effect.try({
      try: () => JSON.parse(readFileSync(takePath, "utf8")) as Record<string, unknown>,
      catch: (cause) =>
        new RenderError({
          message: `${takePath} is not valid JSON: ${messageOf(cause)}`,
          recording: dirname(takePath),
          cause,
        }),
    });
    delete json.renderConfig;
    yield* decodeTake(json, takePath);
    const { version, name, scenario, createdAt, updatedAt, config, ...rest } = json;
    const next = Object.keys(look).length
      ? { version, name, scenario, createdAt, updatedAt, config, renderConfig: look, ...rest }
      : json;
    writeFileSync(`${takePath}.tmp`, JSON.stringify(next, null, 2));
    renameSync(`${takePath}.tmp`, takePath);
  });

/** Seconds, as the render's lists give them. */
export const seconds = (ms: number) => Math.round(ms / 10) / 100;
