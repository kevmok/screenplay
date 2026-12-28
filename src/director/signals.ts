import { Context, Option, Schema, type Types } from "effect";
import { StepError } from "../errors.js";
import { Rect } from "../schema/manifest.js";
import { SurfaceId, type StageClock } from "../stage/types.js";

const ms = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
export const DirectorConfig = Schema.Struct({
  /** Matching IDs can bridge longer gaps than this limit. */
  causalWindowMs: Schema.optional(ms),
  transitionMs: Schema.optional(ms),
  pulseMs: Schema.optional(ms.check(Schema.isGreaterThan(0))),
  badges: Schema.optional(Schema.Boolean),
  compressIdle: Schema.optional(Schema.Boolean),
  idleThresholdMs: Schema.optional(ms),
  idleSpeed: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(1))),
});
export type DirectorConfig = Types.DeepMutable<typeof DirectorConfig.Type>;

export const RenderDirector = Context.Reference<boolean | DirectorConfig | undefined>(
  "screenplay/director/RenderDirector",
  { defaultValue: () => undefined },
);

/** Times are on the take clock. Rectangles are viewport CSS pixels on the emitting surface. */
export const CausalSignal = Schema.Struct({
  t: ms,
  name: Schema.NonEmptyString,
  from: Schema.optional(SurfaceId),
  to: Schema.optional(SurfaceId),
  correlationId: Schema.optional(Schema.NonEmptyString),
  detail: Schema.optional(Schema.MutableJson),
  rect: Schema.optional(Rect.check(Schema.makeFilter((r) => r.width >= 0 && r.height >= 0))),
});
export type CausalSignal = Types.DeepMutable<typeof CausalSignal.Type>;
export type SignalOptions = Omit<CausalSignal, "t" | "name">;
export type Emit = (name: string, options?: SignalOptions) => void;

const decodeRules = Schema.decodeUnknownOption(DirectorConfig, { onExcessProperty: "error" });
const decodeSignal = Schema.decodeUnknownOption(CausalSignal, { onExcessProperty: "error" });

export interface Director {
  readonly rules?: DirectorConfig;
  enable(rules?: DirectorConfig): void;
}

function masked(value: Schema.MutableJson, mask: (s: string) => string): Schema.MutableJson {
  if (typeof value === "string") return mask(value);
  if (Array.isArray(value)) return value.map((v) => masked(v, mask));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [mask(k), masked(v, mask)]));
  return value;
}

export function signalBus(
  clock: StageClock,
  mask?: (s: string) => string,
): {
  signals: CausalSignal[];
  emit: Emit;
  director: Director;
} {
  let rules: DirectorConfig | undefined;
  const signals: CausalSignal[] = [];
  const emit: Emit = (name, options) => {
    const event = decodeSignal({ ...options, name, t: clock.now() });
    if (Option.isNone(event))
      throw new StepError({
        step: "emit",
        message: "Use a named signal, valid surface IDs, a viewport rectangle and JSON detail.",
      });
    // The caller may reuse the same detail object for the next message.
    const signal: CausalSignal = structuredClone(event.value);
    if (mask) {
      signal.name = mask(signal.name);
      if (signal.detail !== undefined) signal.detail = masked(signal.detail, mask);
      if (signal.correlationId && mask(signal.correlationId) !== signal.correlationId)
        delete signal.correlationId;
    }
    signals.push(signal);
  };
  const director = {
    get rules() {
      return rules;
    },
    enable(config: DirectorConfig = {}) {
      const decoded = decodeRules(config);
      if (Option.isNone(decoded))
        throw new StepError({
          step: "director",
          message: "Check the director timing, speed and badge options.",
        });
      rules = decoded.value;
    },
  };
  return { signals, emit, director };
}
