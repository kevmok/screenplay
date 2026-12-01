/**
 * The `s` a code-mode script runs against. One table says, for each verb, what it takes and which
 * daemon request it becomes. The TypeScript interface in the tool description, the argument
 * checks and the requests are all read from it, so what the model is told and what runs cannot
 * drift apart.
 */
import { Result, Schema, SchemaParser } from "effect";
import { describeIssue } from "../schema/issue.js";

/** A parameter type: how it reads in the interface, and the schema that checks it at run time. */
interface Kind {
  readonly ts: string;
  readonly schema: Schema.Codec<unknown, unknown>;
}

const kind = (ts: string, schema: Schema.Codec<any, any>): Kind => ({ ts, schema });

const Str = kind("string", Schema.String);
const Num = kind("number", Schema.Finite);
const Bool = kind("boolean", Schema.Boolean);
const Target = kind("Target", Schema.Union([Schema.String, Schema.Finite]));
const TargetOrNull = kind("Target | null", Schema.NullOr(Target.schema));

/** An options object whose keys are all optional. */
const options = (fields: Record<string, Kind>): Kind =>
  kind(
    `{ ${Object.entries(fields).map(([k, v]) => `${k}?: ${v.ts}`).join("; ")} }`,
    Schema.Struct(Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, Schema.optional(v.schema)]))),
  );

const Pick = options({ role: Str, nth: Num });

interface Param {
  readonly name: string;
  readonly kind: Kind;
  readonly optional?: boolean;
}

/** What a call sends: one daemon command, journaled like the same `screenplay do`. */
export interface Request {
  readonly path: "/do" | "/look";
  readonly body: Record<string, unknown>;
}

export interface Verb {
  readonly name: string;
  readonly doc: string;
  readonly params: ReadonlyArray<Param>;
  readonly request: (...args: any[]) => Request;
}

const p = (name: string, k: Kind, optional = false): Param => ({ name, kind: k, optional });

/** A `screenplay do` as the daemon takes it. A number target is a label from the last view. */
const step = (verb: string, args: Array<string | number | null | undefined>, extra: Record<string, unknown> = {}): Request => ({
  path: "/do",
  body: { verb, args: args.filter((a) => a !== undefined && a !== null).map(String), ...extra },
});

/** The daemon's own default, as `screenplay do wait-for` sends it. */
const WAIT_TIMEOUT = 30000;

export const VERBS: ReadonlyArray<Verb> = [
  { name: "goto", doc: "Open a URL, or a path on the current site.", params: [p("url", Str)], request: (url) => step("goto", [url]) },
  { name: "click", doc: "Click an element.", params: [p("target", Target), p("opts", Pick, true)], request: (t, o) => step("click", [t], { role: o?.role, nth: o?.nth }) },
  {
    name: "type",
    doc: "Type text into an element, or into the focused one when target is null.",
    params: [p("target", TargetOrNull), p("text", Str), p("opts", Pick, true)],
    request: (t, text, o) => step("type", t === null ? [text] : [t, text], { role: o?.role, nth: o?.nth }),
  },
  { name: "press", doc: 'Press a key or chord: "Enter", "Control+K".', params: [p("key", Str)], request: (key) => step("press", [key]) },
  { name: "hover", doc: "Move the cursor onto an element.", params: [p("target", Target), p("opts", Pick, true)], request: (t, o) => step("hover", [t], { role: o?.role, nth: o?.nth }) },
  { name: "scroll", doc: "Scroll the page by this many pixels (negative scrolls up).", params: [p("dy", Num)], request: (dy) => step("scroll", [dy]) },
  { name: "scrollTo", doc: "Scroll an element into view.", params: [p("target", Target), p("opts", Pick, true)], request: (t, o) => step("scroll-to", [t], { role: o?.role, nth: o?.nth }) },
  {
    name: "waitFor",
    doc: "Wait until text (or a target) shows, or is gone. Default timeout 30000ms.",
    params: [p("target", Str), p("opts", options({ gone: Bool, timeout: Num }), true)],
    request: (t, o) => step("wait-for", [t], { gone: o?.gone, timeout: o?.timeout ?? WAIT_TIMEOUT }),
  },
  {
    name: "waitUrl",
    doc: "Wait until the URL matches this regular expression. Default timeout 30000ms.",
    params: [p("pattern", Str), p("opts", options({ timeout: Num }), true)],
    request: (pattern, o) => step("wait-url", [pattern], { timeout: o?.timeout ?? WAIT_TIMEOUT }),
  },
  { name: "wait", doc: "Hold for this many milliseconds. It plays in the video.", params: [p("ms", Num)], request: (ms) => step("wait", [ms]) },
  { name: "zoom", doc: "Zoom the camera onto an element. Camera only.", params: [p("target", Target), p("opts", Pick, true)], request: (t, o) => step("zoom", [t], { role: o?.role, nth: o?.nth }) },
  { name: "zoomOut", doc: "Zoom the camera back out.", params: [], request: () => step("zoom-out", []) },
  { name: "spotlight", doc: "Dim everything but an element, until spotlightOff().", params: [p("target", Target), p("opts", Pick, true)], request: (t, o) => step("spotlight", [t], { role: o?.role, nth: o?.nth }) },
  { name: "spotlightOff", doc: "End the spotlight.", params: [], request: () => step("spotlight-off", []) },
  { name: "caption", doc: "Put text over the video. No text clears it.", params: [p("text", Str, true)], request: (text) => step("caption", [text]) },
  { name: "sound", doc: "Play a sound file at this point.", params: [p("file", Str)], request: (file) => step("sound", [file]) },
  { name: "mark", doc: '"start": the recording begins here. "setup": unrecorded preparation begins. Any other name is a beat.', params: [p("name", Str)], request: (name) => step("mark", [name]) },
  {
    name: "look",
    doc: "The page as a numbered view, as text. Not journaled.",
    params: [p("opts", options({ filter: Str, role: Str, all: Bool }), true)],
    request: (o) => ({ path: "/look", body: { filter: o?.filter, role: o?.role, all: o?.all } }),
  },
];

/** The interface of `s`, as the tool description shows it. */
export function apiInterface(): string {
  const methods = VERBS.map((v) => `  /** ${v.doc} */\n  ${signature(v)}: Promise<string>;`);
  return [
    '/** A number from the latest view ("12"), plain words ("new project"), role:name ("button:Create"), text=…, css=…, or "x,y". */',
    "type Target = string | number;",
    "/** Each call is one step: journaled like `screenplay do`, and resolves to what the step reported. A failed step throws. */",
    "interface S {",
    ...methods,
    "}",
    "declare const s: S;",
    "declare function sleep(ms: number): Promise<void>;",
  ].join("\n");
}

/**
 * Arguments as the verb takes them, checked against the same parameter list the interface is
 * written from. Returns the request to send, or why the call is wrong.
 */
export function requestFor(verb: Verb, args: unknown[]): { request: Request } | { error: string } {
  if (args.length > verb.params.length)
    return { error: `s.${verb.name} takes ${verb.params.length || "no"} argument${verb.params.length === 1 ? "" : "s"}, not ${args.length}: s.${signature(verb)}` };
  const tuple = Schema.Tuple(verb.params.map((x) => (x.optional ? Schema.optional(x.kind.schema) : x.kind.schema)));
  const decoded = SchemaParser.decodeUnknownResult(tuple)(args);
  if (Result.isFailure(decoded)) {
    // "[1] must be string" reads better with the parameter's name.
    const why = describeIssue(decoded.failure).text.replace(/^\[(\d+)\]/, (_, i: string) => verb.params[Number(i)]?.name ?? `argument ${i}`);
    return { error: `s.${verb.name} was called wrong: ${why}. It takes s.${signature(verb)}` };
  }
  return { request: verb.request(...(decoded.success as ReadonlyArray<unknown>)) };
}

const signature = (v: Verb) => `${v.name}(${v.params.map((x) => `${x.name}${x.optional ? "?" : ""}: ${x.kind.ts}`).join(", ")})`;

/** The `s` object: one method per verb, each handing its verb and arguments to `invoke`. */
export function buildApi(invoke: (verb: Verb, args: unknown[]) => Promise<string>): Record<string, (...args: unknown[]) => Promise<string>> {
  return Object.freeze(Object.fromEntries(VERBS.map((v) => [v.name, (...args: unknown[]) => invoke(v, args)])));
}
