import { Effect, ManagedRuntime, Option, Schema, type Layer } from "effect";
import {
  render,
  renderRecording as renderDefault,
  RenderLayer,
  type RenderOptions as Options,
  type RenderResult,
} from "../compositor/render.js";
import { RenderError } from "../errors.js";
import { DirectorConfig, RenderDirector } from "./signals.js";

export interface RenderOptions extends Options {
  /** Replan this render only, or use false to preview the original manual stage. */
  director?: boolean | DirectorConfig;
}

let runtime: ManagedRuntime.ManagedRuntime<Layer.Success<typeof RenderLayer>, never> | undefined;
export async function renderRecording(opts: RenderOptions): Promise<RenderResult> {
  if (opts.director === undefined) return renderDefault(opts);
  const rules = Schema.decodeOption(Schema.Union([Schema.Boolean, DirectorConfig]), {
    onExcessProperty: "error",
  })(opts.director);
  if (Option.isNone(rules))
    throw new RenderError({ message: "Check the director timing, speed and badge options." });
  // The override belongs to this fiber, including concurrent renders of the same source take.
  runtime ??= ManagedRuntime.make(RenderLayer);
  return runtime.runPromise(render(opts).pipe(Effect.provideService(RenderDirector, rules.value)));
}
