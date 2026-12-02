/**
 * The layout log: where the named elements on screen were, at each step of a take. A take writes
 * it as `layout.jsonl` while it records, so a render can put a zoom or a spotlight on an element
 * by its role and name long after the page is gone.
 *
 * The first line says what the log is. Each line after it is a snapshot on the take's clock, in
 * ms, holding only what changed since the one before: the elements that are new or moved (`set`)
 * and the ones no longer on screen (`gone`). A snapshot equal to the one before is not written.
 * Boxes are in viewport CSS pixels, as `screenplay frame` draws them.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { RenderError } from "./errors.js";
import { describeIssue } from "./schema/issue.js";
import type { NamedElement, PageBox } from "./types.js";

export type { NamedElement };

export const LAYOUT_FILE = "layout.jsonl";
export const LAYOUT_VERSION = 1;

/** An element of a snapshot: its role and name, which one of that role and name it is, and its box. */
export interface LayoutElement {
  role: string;
  name: string;
  /** 1 for the first element on screen with this role and name, in reading order. */
  nth: number;
  box: PageBox;
  /** What of it is drawn, when that is smaller than its box: what a zoom or a spotlight frames. */
  ink?: PageBox;
}

export interface LayoutSnapshot {
  /** Ms on the take's clock, as its events are timed. */
  t: number;
  /** The step it was read after, or `start` as the recording started. */
  why: string;
  elements: LayoutElement[];
}

export interface LayoutLog {
  viewport: { width: number; height: number };
  snapshots: LayoutSnapshot[];
}

/** `[role, name, nth, x, y, width, height]`, then the drawn box's four numbers when it has one. */
const Entry = Schema.Union([
  Schema.Tuple([
    Schema.String,
    Schema.String,
    Schema.Finite,
    Schema.Finite,
    Schema.Finite,
    Schema.Finite,
    Schema.Finite,
  ]),
  Schema.Tuple([
    Schema.String,
    Schema.String,
    Schema.Finite,
    Schema.Finite,
    Schema.Finite,
    Schema.Finite,
    Schema.Finite,
    Schema.Finite,
    Schema.Finite,
    Schema.Finite,
    Schema.Finite,
  ]),
]);
export type LayoutEntry = typeof Entry.Type;

export const LayoutHeader = Schema.Struct({
  layout: Schema.Literal(LAYOUT_VERSION),
  viewport: Schema.Struct({ width: Schema.Finite, height: Schema.Finite }),
});

export const LayoutLine = Schema.Struct({
  t: Schema.Finite,
  why: Schema.String,
  set: Schema.Array(Entry),
  /** `[role, name, nth]` of each element gone since the snapshot before. */
  gone: Schema.Array(Schema.Tuple([Schema.String, Schema.String, Schema.Finite])),
});
export type LayoutLine = typeof LayoutLine.Type;

/** The key an element is diffed by. */
export const entryKey = (role: string, name: string, nth: number) =>
  `${role}\u0000${name}\u0000${nth}`;

export function toEntry(e: LayoutElement): LayoutEntry {
  const box = [e.box.x, e.box.y, e.box.width, e.box.height] as const;
  return e.ink
    ? [e.role, e.name, e.nth, ...box, e.ink.x, e.ink.y, e.ink.width, e.ink.height]
    : [e.role, e.name, e.nth, ...box];
}

function fromEntry(e: LayoutEntry): LayoutElement {
  const [role, name, nth, x, y, width, height] = e;
  return {
    role,
    name,
    nth,
    box: { x, y, width, height },
    ...(e.length === 11 ? { ink: { x: e[7], y: e[8], width: e[9], height: e[10] } } : {}),
  };
}

const decodeHeader = Schema.decodeUnknownEffect(Schema.fromJsonString(LayoutHeader));
const decodeLine = Schema.decodeUnknownEffect(Schema.fromJsonString(LayoutLine));

/**
 * The take's layout log, or null when the take has none: one recorded before the log existed. A
 * log that does not decode fails with a `RenderError` naming the line.
 */
export const readLayoutLog = Effect.fnUntraced(function* (
  recordingDir: string,
): Effect.fn.Return<LayoutLog | null, RenderError> {
  const file = join(recordingDir, LAYOUT_FILE);
  if (!existsSync(file)) return null;
  const lines = readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim());
  const bad = (n: number) => (e: { issue: Parameters<typeof describeIssue>[0] }) =>
    new RenderError({
      message: `${file} line ${n} is not valid: ${describeIssue(e.issue).text}.`,
      recording: recordingDir,
    });
  if (!lines.length)
    return yield* new RenderError({ message: `${file} is empty.`, recording: recordingDir });
  const header = yield* decodeHeader(lines[0]).pipe(Effect.mapError(bad(1)));
  const decoded: LayoutLine[] = [];
  for (const [i, line] of lines.slice(1).entries())
    decoded.push(yield* decodeLine(line).pipe(Effect.mapError(bad(i + 2))));
  return replay(header.viewport, decoded);
});

/** The snapshots a log's lines describe, each one whole. */
export function replay(viewport: LayoutLog["viewport"], lines: readonly LayoutLine[]): LayoutLog {
  const now = new Map<string, LayoutElement>();
  const snapshots: LayoutSnapshot[] = [];
  for (const line of lines) {
    for (const [role, name, nth] of line.gone) now.delete(entryKey(role, name, nth));
    for (const entry of line.set) {
      const el = fromEntry(entry);
      now.set(entryKey(el.role, el.name, el.nth), el);
    }
    // In reading order, as they were read.
    const elements = [...now.values()].sort((a, b) =>
      Math.abs(a.box.y - b.box.y) > 8 ? a.box.y - b.box.y : a.box.x - b.box.x,
    );
    snapshots.push({ t: line.t, why: line.why, elements });
  }
  return { viewport, snapshots };
}

/**
 * A snapshot is read just after its step is logged, a few ms after the step's own time, or a few
 * tens when reads queue up, so a lookup at the step's time finds the snapshot read after it. A
 * step that changes the page has settled for 150 ms or more by then.
 */
const READ_SLACK = 50;

/** The snapshot in force at `t` ms on the take's clock: the last one read by then, or the first. */
export function snapshotAt(log: LayoutLog, t: number): LayoutSnapshot | null {
  let found: LayoutSnapshot | null = null;
  for (const s of log.snapshots) {
    if (s.t > t + READ_SLACK) break;
    found = s;
  }
  return found ?? log.snapshots[0] ?? null;
}

/** Names compared as Playwright's getByRole compares them: case and runs of spaces aside. */
const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The element of `snapshot` with this role and name: the one whose name is the name given, or,
 * failing that, the one whose name contains it, as getByRole matches. The log keeps 80
 * characters of a name, so a longer name matches by its start. Null when none does, or when
 * the name fits several and `nth` does not say which.
 */
export function findIn(snapshot: LayoutSnapshot, target: NamedElement): LayoutElement | null {
  const want = norm(target.name);
  const ofRole = snapshot.elements.filter((e) => e.role === target.role);
  const exact = ofRole.filter(
    (e) => norm(e.name) === want || (e.name.length >= 80 && want.startsWith(norm(e.name))),
  );
  const matches = exact.length ? exact : ofRole.filter((e) => norm(e.name).includes(want));
  if (target.nth !== undefined) return matches[target.nth - 1] ?? null;
  return matches.length === 1 ? matches[0] : null;
}

/** What a zoom or a spotlight on the element frames: what of it is drawn, or its box. */
export const drawnBox = (e: LayoutElement): PageBox => e.ink ?? e.box;

/** The box of an element at `t` ms on the take's clock, or null when the log lacks it then. */
export function boxAt(log: LayoutLog, target: NamedElement, t: number): PageBox | null {
  const snapshot = snapshotAt(log, t);
  const found = snapshot && findIn(snapshot, target);
  return found ? drawnBox(found) : null;
}

/** How an element is written: `group "Live deployment"`, with its nth when there are several. */
export const describeElement = (e: { role: string; name: string; nth?: number }) =>
  `${e.role} ${JSON.stringify(e.name)}${e.nth !== undefined ? ` nth ${e.nth}` : ""}`;

/** Edit distance between two names, for listing the closest ones when a name is not found. */
function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const keep = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = keep;
    }
  }
  return row[b.length];
}

/**
 * The elements of `snapshot` closest to the target, best first: its role and name first, then
 * its name under another role. Several of one name are listed with their nth, so an ambiguous
 * name lists the choices.
 */
export function closestNames(snapshot: LayoutSnapshot, target: NamedElement, limit = 5): string[] {
  const want = norm(target.name);
  const counts = new Map<string, number>();
  for (const e of snapshot.elements)
    counts.set(`${e.role}|${norm(e.name)}`, (counts.get(`${e.role}|${norm(e.name)}`) ?? 0) + 1);
  const score = (e: LayoutElement) => {
    const name = norm(e.name);
    const near =
      name.includes(want) || want.includes(name)
        ? 0
        : distance(want, name.slice(0, want.length + 20)) / Math.max(want.length, 1);
    return near + (e.role === target.role ? 0 : 1);
  };
  return snapshot.elements
    .map((e) => ({ e, s: score(e) }))
    .sort((a, b) => a.s - b.s)
    .slice(0, limit)
    .map(({ e }) =>
      describeElement({
        ...e,
        nth: (counts.get(`${e.role}|${norm(e.name)}`) ?? 1) > 1 ? e.nth : undefined,
      }),
    );
}
