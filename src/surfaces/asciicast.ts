import { Schema } from "effect";
import { StepError } from "../errors.js";
import { columns, rows } from "./config.js";

const size = Schema.Struct({ cols: columns, rows });
const header = Schema.Union([
  Schema.Struct({ version: Schema.Literal(2), width: columns, height: rows }),
  Schema.Struct({ version: Schema.Literal(3), term: size }),
]);
const time = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const entry = Schema.Union([
  Schema.Tuple([time, Schema.Literals(["o", "i", "m"]), Schema.String]),
  Schema.Tuple([time, Schema.Literal("r"), Schema.String.check(Schema.isPattern(/^\d+x\d+$/))]),
  Schema.Tuple([
    time,
    Schema.Literal("x"),
    Schema.Union([Schema.Int, Schema.String.check(Schema.isPattern(/^-?\d+$/))]),
  ]),
]);
const readHeader = Schema.decodeSync(Schema.fromJsonString(header));
const readEntry = Schema.decodeSync(Schema.fromJsonString(entry));
const checkSize = Schema.decodeSync(size);

export type CastEvent = { at: number } & (
  | { type: "o" | "i" | "m"; data: string }
  | { type: "r"; cols: number; rows: number }
  | { type: "x"; code: number }
);
export function parseAsciicast(source: string) {
  const lines = source.trim().split(/\r?\n/);
  let line = 0;
  try {
    const head = readHeader(lines[line]);
    const initial = head.version === 2 ? { cols: head.width, rows: head.height } : head.term;
    const events: CastEvent[] = [];
    let at = 0;
    for (line = 1; line < lines.length; line++) {
      if (!lines[line].trim()) continue;
      const [seconds, type, data] = readEntry(lines[line]);
      const next = (head.version === 3 ? at : 0) + seconds * 1000;
      if (next < at || !Number.isFinite(next)) throw new RangeError();
      at = next;
      if (type === "r") {
        const [cols, rows] = data.split("x").map(Number);
        events.push({ at, type, ...checkSize({ cols, rows }) });
      } else if (type === "x")
        events.push({ at, type, code: Schema.decodeSync(Schema.Int)(Number(data)) });
      else events.push({ at, type, data });
    }
    return { ...initial, version: head.version, events };
  } catch {
    // A decoder's issue can include a whole unmasked output event.
    throw new StepError({
      step: "terminal.playCast",
      message: `Invalid asciicast at line ${line + 1}. Check the header, timing and event data.`,
    });
  }
}
