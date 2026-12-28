import { Schema, type Types } from "effect";

export const columns = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }));
export const rows = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }));
const name = Schema.String.check(Schema.isPattern(/^[\w.-]+$/));
const rules = Schema.Record(Schema.String, Schema.NonEmptyString).check(
  Schema.makeFilter(
    (record) =>
      Object.keys(record).every(Schema.is(name)) ||
      "Use letters, numbers, dots, hyphens or underscores for secret names.",
  ),
);
const secretFields = Schema.Struct({
  env: Schema.optional(Schema.mutable(Schema.Array(name))),
  literals: Schema.optional(rules),
  regex: Schema.optional(rules),
});
// Unknown config keys normally disappear. A misspelled masking rule must stop capture.
const secrets = Schema.Record(Schema.String, Schema.Unknown)
  .check(
    Schema.makeFilter(
      (record) =>
        Object.keys(record).every((key) => Object.hasOwn(secretFields.fields, key)) ||
        "Use env, literals or regex for terminal secrets.",
    ),
  )
  .pipe(Schema.decodeTo(secretFields));
export const TerminalConfig = Schema.Struct({
  cols: Schema.optional(columns),
  rows: Schema.optional(rows),
  shell: Schema.optional(Schema.NonEmptyString),
  cwd: Schema.optional(Schema.NonEmptyString),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  theme: Schema.optional(Schema.Literals(["light", "dark"])),
  fontSize: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 240 }))),
  secrets: Schema.optional(secrets),
});
export type TerminalConfig = Types.DeepMutable<typeof TerminalConfig.Type>;
