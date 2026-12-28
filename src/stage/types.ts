import { Schema, type Types } from "effect";
import type { CausalSignal, Director, Emit } from "../director/signals.js";
import type { TerminalConfig } from "../surfaces/config.js";
import type { PlaywrightStorageState } from "../browser.js";
import { Easing, StagePreset, ViewportConfig } from "../schema/config.js";
import type { Rect, ScenarioConfig } from "../types.js";

export { StagePreset };

// IDs also become directory names. A track may refer to the master at ".".
const component = "[a-zA-Z0-9][a-zA-Z0-9._-]*";
export const SurfaceId = Schema.String.check(Schema.isPattern(new RegExp(`^${component}$`)));
export const SurfaceTrack = Schema.Struct({
  id: SurfaceId,
  kind: Schema.Literals(["browser", "terminal", "code", "native"]),
  label: Schema.optional(Schema.String),
  color: Schema.optional(Schema.String),
  dir: Schema.String.check(
    Schema.isPattern(new RegExp(`^(?:[.]|${component}(?:/${component})*)$`)),
  ),
  viewport: ViewportConfig.check(
    Schema.makeFilter((v) => v.width > 0 && v.height > 0 && v.deviceScaleFactor > 0),
  ),
  role: Schema.optional(Schema.String),
});
export type SurfaceTrack = Types.DeepMutable<typeof SurfaceTrack.Type>;

/** An explicit snapshot, so a seek or an edit never depends on replaying earlier focus commands. */
export const StageLayoutEvent = Schema.Struct({
  t: Schema.Finite,
  layout: StagePreset,
  surfaces: Schema.optional(
    Schema.mutable(Schema.Array(SurfaceId)).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  ),
  focus: Schema.optional(SurfaceId),
  duration: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  easing: Schema.optional(Easing),
});
export type StageLayoutEvent = Types.DeepMutable<typeof StageLayoutEvent.Type>;

export interface ActorOptions {
  label?: string;
  color?: string;
  storageState?: PlaywrightStorageState;
  viewport?: Partial<ScenarioConfig["viewport"]>;
  colorScheme?: ScenarioConfig["browser"]["colorScheme"];
  url?: string;
  /** A request or response header to match across surfaces, e.g. x-request-id. */
  correlationHeader?: string;
  secrets?: TerminalConfig["secrets"];
}
export type FocusOptions = Pick<StageLayoutEvent, "duration" | "easing">;
export type LayoutOptions = FocusOptions & Pick<StageLayoutEvent, "focus">;

export interface StageLayerRect {
  id: string;
  dstRect: Rect;
  opacity: number;
  dim: number;
  z: number;
  radius: number;
  shadow: number;
  label: string;
  accentColor: string;
}

/** All capture times are milliseconds. Map a device's epoch stamps once, before writing its manifest. */
export interface StageClock {
  readonly origin: number;
  now(): number;
  toTake(wallMs: number): number;
}

/** Producers own their frames and ordinary recording manifest, the stage owns their common index. */
export interface StageOrchestrator extends StageClock {
  readonly surfaces: readonly SurfaceTrack[];
  readonly stageEvents: readonly StageLayoutEvent[];
  readonly signals: readonly CausalSignal[];
  readonly emit: Emit;
  readonly director: Director;
  /** Reserve before asynchronous setup, return a rollback for a failed acquisition. */
  register(track: SurfaceTrack): () => void;
  layout(preset: StagePreset, surfaces?: readonly string[], opts?: LayoutOptions): void;
  focus(surfaceId: string, opts?: FocusOptions): void;
}
