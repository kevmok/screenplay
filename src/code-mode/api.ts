/**
 * The `s` and `journal` a code-mode script runs against. One table says, for each method, what it
 * takes and which daemon request it becomes. The TypeScript interface in the tool description,
 * the check of the names a script uses, the argument checks and the requests are all read from
 * it, so what the model is told and what runs cannot drift apart.
 */
import { resolve } from "node:path";
import { inspect, types } from "node:util";
import { Predicate, Result, Schema, SchemaParser } from "effect";
import {
  ExportWritten,
  JOURNAL_LANDS,
  JournalLine,
  LookPage,
  PageElement,
  RoleTargetRef,
  SelectOptionRef,
  TextTargetRef,
  type ElementRef,
  type TargetRef,
} from "../protocol.js";
import type { CommandReply } from "../runner/session-store.js";
import { describeIssue } from "../schema/issue.js";

/** A parameter type: how it reads in the interface, and the schema that checks it at run time. */
interface Kind {
  readonly ts: string;
  readonly schema: Schema.Codec<unknown, unknown>;
  /**
   * For a union of objects: the one an argument was meant as, so that a failure names its problems
   * only. `{ role: "row" }` is a role target without a name, not an element without a number.
   */
  readonly meant?: (u: unknown) => Schema.Codec<unknown, unknown> | undefined;
}

const kind = (ts: string, schema: Schema.Codec<any, any>, meant?: Kind["meant"]): Kind => ({
  ts,
  schema,
  meant,
});

const Str = kind("string", Schema.String);
const Num = kind("number", Schema.Finite);
const Bool = kind("boolean", Schema.Boolean);
const Element = kind("PageElement", PageElement);
// A RegExp made in the script's vm context is not an instance of this realm's RegExp.
const isRegExp = (u: unknown): u is RegExp => types.isRegExp(u);
const Name = kind("string | RegExp", Schema.Union([Schema.String, Schema.declare(isRegExp)]));

/** An options object whose keys are all optional. */
const options = (fields: Record<string, Kind>): Kind =>
  kind(
    `{ ${Object.entries(fields)
      .map(([k, v]) => `${k}?: ${v.ts}`)
      .join("; ")} }`,
    Schema.Struct(
      Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, Schema.optional(v.schema)])),
    ),
  );

/** A kind the interface declares once under a name, as `type Name = …`, and writes by that name. */
const named = (name: string, k: Kind): Kind & { readonly declares: string } => ({
  ts: name,
  schema: k.schema,
  declares: `type ${name} = ${k.ts};`,
});

/**
 * A scenario's targets, which agents write from memory. A RegExp and a `within` are taken in, not
 * dropped, so that the request can refuse them by name: neither reaches the session, and a
 * target without them would be another one.
 */
// A value that is not a string reaches only the RegExp member, so that one asks for the string.
const TargetName = Schema.Union([
  Schema.String,
  Schema.declare(isRegExp).annotate({ expected: "string" }),
]);
const RoleTargetIn = Schema.Struct({
  ...RoleTargetRef.fields,
  name: TargetName,
  within: Schema.optional(Schema.Unknown),
});
const TextTargetIn = Schema.Struct({
  ...TextTargetRef.fields,
  text: TargetName,
  within: Schema.optional(Schema.Unknown),
});
const RoleTarget = named(
  "RoleTarget",
  kind(
    "{ role: string; name: string; exact?: boolean; nth?: number; near?: string }",
    RoleTargetIn,
  ),
);
const TextTarget = named(
  "TextTarget",
  kind("{ text: string; exact?: boolean; nth?: number; near?: string }", TextTargetIn),
);
/** An object with a role or a text, and no box, is a scenario's target rather than an element. */
const meantTarget = (u: unknown) =>
  Predicate.isObject(u) && !("box" in u)
    ? "role" in u
      ? RoleTarget.schema
      : "text" in u
        ? TextTarget.schema
        : undefined
    : undefined;
// An element from a look comes first, so that it is not taken for a role target and loses its box.
const IdTarget = named("IdTarget", kind("{ id: string }", Schema.Struct({ id: Schema.String })));
const Target = kind(
  "Target",
  Schema.Union([
    Schema.String,
    Schema.Finite,
    PageElement,
    IdTarget.schema,
    RoleTarget.schema,
    TextTarget.schema,
  ]),
  meantTarget,
);
const TargetOrNull = kind("Target | null", Schema.NullOr(Target.schema), meantTarget);
const WaitTarget = kind(
  "string | IdTarget | RoleTarget | TextTarget",
  Schema.Union([Schema.String, IdTarget.schema, RoleTarget.schema, TextTarget.schema]),
  meantTarget,
);
const Caption = kind("string | null", Schema.NullOr(Schema.String));

const Pick = named("Which", options({ role: Str, nth: Num, settle: Bool }));
const Within = named("Within", options({ region: Name, within: Element }));

interface Param {
  readonly name: string;
  readonly kind: Kind;
  readonly optional?: boolean;
}

/**
 * What a call sends: one daemon command. A `/do` is journaled like the same `screenplay do`; the
 * others are the requests `screenplay look`, `screenplay journal` and `screenplay session export`
 * send.
 */
export interface Request {
  readonly path: "/do" | "/look" | "/journal" | "/export";
  readonly body: Record<string, unknown>;
}

/** The objects a script calls methods on. */
export type Owner = "s" | "journal";

export interface Verb {
  readonly of: Owner;
  readonly name: string;
  readonly doc: string;
  readonly params: ReadonlyArray<Param>;
  /** What the call resolves to, as the interface writes it. A step resolves to what it reported. */
  readonly returns?: string;
  readonly request: (...args: any[]) => Request;
  /**
   * The method takes its steps last, as a function, and runs them as one group: the call sends
   * `request` before them and `END_GROUP` after. The function never leaves the script's thread.
   */
  readonly wraps?: true;
  /**
   * For a call that is not a step: its value, from the daemon's reply and its text. It throws
   * when the call failed. Such a call is not a step: it is neither counted nor listed as one.
   */
  readonly answer?: (reply: CommandReply, text: string, ...args: any[]) => unknown;
}

/** One object's methods. */
const table = (of: Owner, rows: ReadonlyArray<Omit<Verb, "of">>): ReadonlyArray<Verb> =>
  rows.map((row) => ({ ...row, of }));

const p = (name: string, k: Kind, optional = false): Param => ({ name, kind: k, optional });

/** A `screenplay do` as the daemon takes it. A number target is a label from the last view. */
const step = (
  verb: string,
  args: Array<string | number | null | undefined>,
  extra: Record<string, unknown> = {},
): Request => ({
  path: "/do",
  body: { verb, args: args.filter((a) => a !== undefined && a !== null).map(String), ...extra },
});

/** A call the interface allows but that cannot be sent, said in the words of `requestFor`. */
class Misuse extends Error {}

/** A scenario's target as the script passed it, before what cannot be sent is refused. */
type ScenarioTarget = { id: string } | typeof RoleTargetIn.Type | typeof TextTargetIn.Type;

const isElement = (t: object): t is PageElement => "box" in t;

/** The method of `s` a daemon verb is: scroll-to is scrollTo. */
const methodOf = (verb: string) => verb.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());

const quoted = (name: string | RegExp) => (isRegExp(name) ? String(name) : JSON.stringify(name));

/**
 * A scenario's target as the daemon takes it, and the explicit form that names it for a reader of
 * the request. A RegExp or a `within` is refused, with the form that does reach the session.
 */
function scenarioTarget(
  method: string,
  t: ScenarioTarget,
): { readonly target: TargetRef; readonly reads: string } {
  if ("id" in t) {
    return { target: { id: t.id }, reads: `id=${t.id}` };
  }
  const { within, ...rest } = t;
  const isRole = "role" in rest;
  const name = isRole ? rest.name : rest.text;
  // A wait is for an element that is not there yet, so there is no element to find and pass.
  const waiting = method === "waitFor";
  if (within !== undefined)
    throw new Misuse(
      waiting
        ? "within cannot be sent to the session. Wait for a name or text that only the element you mean has"
        : `within cannot be sent to the session. Find the container with s.find, then the element inside it, and pass that: s.${method}(await s.find(${isRole ? `${JSON.stringify(rest.role)}, ${quoted(name)}` : "role, name"}, { within: container }))`,
    );
  if (isRegExp(name)) {
    const asString = isRole
      ? `Give the name as a string, { role: ${JSON.stringify(rest.role)}, name: "…" }`
      : 'Give the text as a string, { text: "…" }';
    const found =
      isRole && !waiting
        ? `, or find the element and pass it: s.${method}(await s.find(${JSON.stringify(rest.role)}, ${name}))`
        : "";
    throw new Misuse(
      `a RegExp ${isRole ? "name" : "text"} cannot be sent to the session. ${asString}, which also matches a longer ${isRole ? "name" : "text"} that contains it${found}`,
    );
  }
  return isRole
    ? { target: { ...rest, name }, reads: `${rest.role}:${name}` }
    : { target: { ...rest, text: name }, reads: `text=${name}` };
}

/**
 * A step aimed at a target. An element from a look goes as itself, so the daemon finds that very
 * element again, and so does a scenario's `{ role, name }` or `{ text }`; the role:name or text=…
 * in the args only names it for a reader of the request.
 */
const aimed = (
  verb: string,
  t: string | number | PageElement | ScenarioTarget,
  rest: Array<string | number>,
  o?: { role?: string; nth?: number; settle?: boolean },
): Request => {
  const settleExtra = o?.settle !== undefined ? { settle: o.settle } : {};
  if (typeof t !== "object")
    return step(verb, [t, ...rest], { role: o?.role, nth: o?.nth, ...settleExtra });
  const element = isElement(t);
  if (o?.role !== undefined || o?.nth !== undefined)
    throw new Misuse(
      `role and nth pick among plain-word matches; ${element ? "an element is already one, so pass it alone" : "a { role, name } or { text } target takes its own nth"}`,
    );
  if (!element) {
    const { target, reads } = scenarioTarget(methodOf(verb), t);
    return step(verb, [reads, ...rest], { target, ...settleExtra });
  }
  const ref: ElementRef = { role: t.role, name: t.name, x: t.box.x, y: t.box.y };
  return step(verb, [`${t.role}:${t.name}`, ...rest], { element: ref, ...settleExtra });
};

/** A look for data: no screenshot, since only the script reads it. */
const peek: Request = { path: "/look", body: { view: false } };

/** Match a name or region: a string anywhere in it, any case, or a RegExp. */
const fits = (text: string, want: string | RegExp | undefined) =>
  want === undefined ||
  (typeof want === "string"
    ? text.toLowerCase().includes(want.toLowerCase())
    : text.search(want) >= 0);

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
    if (
      e.role === opts.within!.role &&
      e.name === opts.within!.name &&
      e.box.x === w.x &&
      e.box.y === w.y
    )
      return false;
    const cx = e.box.x + e.box.width / 2,
      cy = e.box.y + e.box.height / 2;
    return cx >= w.x && cx <= w.x + w.width && cy >= w.y && cy <= w.y + w.height;
  });
}

/** What `s.look()` resolves to. It prints as the view text, not as the elements. */
export function lookResult(page: LookPage, text: string): LookPage & { readonly text: string } {
  const result = { ...page, text };
  const asText = { value: () => text, enumerable: false };
  return Object.defineProperties(result, { toString: asText, [inspect.custom]: asText });
}

/**
 * The page data of a look's reply. The reply arrives typed as the lines every command has, so the
 * page is checked against its schema here. A look that failed, or a session too old to send the
 * page, throws in the script like a failed step.
 */
function pageOf(reply: CommandReply, method: string): LookPage {
  return dataOf(reply, method, "page", LookPage);
}

/** A field a newer daemon adds to its reply, checked against its schema. */
function dataOf<A>(
  reply: CommandReply,
  method: string,
  field: string,
  schema: Schema.Codec<A, unknown>,
): A {
  if (!reply.ok) throw new Error(reply.lines.join("\n"));
  const raw = (reply as unknown as Record<string, unknown>)[field];
  if (raw === undefined)
    throw new Error(
      `${method} got no ${field} data from the session, which a session started by an older screenplay does not send. Run \`screenplay session stop\` and start it again.`,
    );
  const decoded = SchemaParser.decodeResult(schema)(raw);
  if (Result.isFailure(decoded))
    throw new Error(
      `${method} got ${field} data it cannot read: ${describeIssue(decoded.failure).text}.`,
    );
  return decoded.success;
}

const read = (reply: CommandReply, text: string) => lookResult(pageOf(reply, "s.look"), text);

/** What closes the lapse or trim a wrapping method opened, once its steps are done. */
export const END_GROUP: Request = { path: "/do", body: { verb: "end", args: [] } };

const Option = named(
  "SelectOption",
  kind("string | { label: string } | { value: string } | { index: number }", SelectOptionRef),
);
const Files = kind("string | string[]", Schema.Union([Schema.String, Schema.Array(Schema.String)]));
const MenuLabels = kind(
  "string | string[]",
  Schema.Union([Schema.String, Schema.Array(Schema.String)]),
);
const Factor = kind("number", Schema.Finite.check(Schema.isGreaterThan(1)));

/** A drag's two ends, each sent as `aimed` sends a target: the start as the step's own, the end beside it. */
const dragged = (from: Parameters<typeof aimed>[1], to: Parameters<typeof aimed>[1]): Request => {
  const start = aimed("drag", from, []).body;
  const end = aimed("drag", to, []).body;
  const args = [...(start.args as string[]), ...(end.args as string[])];
  return {
    path: "/do",
    body: {
      verb: "drag",
      args,
      element: start.element,
      target: start.target,
      toElement: end.element,
      toTarget: end.target,
    },
  };
};

/** The daemon's own default, as `screenplay do wait-for` sends it. */
const WAIT_TIMEOUT = 30000;

export const VERBS: ReadonlyArray<Verb> = table("s", [
  {
    name: "goto",
    doc: "Open a URL, or a path on the current site.",
    params: [p("url", Str)],
    request: (url) => step("goto", [url]),
  },
  {
    name: "click",
    doc: "Click an element. Pass { settle: false } to skip post-click DOM settle and unchanged-click polling.",
    params: [p("target", Target), p("opts", Pick, true)],
    request: (t, o) => aimed("click", t, [], o),
  },
  {
    name: "type",
    doc: "Type text into an element, or into the focused one when target is null.",
    params: [p("target", TargetOrNull), p("text", Str), p("opts", Pick, true)],
    request: (t, text, o) =>
      t === null
        ? step("type", [text], {
            role: o?.role,
            nth: o?.nth,
            ...(o?.settle !== undefined ? { settle: o.settle } : {}),
          })
        : aimed("type", t, [text], o),
  },
  {
    name: "press",
    doc: 'Press a key or chord: "Enter", "Control+K". Pass { settle: false } to skip post-key DOM settle and unchanged-press polling.',
    params: [p("key", Str), p("opts", options({ settle: Bool }), true)],
    request: (key, o) => step("press", [key], o?.settle !== undefined ? { settle: o.settle } : {}),
  },
  {
    name: "hover",
    doc: "Move the cursor onto an element.",
    params: [p("target", Target), p("opts", Pick, true)],
    request: (t, o) => aimed("hover", t, [], o),
  },
  {
    name: "scroll",
    doc: "Scroll the page by this many pixels (negative scrolls up).",
    params: [p("dy", Num)],
    request: (dy) => step("scroll", [dy]),
  },
  {
    name: "scrollTo",
    doc: "Scroll an element into view.",
    params: [p("target", Target), p("opts", Pick, true)],
    request: (t, o) => aimed("scroll-to", t, [], o),
  },
  {
    name: "waitFor",
    doc: "Wait until text (or a target) shows, or is gone. Default timeout 30000ms.",
    params: [p("target", WaitTarget), p("opts", options({ gone: Bool, timeout: Num }), true)],
    request: (t, o) => {
      const wait = { gone: o?.gone, timeout: o?.timeout ?? WAIT_TIMEOUT };
      if (typeof t === "string") return step("wait-for", [t], wait);
      const { target, reads } = scenarioTarget("waitFor", t);
      return step("wait-for", [reads], { target, ...wait });
    },
  },
  {
    name: "waitUrl",
    doc: "Wait until the URL matches this regular expression. Default timeout 30000ms.",
    params: [p("pattern", Str), p("opts", options({ timeout: Num }), true)],
    request: (pattern, o) => step("wait-url", [pattern], { timeout: o?.timeout ?? WAIT_TIMEOUT }),
  },
  {
    name: "wait",
    doc: "Hold for this many milliseconds. It plays in the video.",
    params: [p("ms", Num)],
    request: (ms) => step("wait", [ms]),
  },
  {
    name: "zoom",
    doc: "Zoom the camera onto an element. Camera only.",
    params: [p("target", Target), p("opts", Pick, true)],
    request: (t, o) => aimed("zoom", t, [], o),
  },
  {
    name: "zoomOut",
    doc: "Zoom the camera back out.",
    params: [],
    request: () => step("zoom-out", []),
  },
  {
    name: "spotlight",
    doc: "Dim everything but an element, until spotlightOff().",
    params: [p("target", Target), p("opts", Pick, true)],
    request: (t, o) => aimed("spotlight", t, [], o),
  },
  {
    name: "spotlightOff",
    doc: "End the spotlight.",
    params: [],
    request: () => step("spotlight-off", []),
  },
  {
    name: "redact",
    doc: 'Hide an element in the video from now on, following it as it moves: a name, a number, an amount. "css=.customer" or "text=Acme" hides every match, including ones that appear later.',
    params: [p("target", Target), p("opts", Pick, true)],
    request: (t, o) => aimed("redact", t, [], o),
  },
  {
    name: "unredact",
    doc: "Show again what redact(target) hid; with no target, everything redact() hid.",
    params: [p("target", Target, true), p("opts", Pick, true)],
    request: (t, o) => (t === undefined ? step("unredact", []) : aimed("unredact", t, [], o)),
  },
  {
    name: "callout",
    doc: "Point at an element with a label, until calloutOff(). Several can be on at once.",
    params: [p("target", Target), p("text", Str), p("opts", Pick, true)],
    request: (t, text, o) => aimed("callout", t, [text], o),
  },
  {
    name: "calloutOff",
    doc: "Take the callout on target away; with no target, every callout.",
    params: [p("target", Target, true), p("opts", Pick, true)],
    request: (t, o) => (t === undefined ? step("callout-off", []) : aimed("callout-off", t, [], o)),
  },
  {
    name: "caption",
    doc: "Put text over the video. null, or no text, clears it.",
    params: [p("text", Caption, true)],
    request: (text) => step("caption", [text]),
  },
  {
    name: "say",
    doc: "A line the voiceover speaks from here, with no caption. Silent unless the look turns voiceover on.",
    params: [p("text", Str)],
    request: (text) => step("say", [text]),
  },
  {
    name: "sound",
    doc: "Play a sound file at this point.",
    params: [p("file", Str)],
    request: (file) => step("sound", [file]),
  },
  {
    name: "dblclick",
    doc: "Double-click an element.",
    params: [p("target", Target), p("opts", Pick, true)],
    request: (t, o) => aimed("dblclick", t, [], o),
  },
  {
    name: "rightClick",
    doc: "Right-click an element. In an Electron app, the reply lists the native menu it opened; pick from it with menu().",
    params: [p("target", Target), p("opts", Pick, true)],
    request: (t, o) => aimed("right-click", t, [], o),
  },
  {
    name: "menu",
    doc: 'Pick an item of a desktop app\'s native menu by its labels: "File > Save", or ["Share", "Copy link"]. From the open context menu if there is one (Electron), else from the app menu bar.',
    params: [p("labels", MenuLabels)],
    request: (labels) => step("menu", typeof labels === "string" ? [labels] : [...labels]),
  },
  {
    name: "setValue",
    doc: "Set a field's value directly (accessibility setValue on native apps, fill on web).",
    params: [p("target", Target), p("value", Str), p("opts", Pick, true)],
    request: (t, value, o) => aimed("set-value", t, [value], o),
  },
  {
    name: "selectAll",
    doc: "Select all text in a field (accessibility selectAll on native apps without stealing focus).",
    params: [p("target", Target), p("opts", Pick, true)],
    request: (t, o) => aimed("select-all", t, [], o),
  },
  {
    name: "setRange",
    doc: "Set a slider or range control to a numeric value.",
    params: [p("target", Target), p("value", Num), p("opts", Pick, true)],
    request: (t, value, o) => aimed("set-range", t, [String(value)], o),
  },
  {
    name: "increment",
    doc: "Increment a slider or stepper control by one step.",
    params: [p("target", Target), p("opts", Pick, true)],
    request: (t, o) => aimed("increment", t, [], o),
  },
  {
    name: "decrement",
    doc: "Decrement a slider or stepper control by one step.",
    params: [p("target", Target), p("opts", Pick, true)],
    request: (t, o) => aimed("decrement", t, [], o),
  },
  {
    name: "drag",
    doc: "Press on one element, drag to another, and release there.",
    params: [p("from", Target), p("to", Target)],
    request: dragged,
  },
  {
    name: "select",
    doc: "Pick an option of a <select>, a listbox, or a control that opens one: its value or label, { label }, { value } or { index } (from 0). A listbox that is not native is opened with a click and the option clicked.",
    params: [p("target", Target), p("option", Option)],
    request: (t, option) => {
      const sent = aimed("select", t, [
        typeof option === "string" ? option : JSON.stringify(option),
      ]);
      return { ...sent, body: { ...sent.body, option } };
    },
  },
  {
    name: "upload",
    doc: "Set the files of a file input. target: the input, or the control that shows for it: its label, a dropzone, a button that opens a file chooser. A relative path is from the working directory; the export writes it relative to the scenario.",
    params: [p("target", Target), p("files", Files)],
    request: (t, files) =>
      aimed(
        "upload",
        t,
        (typeof files === "string" ? [files] : files).map((f: string) => resolve(f)),
      ),
  },
  {
    name: "lapse",
    doc: "Run the steps inside as one group, whose waits play factor times faster in the video. Journaled and exported as s.lapse(factor, async () => { … }). Resolves to what steps returns.",
    params: [p("factor", Factor)],
    wraps: true,
    returns: "T",
    request: (factor) => step("lapse", [factor]),
  },
  {
    name: "trim",
    doc: "Run the steps inside as one group, whose waits are shortened to idleTrim.keep in the video. Journaled and exported as s.trim(async () => { … }). Resolves to what steps returns.",
    params: [],
    wraps: true,
    returns: "T",
    request: () => step("trim", []),
  },
  {
    name: "mark",
    doc: '"start": the recording begins here. "setup": unrecorded preparation begins. Any other name is a beat.',
    params: [p("name", Str)],
    request: (name) => step("mark", [name]),
  },
  {
    name: "look",
    doc: "The page: its numbered elements as data, and the view as text. Prints as the text. Not journaled.",
    params: [p("opts", options({ filter: Str, role: Str, all: Bool }), true)],
    returns: "Look",
    request: (o) => ({ path: "/look", body: { filter: o?.filter, role: o?.role, all: o?.all } }),
    answer: read,
  },
  {
    name: "find",
    doc: "The first element with this role whose name matches, or null. name: a string found anywhere in it, any case, or a RegExp. Reads the page now; not journaled.",
    params: [p("role", Str), p("name", Name), p("opts", Within, true)],
    returns: "PageElement | null",
    request: () => peek,
    answer: (reply, _text, role, name, o) =>
      findIn(pageOf(reply, "s.find").elements, role, name, o)[0] ?? null,
  },
  {
    name: "findAll",
    doc: "Every element with this role, and this name if given, in the order of their numbers, off screen too. Reads the page now; not journaled.",
    params: [p("role", Str), p("name", Name, true), p("opts", Within, true)],
    returns: "PageElement[]",
    request: () => peek,
    answer: (reply, _text, role, name, o) =>
      findIn(pageOf(reply, "s.findAll").elements, role, name, o),
  },
]);

const Ids = kind("number | number[]", Schema.Union([Schema.Int, Schema.Array(Schema.Int)]));
const entries = (reply: CommandReply) =>
  dataOf(reply, "journal", "entries", Schema.Array(JournalLine));
const action =
  (what: "drop" | "keep" | "setup") =>
  (ids: number | number[]): Request => ({
    path: "/journal",
    body: { action: what, ids: typeof ids === "number" ? [ids] : ids },
  });

/** What `journal.export()` resolves to. */
export interface Exported {
  readonly file: string;
  readonly setup: number;
  readonly steps: number;
  readonly verified: boolean;
  readonly notes: ReadonlyArray<string>;
}

/** The export's reply as the script gets it. The CLI's next step is not the script's to take. */
const exported = (reply: CommandReply): Exported => {
  const written = dataOf(reply, "journal.export", "written", ExportWritten);
  return { ...written, notes: reply.lines.filter((l) => l && !l.startsWith("Next: ")) };
};

/**
 * The journal: the steps taken, and the export. These are the requests `screenplay journal` and
 * `screenplay session export` send. None is a step, and none is journaled.
 */
export const JOURNAL: ReadonlyArray<Verb> = table("journal", [
  {
    name: "entries",
    doc: "Every step taken, oldest first, and where each lands in the export.",
    params: [],
    returns: "JournalEntry[]",
    request: () => ({ path: "/journal", body: {} }),
    answer: entries,
  },
  {
    name: "drop",
    doc: "Leave these steps out of the export. Resolves to the journal after.",
    params: [p("ids", Ids)],
    returns: "JournalEntry[]",
    request: action("drop"),
    answer: entries,
  },
  {
    name: "keep",
    doc: "Export these steps though they look like a detour. Before the marks, keep means setup.",
    params: [p("ids", Ids)],
    returns: "JournalEntry[]",
    request: action("keep"),
    answer: entries,
  },
  {
    name: "setup",
    doc: "Replay these before the recording starts, unrecorded (a login, test data).",
    params: [p("ids", Ids)],
    returns: "JournalEntry[]",
    request: action("setup"),
    answer: entries,
  },
  {
    name: "clear",
    doc: "Empty the journal.",
    params: [],
    returns: "JournalEntry[]",
    request: () => ({ path: "/journal", body: { action: "clear" } }),
    answer: entries,
  },
  {
    name: "export",
    doc: "Write the scenario from the kept steps. Replays them in a fresh tab by default to prove them (a failed replay throws); pass { verify: false } for fast 1-pass export with zero replay overhead. In an existing file only the steps block is replaced, unless force. from: a scenario whose config and login to inherit.",
    params: [
      p("file", Str, true),
      p("opts", options({ name: Str, verify: Bool, from: Str, force: Bool }), true),
    ],
    returns: "Exported",
    request: (file = "demo.ts", o) => ({
      path: "/export",
      body: { file, name: o?.name, verify: o?.verify, from: o?.from, force: o?.force },
    }),
    answer: exported,
  },
]);

/** Every method a script can call, by object. */
export const API: Readonly<Record<Owner, ReadonlyArray<Verb>>> = { s: VERBS, journal: JOURNAL };

const distance = (a: string, b: string) => {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length];
};

/** The method a misspelt name most likely meant, if one is close: `clik` is click, `wait_for` waitFor. */
export function nearest(of: Owner, name: string): string | undefined {
  const plain = (n: string) => n.toLowerCase().replace(/[-_]/g, "");
  const scored = API[of]
    .map((v) => ({ name: v.name, d: distance(plain(name), plain(v.name)) }))
    .sort((a, b) => a.d - b.d);
  const best = scored[0];
  return best && best.d <= Math.max(2, Math.floor(name.length / 3)) ? best.name : undefined;
}

/** The fields of an element, as the interface writes them. Keyed by the wire schema, so neither can gain a field alone. */
const ELEMENT_FIELDS: {
  readonly [K in keyof PageElement]-?: { readonly ts: string; readonly doc?: string };
} = {
  number: {
    ts: "number",
    doc: "The number on the view. It changes from view to view; pass the element itself to a step instead.",
  },
  role: { ts: "string" },
  name: { ts: "string", doc: "The accessible name." },
  region: {
    ts: "string",
    doc: 'Where it sits, as the view groups it: `nav "Project"`, "main", `dialog "Create"`, "page".',
  },
  box: {
    ts: "{ x: number; y: number; width: number; height: number }",
    doc: "In viewport pixels.",
  },
  disabled: { ts: "boolean" },
  value: { ts: "string", doc: "A field's value or a select's choice, cut to 30 characters." },
  checked: { ts: 'boolean | "mixed"' },
  expanded: { ts: "boolean" },
  selected: { ts: "boolean" },
  pressed: { ts: "boolean" },
  current: { ts: "boolean", doc: "aria-current: the page or tab you are on." },
  href: { ts: "string", doc: "Where a link goes." },
  covered: { ts: "string", doc: "What sits on top of it and would take a click." },
  offscreen: {
    ts: '"above" | "below" | "left" | "right"',
    doc: "Scrolled out of view; scrollTo(element) brings it back.",
  },
  options: { ts: "number", doc: "How many options a native select has. value is the one chosen." },
  upload: {
    ts: "boolean",
    doc: "A file input, or the control that shows for one: s.upload(element, file) takes it.",
  },
};
const OPTIONAL_FIELDS = new Set(
  Object.entries(PageElement.fields)
    .filter(([, f]) => f.ast.context?.isOptional)
    .map(([k]) => k),
);

function elementInterface(): string[] {
  const fields = Object.entries(ELEMENT_FIELDS).map(
    ([k, f]) =>
      `${f.doc ? `  /** ${f.doc} */\n` : ""}  ${k}${OPTIONAL_FIELDS.has(k) ? "?" : ""}: ${f.ts};`,
  );
  return [
    "/** One numbered element of the page, as s.look(), s.find() and s.findAll() return it. State fields are there when the page says. */",
    "interface PageElement {",
    ...fields,
    "}",
  ];
}

const methodsOf = (verbs: ReadonlyArray<Verb>) =>
  verbs.map((v) => `  /** ${v.doc} */\n  ${signature(v)}: Promise<${v.returns ?? "string"}>;`);

/** The interface of `s`, `journal` and `state`, as the tool description shows it. */
export function apiInterface(): string {
  return [
    '/** A PageElement from s.find() or s.look(), a number from the latest view ("12"), plain words ("new project"), role:name ("button:Create"), text=…, css=…, "x,y", or a target as a scenario writes it. */',
    "type Target = string | number | PageElement | IdTarget | RoleTarget | TextTarget;",
    "/** A native app developer id (macOS AXIdentifier or Windows AutomationId). */",
    IdTarget.declares,
    "/** As in a scenario, and journaled as written. The name is a string: the element with exactly that name, or else one whose name contains it, in any case. For a RegExp, pass the element s.find(role, /…/) returns. */",
    RoleTarget.declares,
    "/** Text on the page, as in a scenario, and journaled as written. */",
    TextTarget.declares,
    ...elementInterface(),
    "/** The page as s.look() returns it. `text` is the numbered view; printing the Look prints it. */",
    "interface Look { url: string; title: string; dialog?: string; elements: PageElement[]; text: string }",
    "/** role and nth pick among plain-word matches. settle: false skips waiting for DOM settle after the step. */",
    Pick.declares,
    "/** region: only that region of the view. within: only the elements inside this one (the buttons of a row). */",
    Within.declares,
    "/** A value or a label; or by label, by value, or by place from 0. */",
    Option.declares,
    "/** Each step resolves to what it reported. look, find and findAll only read the page. */",
    "interface S {",
    ...methodsOf(VERBS),
    "}",
    "/** A journaled step: its id (the #N of its line), its scenario line, and where the export puts it. group: for a step inside s.lapse or s.trim, the id of the step that opened it. */",
    `interface JournalEntry { id: number; code: string; lands: ${JOURNAL_LANDS.map((l) => JSON.stringify(l)).join(" | ")}; group?: number }`,
    "/** The file written, its setup and recorded step counts, whether the replay proved it, and what the export said. */",
    "interface Exported { file: string; setup: number; steps: number; verified: boolean; notes: string[] }",
    "/** The journal and its export. These calls are not steps and are not journaled. */",
    "interface Journal {",
    ...methodsOf(JOURNAL),
    "}",
    "declare const s: S;",
    "declare const journal: Journal;",
    "/** Plain data kept for the next run, until screenplay_stop. `screenplay run` starts each run with {}. */",
    "declare let state: Record<string, any>;",
    "declare function sleep(ms: number): Promise<void>;",
  ].join("\n");
}

/**
 * Arguments as the verb takes them, checked against the same parameter list the interface is
 * written from. Returns the request to send, or why the call is wrong.
 */
export function requestFor(verb: Verb, args: unknown[]): { request: Request } | { error: string } {
  if (args.length > verb.params.length)
    return {
      error: `${verb.of}.${verb.name} takes ${verb.params.length || "no"} argument${verb.params.length === 1 ? "" : "s"}, not ${args.length}: ${verb.of}.${signature(verb)}`,
    };
  const tuple = Schema.Tuple(
    verb.params.map((x) => (x.optional ? Schema.optional(x.kind.schema) : x.kind.schema)),
  );
  const decoded = SchemaParser.decodeUnknownResult(tuple)(args);
  if (Result.isFailure(decoded)) {
    // "[1] must be string" reads better with the parameter's name.
    const why =
      meantWrong(verb, args) ??
      describeIssue(decoded.failure).text.replace(
        /^\[(\d+)\]/,
        (_, i: string) => verb.params[Number(i)]?.name ?? `argument ${i}`,
      );
    return {
      error: `${verb.of}.${verb.name} was called wrong: ${why}. It takes ${verb.of}.${signature(verb)}`,
    };
  }
  try {
    return { request: verb.request(...(decoded.success as ReadonlyArray<unknown>)) };
  } catch (e) {
    if (e instanceof Misuse)
      return {
        error: `${verb.of}.${verb.name} was called wrong: ${e.message}. It takes ${verb.of}.${signature(verb)}`,
      };
    throw e;
  }
}

/** What is wrong with an argument, checked against the one member of its union it was meant as. */
function meantWrong(verb: Verb, args: unknown[]): string | undefined {
  for (const [i, x] of verb.params.entries()) {
    const meant = x.kind.meant?.(args[i]);
    if (!meant) continue;
    const checked = SchemaParser.decodeResult(Schema.Struct({ [x.name]: meant }))({
      [x.name]: args[i],
    });
    if (Result.isFailure(checked)) return describeIssue(checked.failure).text;
  }
  return undefined;
}

const signature = (v: Verb) => {
  const params = v.params.map((x) => `${x.name}${x.optional ? "?" : ""}: ${x.kind.ts}`);
  return v.wraps
    ? `${v.name}<T>(${[...params, "steps: () => Promise<T>"].join(", ")})`
    : `${v.name}(${params.join(", ")})`;
};
