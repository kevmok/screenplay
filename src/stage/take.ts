import { existsSync, realpathSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { Effect } from "effect";
import { frameIndexAt } from "../compositor/plan.js";
import { planDirectedStage } from "../director/reactive.js";
import { RenderDirector } from "../director/signals.js";
import { resolveConfig } from "../config.js";
import { RenderError, messageOf } from "../errors.js";
import { readLayoutLog, type LayoutLog } from "../layout-log.js";
import { auditTake } from "../privacy/audit.js";
import { readTake, TAKE_FILE, type StageTake } from "../schema/take.js";
import type { RecordingManifest, ScenarioConfig } from "../types.js";
import type { readManifest } from "../compositor/render.js";
import { stageEdits, stageEvaluator } from "./layouts.js";

export const stageIO = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) =>
      cause instanceof RenderError ? cause : new RenderError({ message: messageOf(cause), cause }),
  });

export interface OpenStage {
  takePath: string;
  take: StageTake;
  manifest: RecordingManifest;
  surfaces: {
    track: StageTake["surfaces"][number];
    dir: string;
    manifest: RecordingManifest;
    layout: LayoutLog | null;
  }[];
  dropped: boolean;
  direction?: ReturnType<typeof planDirectedStage>;
}

export const openStage = Effect.fn("Stage.open")(function* (
  dir: string,
  reset: boolean,
  read: typeof readManifest,
): Effect.fn.Return<OpenStage | undefined, RenderError> {
  const take = yield* readTake(dir, reset);
  if (take?.version !== 2) return;
  const root = yield* stageIO(() => realpathSync(dir));
  const surfaces = yield* Effect.forEach(take.surfaces, (track) =>
    Effect.gen(function* () {
      const path = join(dir, track.dir);
      const physical = yield* stageIO(() => realpathSync(path));
      if (physical !== root && !physical.startsWith(root + sep))
        return yield* new RenderError({ message: `Surface "${track.id}" is outside its take.` });
      const { manifest } = yield* read(join(path, "manifest.json"));
      if (
        !manifest.frames.length ||
        manifest.frames.some(
          (f, i) =>
            !f.file || basename(f.file) !== f.file || (i > 0 && f.t < manifest.frames[i - 1].t),
        )
      )
        return yield* new RenderError({
          message: `Surface "${track.id}" needs an ordered index of frames inside its frames folder.`,
        });
      if (
        manifest.viewport.width !== track.viewport.width ||
        manifest.viewport.height !== track.viewport.height
      )
        return yield* new RenderError({
          message: `Surface "${track.id}" has a different viewport from its manifest.`,
        });
      return { track, dir: path, manifest, layout: yield* readLayoutLog(path) };
    }),
  );
  const masterFile = join(dir, "manifest.json");
  // An externally assembled stage can use the first surface as the master without copying its frames.
  const master =
    surfaces.find((s) => s.track.dir === ".")?.manifest ??
    (existsSync(masterFile) ? (yield* read(masterFile, reset)).manifest : surfaces[0].manifest);
  const manifest = {
    ...master,
    config: take.config,
    renderConfig: take.renderConfig,
    frames: master.frames.length ? master.frames : surfaces[0].manifest.frames,
  };
  const director = (yield* RenderDirector) ?? take.director;
  const direction =
    director &&
    planDirectedStage({
      take,
      rules: director === true ? {} : director,
      durationMs: manifest.duration,
      activity: surfaces.map((s) => s.manifest),
      masterEvents: master.events,
    });
  // A spinner on the master alone must never speed up a busy neighbor. Retain
  // authored trims and lapses, replacing single-page automatic pacing only.
  if (direction)
    manifest.events = [
      ...manifest.events.filter((e) => e.type !== "loading"),
      ...direction.idle,
    ].sort((a, b) => a.t - b.t);
  return {
    takePath: join(dir, TAKE_FILE),
    take,
    manifest,
    surfaces,
    dropped: reset,
    direction: direction || undefined,
  };
});

export const surfaceConfig = (manifest: RecordingManifest, cfg: ScenarioConfig) =>
  resolveConfig(manifest.config, manifest.renderConfig, cfg);

export const auditStage = Effect.fnUntraced(function* (
  stage: OpenStage,
  cfg: ScenarioConfig,
  log: (message: string) => void,
): Effect.fn.Return<void, RenderError> {
  for (const s of stage.surfaces)
    if (s.track.dir !== ".")
      yield* auditTake(s.dir, s.manifest, surfaceConfig(s.manifest, cfg), s.layout, log);
});

/** Consume only the layout edits before the single-window edit planner validates the remaining ones. */
export function prepareStage(
  stage: OpenStage,
  manifest: RecordingManifest,
  cfg: ScenarioConfig,
  layout: LayoutLog | null,
) {
  const manual = stageEdits(stage.take.stageEvents, manifest, cfg, layout);
  const override = manual[0]?.t ?? Infinity;
  const events = [...(stage.direction?.stageEvents.filter((e) => e.t < override) ?? []), ...manual];
  const start = manifest.events.find((e) => e.type === "recording" && e.state === "start")?.t ?? 0;
  const layers = stageEvaluator(
    { ...cfg.output, padding: cfg.frame.padding, radius: cfg.frame.borderRadius },
    stage.take.surfaces,
    events,
    start,
  );
  cfg.edits = cfg.edits?.filter((e) => e.layout === undefined);
  const links = stage.direction?.links.map((link) => ({ t: link.start, link })) ?? [];
  return {
    layers,
    linkAt(t: number) {
      if (!links.length || t >= override) return;
      const { link } = links[frameIndexAt(links, t)];
      if (t >= link.start && t < link.end) return link;
    },
  };
}
