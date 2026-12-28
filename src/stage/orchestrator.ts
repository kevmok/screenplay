import { Schema } from "effect";
import { signalBus } from "../director/signals.js";
import { StepError } from "../errors.js";
import {
  SurfaceTrack,
  StageLayoutEvent,
  type StageClock,
  type StageOrchestrator,
} from "./types.js";
import { selectSurfaces } from "./layouts.js";

export function createStageOrchestrator(
  clock: StageClock,
  root?: SurfaceTrack,
  mask?: (s: string) => string,
): StageOrchestrator {
  const tracks: SurfaceTrack[] = [];
  const stageEvents: StageLayoutEvent[] = [];
  const bus = signalBus(clock, mask);
  const stage: StageOrchestrator = {
    ...bus,
    origin: clock.origin,
    now: () => clock.now(),
    toTake: (wall) => clock.toTake(wall),
    // With two or more actors the root is normally only the director. Keep it addressable by ID.
    get surfaces() {
      return root &&
        (tracks.length < 2 ||
          stageEvents.some((e) => e.surfaces?.includes(root.id)) ||
          bus.signals.some((e) => e.from === root.id || e.to === root.id))
        ? [root, ...tracks]
        : tracks;
    },
    stageEvents,
    register(track) {
      if (!Schema.is(SurfaceTrack)(track))
        throw new StepError({
          step: "register",
          message: "Use a valid surface ID, relative directory and positive viewport.",
        });
      if (
        [...tracks, ...(root ? [root] : [])].some(
          (t) =>
            t.id.toLowerCase() === track.id.toLowerCase() ||
            t.dir.toLowerCase() === track.dir.toLowerCase(),
        )
      )
        throw new StepError({
          step: "register",
          message: `Surface "${track.id}" needs a unique ID and directory.`,
        });
      const reserved = { ...track, viewport: { ...track.viewport } };
      tracks.push(reserved);
      return () => {
        const index = tracks.indexOf(reserved);
        if (index >= 0) {
          tracks.splice(index, 1);
          for (let i = bus.signals.length - 1; i >= 0; i--)
            if (bus.signals[i].from === reserved.id) bus.signals.splice(i, 1);
        }
      };
    },
    layout(layout, ids, opts = {}) {
      const all = root ? [root, ...tracks] : tracks;
      const available = root && tracks.length < 2 ? all : tracks;
      const event = { ...opts, t: clock.now(), layout, surfaces: ids ? [...ids] : undefined };
      if (!Schema.is(StageLayoutEvent)(event))
        throw new StepError({
          step: "layout",
          message:
            "Use a stage preset, one to four surface IDs and a non-negative transition duration.",
        });
      const selected = selectSurfaces(
        ids || (root && opts.focus === root.id) ? all : available,
        event,
      );
      if ("error" in selected) throw new StepError({ step: "layout", message: selected.error });
      stageEvents.push({ ...event, surfaces: selected });
    },
    focus(focus, opts) {
      const current = stageEvents.at(-1);
      const layout = current?.layout ?? "single";
      const ids = layout === "single" ? [focus] : current?.surfaces;
      stage.layout(layout, ids, { ...opts, focus });
    },
  };
  return stage;
}
