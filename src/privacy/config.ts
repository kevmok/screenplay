import { Schema, type Types } from "effect";

export const detectors = [
  "email",
  "jwt",
  "apiKey",
  "stripe",
  "creditCard",
  "phone",
  "ssn",
  "ip",
  "connectionString",
] as const;
const pattern = Schema.String.check(
  Schema.makeFilter((value) => {
    try {
      return !new RegExp(value, "g").test("") || "must not match the empty string";
    } catch {
      return "must be a valid regular expression";
    }
  }),
);
export const AutoPii = Schema.Union([
  Schema.Boolean,
  Schema.Struct({
    mode: Schema.optional(Schema.Literals(["blur", "fail", "warn"])),
    rules: Schema.optional(Schema.mutable(Schema.Array(Schema.Literals(detectors)))),
    custom: Schema.optional(
      Schema.mutable(
        Schema.Array(
          Schema.Struct({
            id: Schema.String.check(Schema.isPattern(/^[\w.-]+$/)),
            pattern,
          }),
        ),
      ),
    ),
    allowlist: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  }),
]);
export type AutoPii = Types.DeepMutable<typeof AutoPii.Type>;
export const Network = Schema.Struct({
  mode: Schema.Literals(["record", "replay", "passthrough"]),
  har: Schema.NonEmptyString,
  scrubHeaders: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  clampLatencyMs: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type Network = Types.DeepMutable<typeof Network.Type>;
