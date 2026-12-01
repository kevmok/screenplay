/**
 * The `s` a code-mode script runs against. One table says, for each verb, what it takes and which
 * daemon request it becomes. The TypeScript interface in the tool description, the argument
 * checks and the requests are all read from it, so what the model is told and what runs cannot
 * drift apart.
 */
import { inspect, types } from "node:util";
import { Result, Schema, SchemaParser } from "effect";
import { PageElement, type ElementRef, type LookPage } from "../protocol.js";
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
const Element = kind("PageElement", PageElement);
const Target = kind("Target", Schema.Union([Schema.String, Schema.Finite, PageElement]));
const TargetOrNull = kind("Target | null", Schema.NullOr(Target.schema));
// A RegExp made in the script's vm context is not an instance of this realm's RegExp.
const Name = kind("string | RegExp", Schema.Union([Schema.String, Schema.declare((u): u is RegExp => types.isRegExp(u))]));

/** An options object whose keys are all optional. */
const options = (fields: Record<string, Kind>): Kind =>
  kind(
    `{ ${Object.entries(fields).map(([k, v]) => `${k}?: ${v.ts}`).join("; ")} }`,
    Schema.Struct(Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, Schema.optional(v.schema)]))),
  );

const Pick = options({ role: Str, nth: Num });
const Within = options({ region: Name, within: Element });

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
  /** What the call resolves to, as the interface writes it. A step resolves to what it reported. */
  readonly returns?: string;
  readonly request: (...args: any[]) => Request;
  /** For a call that only reads the page: its value, from the look's page and text. It is not a step. */
  readonly read?: (page: LookPage, text: string, ...args: any[]) => unknown;
}

const p = (name: string, k: Kind, optional = false): Param => ({ name, kind: k, optional });

/** A `screenplay do` as the daemon takes it. A number target is a label from the last view. */
const step = (verb: string, args: Array<string | number | null | undefined>, extra: Record<string, unknown> = {}): Request => ({
  path: "/do",
  body: { verb, args: args.filter((a) => a !== undefined && a !== null).map(String), ...extra },
});

/** A call the interface allows but that cannot be sent, said in the words of `requestFor`. */
class Misuse extends Error {}

const isElement = (t: unknown): t is PageElement => typeof t === "object" && t !== null;

/**
 * A step aimed at a target. An element from a look goes as itself, so the daemon finds that very
 * element again; its role:name in the args only names it for a reader of the request.
 */
const aimed = (verb: string, t: string | number | PageElement, rest: Array<string | number>, o?: { role?: string; nth?: number }): Request => {
  if (!isElement(t)) return step(verb, [t, ...rest], { role: o?.role, nth: o?.nth });
  if (o?.role !== undefined || o?.nth !== undefined) throw new Misuse("role and nth pick among plain-word matches; an element is already one, so pass it alone");
  const element: ElementRef = { role: t.role, name: t.name, x: t.box.x, y: t.box.y };
  return step(verb, [`${t.role}:${t.name}`, ...rest], { element });
};

/** A look for data: no screenshot, since only the script reads it. */
const peek: Request = { path: "/look", body: { view: false } };

/** Match a name or region: a string anywhere in it, any case, or a RegExp. */
const fits = (text: string, want: string | RegExp | undefined) =>
  want === undefined || (typeof want === "string" ? text.toLowerCase().includes(want.toLowerCase()) : text.search(want) >= 0);

/** The elements of a look that `s.find` and `s.findAll` return, in the order of their numbers. */
export function findIn(
  elements: ReadonlyArray<PageElement>,
  role: string,
  name?: string | RegExp,
  opts: { region?: string | RegExp; within?: PageElement } = {},
): PageElement[] {
  const w = opts.within?.box;
  return elements.filter((e) => {
    if (e.role !== role || !fits(e.name, name) || !fits(e.region, opts.region)) return false;
    if (!w) return true;
    if (e.role === opts.within!.role && e.name === opts.within!.name && e.box.x === w.x && e.box.y === w.y) return false;
    const cx = e.box.x + e.box.width / 2, cy = e.box.y + e.box.height / 2;
    return cx >= w.x && cx <= w.x + w.width && cy >= w.y && cy <= w.y + w.height;
  });
}

/** What `s.look()` resolves to. It prints as the view text, not as the elements. */
export function lookResult(page: LookPage, text: string): LookPage & { readonly text: string } {
  const result = { ...page, text };
  const asText = { value: () => text, enumerable: false };
  return Object.defineProperties(result, { toString: asText, [inspect.custom]: asText });
}

/** The daemon's own default, as `screenplay do wait-for` sends it. */
const WAIT_TIMEOUT = 30000;

export const VERBS: ReadonlyArray<Verb> = [
  { name: "goto", doc: "Open a URL, or a path on the current site.", params: [p("url", Str)], request: (url) => step("goto", [url]) },
  { name: "click", doc: "Click an element.", params: [p("target", Target), p("opts", Pick, true)], request: (t, o) => aimed("click", t, [], o) },
  {
    name: "type",
    doc: "Type text into an element, or into the focused one when target is null.",
    params: [p("target", TargetOrNull), p("text", Str), p("opts", Pick, true)],
    request: (t, text, o) => (t === null ? step("type", [text], { role: o?.role, nth: o?.nth }) : aimed("type", t, [text], o)),
  },
  { name: "press", doc: 'Press a key or chord: "Enter", "Control+K".', params: [p("key", Str)], request: (key) => step("press", [key]) },
  { name: "hover", doc: "Move the cursor onto an element.", params: [p("target", Target), p("opts", Pick, true)], request: (t, o) => aimed("hover", t, [], o) },
  { name: "scroll", doc: "Scroll the page by this many pixels (negative scrolls up).", params: [p("dy", Num)], request: (dy) => step("scroll", [dy]) },
  { name: "scrollTo", doc: "Scroll an element into view.", params: [p("target", Target), p("opts", Pick, true)], request: (t, o) => aimed("scroll-to", t, [], o) },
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
  { name: "zoom", doc: "Zoom the camera onto an element. Camera only.", params: [p("target", Target), p("opts", Pick, true)], request: (t, o) => aimed("zoom", t, [], o) },
  { name: "zoomOut", doc: "Zoom the camera back out.", params: [], request: () => step("zoom-out", []) },
  { name: "spotlight", doc: "Dim everything but an element, until spotlightOff().", params: [p("target", Target), p("opts", Pick, true)], request: (t, o) => aimed("spotlight", t, [], o) },
  { name: "spotlightOff", doc: "End the spotlight.", params: [], request: () => step("spotlight-off", []) },
  { name: "caption", doc: "Put text over the video. No text clears it.", params: [p("text", Str, true)], request: (text) => step("caption", [text]) },
  { name: "sound", doc: "Play a sound file at this point.", params: [p("file", Str)], request: (file) => step("sound", [file]) },
  { name: "mark", doc: '"start": the recording begins here. "setup": unrecorded preparation begins. Any other name is a beat.', params: [p("name", Str)], request: (name) => step("mark", [name]) },
  {
    name: "look",
    doc: "The page: its numbered elements as data, and the view as text. Prints as the text. Not journaled.",
    params: [p("opts", options({ filter: Str, role: Str, all: Bool }), true)],
    returns: "Look",
    request: (o) => ({ path: "/look", body: { filter: o?.filter, role: o?.role, all: o?.all } }),
    read: lookResult,
  },
  {
    name: "find",
    doc: "The first element with this role whose name matches, or null. name: a string found anywhere in it, any case, or a RegExp. region narrows to one region; within, to the elements inside another (the buttons of a row). Reads the page now; not journaled.",
    params: [p("role", Str), p("name", Name), p("opts", Within, true)],
    returns: "PageElement | null",
    request: () => peek,
    read: (page, _text, role, name, o) => findIn(page.elements, role, name, o)[0] ?? null,
  },
  {
    name: "findAll",
    doc: "Every element with this role, and this name if given, in the order of their numbers, off screen too. Options as for find. Reads the page now; not journaled.",
    params: [p("role", Str), p("name", Name, true), p("opts", Within, true)],
    returns: "PageElement[]",
    request: () => peek,
    read: (page, _text, role, name, o) => findIn(page.elements, role, name, o),
  },
];

/** The fields of an element, as the interface writes them. Keyed by the wire schema, so neither can gain a field alone. */
const ELEMENT_FIELDS: { readonly [K in keyof PageElement]-?: { readonly ts: string; readonly doc?: string } } = {
  number: { ts: "number", doc: "The number on the view. It changes from view to view; pass the element itself to a step instead." },
  role: { ts: "string" },
  name: { ts: "string", doc: "The accessible name." },
  region: { ts: "string", doc: 'Where it sits, as the view groups it: `nav "Project"`, "main", `dialog "Create"`, "page".' },
  box: { ts: "{ x: number; y: number; width: number; height: number }", doc: "In viewport pixels." },
  disabled: { ts: "boolean" },
  value: { ts: "string", doc: "A field's value or a select's choice, cut to 30 characters." },
  checked: { ts: 'boolean | "mixed"' },
  expanded: { ts: "boolean" },
  selected: { ts: "boolean" },
  pressed: { ts: "boolean" },
  current: { ts: "boolean", doc: "aria-current: the page or tab you are on." },
  href: { ts: "string", doc: "Where a link goes." },
  covered: { ts: "string", doc: "What sits on top of it and would take a click." },
  offscreen: { ts: '"above" | "below" | "left" | "right"', doc: "Scrolled out of view; scrollTo(element) brings it back." },
};
const OPTIONAL_FIELDS = new Set(Object.entries(PageElement.fields).filter(([, f]) => f.ast.context?.isOptional).map(([k]) => k));

function elementInterface(): string[] {
  const fields = Object.entries(ELEMENT_FIELDS).map(([k, f]) => `${f.doc ? `  /** ${f.doc} */\n` : ""}  ${k}${OPTIONAL_FIELDS.has(k) ? "?" : ""}: ${f.ts};`);
  return ["/** One numbered element of the page, as s.look(), s.find() and s.findAll() return it. State fields are there when the page says. */", "interface PageElement {", ...fields, "}"];
}

/** The interface of `s`, as the tool description shows it. */
export function apiInterface(): string {
  const methods = VERBS.map((v) => `  /** ${v.doc} */\n  ${signature(v)}: Promise<${v.returns ?? "string"}>;`);
  return [
    '/** A PageElement from s.find() or s.look(), a number from the latest view ("12"), plain words ("new project"), role:name ("button:Create"), text=…, css=…, or "x,y". The role and nth options pick among plain-word matches. */',
    "type Target = string | number | PageElement;",
    ...elementInterface(),
    "/** The page as s.look() returns it. `text` is the numbered view; printing the Look prints it. */",
    "interface Look { url: string; title: string; dialog?: string; elements: PageElement[]; text: string }",
    "/** Each step call is journaled like `screenplay do`, and resolves to what the step reported; a failed step throws. look, find and findAll only read the page. */",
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
  try {
    return { request: verb.request(...(decoded.success as ReadonlyArray<unknown>)) };
  } catch (e) {
    if (e instanceof Misuse) return { error: `s.${verb.name} was called wrong: ${e.message}. It takes s.${signature(verb)}` };
    throw e;
  }
}

const signature = (v: Verb) => `${v.name}(${v.params.map((x) => `${x.name}${x.optional ? "?" : ""}: ${x.kind.ts}`).join(", ")})`;

/** The `s` object: one method per verb, each handing its verb and arguments to `invoke`. */
export function buildApi(invoke: (verb: Verb, args: unknown[]) => Promise<unknown>): Record<string, (...args: unknown[]) => Promise<unknown>> {
  return Object.freeze(Object.fromEntries(VERBS.map((v) => [v.name, (...args: unknown[]) => invoke(v, args)])));
}
