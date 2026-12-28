/**
 * A take.json indexes sequential chapters (v1) or synchronized surfaces (v2).
 * Each folder holds an ordinary recording manifest. Chapters have individual
 * clocks and parallel surfaces share a single origin.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Effect, Predicate, Schema } from "effect";
import type { Types } from "effect";
import { RenderError, messageOf } from "../errors.js";
import { CausalSignal, DirectorConfig } from "../director/signals.js";
import { StageLayoutEvent, SurfaceTrack } from "../stage/types.js";
import { UserScenarioConfig } from "./config.js";
import { describeIssue } from "./issue.js";
import { ManifestConfig } from "./manifest.js";

export const TAKE_FILE = "take.json";

export const ChapterStatus = Schema.Literals(["recorded", "failed", "pending"]);
export type ChapterStatus = typeof ChapterStatus.Type;

export const TakeChapter = Schema.Struct({
  name: Schema.String,
  /** The chapter's folder, from the take's. Absent until it is first recorded. */
  dir: Schema.optional(Schema.String),
  /** Whether it has a setup of its own. One without starts where the chapter before it ends. */
  setup: Schema.Boolean,
  /**
   * `recorded` renders. `failed` kept the frames up to the failure, which render only from the
   * chapter's own folder. `pending` was never reached, or was skipped.
   */
  status: ChapterStatus,
  /** Why it failed, or why it was not recorded. */
  error: Schema.optional(Schema.String),
  recordedAt: Schema.optional(Schema.String),
});
export interface TakeChapter extends Types.DeepMutable<typeof TakeChapter.Type> {}

const common = {
  /** The scenario's `name`, so a chapter is never re-recorded into another scenario's take. */
  name: Schema.optional(Schema.String),
  /** The scenario file as `record` was given it, for the command that re-records a chapter. */
  scenario: Schema.optional(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  /** The config of the latest recording. Its look applies to every chapter. */
  config: ManifestConfig,
  /** Look overrides saved by earlier renders, as a single take keeps them in its manifest. */
  renderConfig: Schema.optional(UserScenarioConfig),
};
const chapters = Schema.mutable(Schema.Array(TakeChapter));
const ChapterTake = Schema.Struct({ version: Schema.Literal(1), ...common, chapters });
export const StageTake = Schema.Struct({
  version: Schema.Literal(2),
  ...common,
  /** Epoch ms corresponding to capture time zero on every track. */
  origin: Schema.Finite,
  surfaces: Schema.mutable(Schema.Array(SurfaceTrack)).check(
    Schema.isMinLength(1),
    Schema.makeFilter(
      (tracks) =>
        new Set(tracks.map((t) => t.id.toLowerCase())).size === tracks.length ||
        "Surface IDs must be unique",
    ),
    Schema.makeFilter(
      (tracks) =>
        new Set(tracks.map((t) => t.dir.toLowerCase())).size === tracks.length ||
        "Surface folders must be unique",
    ),
  ),
  stageEvents: Schema.mutable(Schema.Array(StageLayoutEvent)),
  signals: Schema.mutable(Schema.Array(CausalSignal)).pipe(
    Schema.withDecodingDefaultKey(Effect.sync(() => [])),
  ),
  director: Schema.optional(DirectorConfig),
  // Existing chapter consumers can enumerate either version.
  chapters: chapters
    .check(Schema.isMaxLength(0))
    .pipe(Schema.withDecodingDefaultKey(Effect.sync(() => []))),
});
export type StageTake = Types.DeepMutable<typeof StageTake.Type>;
export const TakeManifest = Schema.Union([ChapterTake, StageTake]);
export type TakeManifest = Types.DeepMutable<typeof TakeManifest.Type>;

const decode = Schema.decodeUnknownEffect(TakeManifest);

/** Check a parsed take.json. `file` names it in the message, which names the key that is wrong. */
export const decodeTake = Effect.fnUntraced(function* (
  input: unknown,
  file: string,
): Effect.fn.Return<TakeManifest, RenderError> {
  return yield* decode(input, { errors: "all", reportInput: true }).pipe(
    Effect.mapError(
      (e) => new RenderError({ message: `${file} is not valid: ${describeIssue(e.issue).text}.` }),
    ),
  );
});

/**
 * A take folder's take.json, or nothing when it has none, as a single take doesn't.
 * `withoutLook` drops the saved look first, so `--reset-look` gets past one that no longer decodes.
 */
export const readTake = Effect.fnUntraced(function* (
  dir: string,
  withoutLook = false,
): Effect.fn.Return<TakeManifest | undefined, RenderError> {
  const file = join(resolve(dir), TAKE_FILE);
  if (!existsSync(file)) return undefined;
  const json = yield* Effect.try({
    try: (): unknown => JSON.parse(readFileSync(file, "utf8")),
    catch: (cause) =>
      new RenderError({
        message: `${file} is not valid JSON: ${messageOf(cause)}`,
        recording: dir,
        cause,
      }),
  });
  if (withoutLook && Predicate.isObject(json))
    delete (json as { renderConfig?: unknown }).renderConfig;
  return yield* decodeTake(json, file);
});

/** A take's chapters as a message lists them: `1 "Intro", 2 "Promote"`. */
export const chapterList = (chapters: ReadonlyArray<{ name: string }>) =>
  chapters.map((c, i) => `${i + 1} ${JSON.stringify(c.name)}`).join(", ");

/**
 * The place, from 0, of the chapter a `--chapter`, `--from` or an edit names: its exact name,
 * its number from 1, or its name in any case.
 */
export function findChapter(
  chapters: ReadonlyArray<{ name: string }>,
  want: string | number,
): number | undefined {
  if (typeof want === "string") {
    const exact = chapters.findIndex((c) => c.name === want.trim());
    if (exact >= 0) return exact;
  }
  const n =
    typeof want === "number" ? want : /^\d+$/.test(want.trim()) ? Number(want.trim()) : undefined;
  if (n !== undefined) return n >= 1 && n <= chapters.length ? n - 1 : undefined;
  const loose = chapters.findIndex(
    (c) => c.name.toLowerCase() === String(want).trim().toLowerCase(),
  );
  return loose >= 0 ? loose : undefined;
}
