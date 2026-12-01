/**
 * Code mode: an agent sends one script instead of one tool call per step. The script runs against
 * `s`, and each `s.<verb>` is the same daemon command a `screenplay do` sends, so the journal and
 * the export cannot tell the two apart. Only what the steps report and what the script prints
 * come back, with the page at the end.
 *
 * The script runs in a `node:vm` context that holds only `s`, `console` and `sleep`. That keeps
 * it from reaching screenplay's own state by accident; it is not a security boundary. The server
 * is local, and the agent already has the user's shell.
 */
import { SourceMap } from "node:module";
import { format } from "node:util";
import vm from "node:vm";
import { Clock, Context, Effect, Layer, Predicate, Result, Schema, SchemaParser } from "effect";
import type { SessionError } from "../errors.js";
import { DoRequest, LookPage, LookRequest } from "../protocol.js";
import { answered, reaching, sessionClient, type CommandReply, type SessionInfo } from "../runner/session-store.js";
import { describeIssue } from "../schema/issue.js";
import { buildApi, requestFor, type Request, type Verb } from "./api.js";

/** Where the script's commands go: the session daemon. */
export class Rehearsal extends Context.Service<
  Rehearsal,
  {
    readonly send: (request: Request) => Effect.Effect<CommandReply, SessionError>;
  }
>()("screenplay/code-mode/Rehearsal") {
  /**
   * The daemon of a running session, through one client for the whole run. A request the
   * daemon's schema refuses is answered like a failed step, without a call.
   */
  static readonly layer = (info: SessionInfo) =>
    Layer.effect(
      Rehearsal,
      Effect.gen(function* () {
        const client = yield* sessionClient(info);
        const call = (request: Request) =>
          request.path === "/look"
            ? Effect.flatMap(Schema.decodeUnknownEffect(LookRequest)(request.body, { errors: "all" }), (req) => client.Look(req))
            : Effect.flatMap(Schema.decodeUnknownEffect(DoRequest)(request.body, { errors: "all" }), (req) => client.Do(req));
        return Rehearsal.of({
          send: (request) =>
            answered(call(request)).pipe(
              reaching(info),
              Effect.catchTag("SchemaError", (e) =>
                Effect.succeed<CommandReply>({ ok: false, lines: [`✗ The ${request.path} command is not valid: ${describeIssue(e.issue).text}.`] }),
              ),
            ),
        });
      }),
    );
}

export const DEFAULT_TIMEOUT_MS = 120_000;

/** How long the closing view may take. A step left running by a timeout holds the daemon's queue. */
const VIEW_TIMEOUT_MS = 15_000;

/** The name the script runs under, which is how its frames are found in a stack. */
const FILE = "screenplay-run.ts";

/** A statement of the script: its line in what the agent sent, and its text. */
interface Site {
  readonly line: number;
  readonly text: string;
}

type Outcome =
  | { readonly _tag: "Done"; readonly value: unknown }
  | { readonly _tag: "Failed"; readonly site?: Site; readonly detail: string[] }
  | { readonly _tag: "Unparsable"; readonly detail: string[] }
  | { readonly _tag: "TimedOut" };

/**
 * Run a script against the session and report it: one line per step, what the script printed,
 * the time it took, then the numbered view of the page. The reply has the shape of a daemon
 * reply, so it prints and travels the same way.
 */
export const runCode = Effect.fn("CodeMode.runCode")(function* (code: string, options: { readonly timeoutMs?: number } = {}) {
  const rehearsal = yield* Rehearsal;
  const budget = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const started = yield* Clock.currentTimeMillis;
  const lines: string[] = [];
  let steps = 0;
  let failedSteps = 0;
  // Once the run is over, a script still going (past its budget) acts no further.
  let over = false;
  let inFlight: Site | undefined;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const stepFailures = new WeakMap<object, { site?: Site; detail: string[] }>();
  let siteOf: (stack: string | undefined) => Site | undefined = () => undefined;

  const stop = () => {
    over = true;
    for (const t of timers) clearTimeout(t);
    timers.clear();
  };
  const overError = (what: string) => new Error(`The run is over (it went past its ${budget / 1000}s budget), so ${what} did not run.`);

  const invoke = async (verb: Verb, args: unknown[]): Promise<unknown> => {
    const site = siteOf(new Error().stack);
    if (over) throw overError(`s.${verb.name}`);
    const checked = requestFor(verb, args);
    if ("error" in checked) throw new TypeError(checked.error);
    inFlight = site;
    const reply = await Effect.runPromise(rehearsal.send(checked.request));
    inFlight = undefined;
    const text = reply.lines.filter((l) => l && !l.startsWith("view: ")).join("\n");
    if (verb.read) return verb.read(pageOf(reply, verb), text, ...args);
    steps++;
    lines.push(compact(reply));
    if (reply.ok) return text;
    failedSteps++;
    const error = new Error(text);
    stepFailures.set(error, { site, detail: reply.lines.slice(1).filter((l) => l && !l.startsWith("view: ")) });
    throw error;
  };

  const print = (...args: unknown[]) => {
    lines.push(...format(...args).split("\n"));
  };
  const context = vm.createContext({
    s: buildApi(invoke),
    console: Object.freeze({ log: print, info: print, warn: print, error: print, debug: print }),
    sleep: (ms: unknown) =>
      new Promise<void>((done, fail) => {
        if (over) return fail(overError("sleep"));
        if (typeof ms !== "number" || !Number.isFinite(ms)) return fail(new TypeError(`sleep takes milliseconds as a number, not ${format(ms)}.`));
        const t = setTimeout(() => {
          timers.delete(t);
          done();
        }, ms);
        timers.add(t);
      }),
  });

  const run = Effect.gen(function* () {
    const compiled = yield* Effect.result(Effect.tryPromise({ try: () => compile(code), catch: (e) => e }));
    if (Result.isFailure(compiled)) return unparsable(compiled.failure);
    siteOf = sites(code, compiled.success.map);
    const script = new vm.Script(compiled.success.code, { filename: FILE });
    const ran = yield* Effect.result(
      // The vm timeout covers a loop that never awaits; the budget below covers everything else.
      Effect.tryPromise({ try: () => script.runInContext(context, { timeout: budget }) as Promise<unknown>, catch: (e) => e }),
    );
    if (Result.isSuccess(ran)) return { _tag: "Done", value: ran.success } satisfies Outcome;
    const error = ran.failure;
    const step = Predicate.isObject(error) ? stepFailures.get(error) : undefined;
    if (step) return { _tag: "Failed", ...step } satisfies Outcome;
    const stack = error instanceof Error || (Predicate.isObject(error) && "stack" in error) ? String((error as Error).stack) : undefined;
    return { _tag: "Failed", site: siteOf(stack), detail: [describe(error)] } satisfies Outcome;
  });

  const outcome: Outcome = yield* run.pipe(
    Effect.timeoutOrElse({ duration: budget, orElse: () => Effect.succeed<Outcome>({ _tag: "TimedOut" }) }),
    Effect.ensuring(Effect.sync(stop)),
  );

  const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
  const ran = steps - failedSteps;
  const ranLine = `${ran} step${ran === 1 ? "" : "s"}`;
  const stay = ran === 1 ? "it stays" : "they stay";
  switch (outcome._tag) {
    case "Done":
      if (outcome.value !== undefined) lines.push(`returned ${format(outcome.value)}`);
      lines.push(`ran ${ranLine} in ${seconds.toFixed(1)}s`);
      break;
    case "Unparsable":
      lines.push(...outcome.detail);
      return { ok: false, lines } satisfies CommandReply;
    case "Failed":
      lines.push(`✗ stopped ${at(outcome.site)}`, ...outcome.detail.map((l) => (l.startsWith("  ") ? l : `  ${l}`)));
      lines.push(`${ranLine} ran before it, in ${seconds.toFixed(1)}s, and ${stay} in the journal. Fix that line and send the rest, not the whole script again.`);
      break;
    case "TimedOut":
      lines.push(`✗ the run went past its ${budget / 1000}s budget and was stopped ${at(inFlight)}`);
      lines.push(
        `${ranLine} ran, and ${stay} in the journal.${inFlight ? " The step that was running finishes in the browser and is journaled too." : ""} Raise timeout if the app is that slow.`,
      );
      break;
  }

  const view = yield* rehearsal.send({ path: "/look", body: {} }).pipe(
    Effect.timeoutOrElse({
      duration: VIEW_TIMEOUT_MS,
      orElse: () => Effect.succeed<CommandReply>({ ok: false, lines: [`no view: the session did not answer within ${VIEW_TIMEOUT_MS / 1000}s (still finishing the last step?)`] }),
    }),
    // The script's result stands without the view; say why it is missing.
    Effect.catchTag("SessionError", (e) => Effect.succeed<CommandReply>({ ok: false, lines: [`no view: ${e.message}`] })),
  );
  lines.push(...view.lines);
  return { ok: outcome._tag === "Done", lines, view: view.view } satisfies CommandReply;
});

/**
 * The page data of a look's reply. The reply arrives typed as the lines every command has, so the
 * page is checked against its schema here. A look that failed, or a session too old to send the
 * page, throws in the script like a failed step.
 */
function pageOf(reply: CommandReply, verb: Verb): LookPage {
  if (!reply.ok) throw new Error(reply.lines.join("\n"));
  const raw = (reply as { page?: unknown }).page;
  if (raw === undefined)
    throw new Error(`s.${verb.name} got no page data from the session, which a session started by an older screenplay does not send. Run \`screenplay session stop\` and start it again.`);
  const page = SchemaParser.decodeUnknownResult(LookPage)(raw);
  if (Result.isFailure(page)) throw new Error(`s.${verb.name} got page data it cannot read: ${describeIssue(page.failure).text}.`);
  return page.success;
}

/** The script as the body of an async function, types stripped. The wrapper is one line, so line n of the script is line n + 1 here. */
async function compile(code: string): Promise<{ code: string; map: string }> {
  const { transform } = await import("esbuild");
  return transform(`(async () => {\n${code}\n})()`, { loader: "ts", sourcemap: "external", sourcefile: FILE, target: "node22" });
}

/** Find the script's own frame in a stack and map it back to the line the agent wrote. */
function sites(code: string, map: string): (stack: string | undefined) => Site | undefined {
  const source = new SourceMap(JSON.parse(map));
  const lines = code.split("\n");
  const frame = new RegExp(`${FILE.replace(/\./g, "\\.")}:(\\d+):(\\d+)`);
  return (stack) => {
    const m = stack ? frame.exec(stack) : null;
    if (!m) return undefined;
    const origin = source.findOrigin(Number(m[1]), Number(m[2]));
    const line = ("lineNumber" in origin ? origin.lineNumber : Number(m[1])) - 1;
    if (line < 1 || line > lines.length) return undefined;
    return { line, text: lines[line - 1].trim() };
  };
}

const at = (site: Site | undefined) => (site ? `at line ${site.line}: ${site.text}` : "");

function unparsable(error: unknown): Outcome {
  const first = Predicate.isObject(error) && Array.isArray((error as { errors?: unknown }).errors) ? (error as { errors: EsbuildMessage[] }).errors[0] : undefined;
  if (!first?.location) return { _tag: "Unparsable", detail: [`✗ the code did not compile: ${describe(error)}`] };
  return {
    _tag: "Unparsable",
    detail: [`✗ the code does not parse at line ${first.location.line - 1}: ${first.text}`, `  ${first.location.lineText.trim()}`, "Nothing ran."],
  };
}

interface EsbuildMessage {
  readonly text: string;
  readonly location: { readonly line: number; readonly lineText: string } | null;
}

const describe = (error: unknown) => (error instanceof Error ? error.message : Predicate.isObject(error) && "message" in error ? String(error.message) : format(error));

/** What a step changed, kept to one line: the step, then the changes the daemon listed. */
const CHANGE = /^(\+ |- |~ |url:|dialog|alert:|headings\+:|new page:|no visible change|met after|the page was still changing|! )/;
const NOTE = /^\s+(warning:|camera:)/;

export function compact(reply: CommandReply, max = 4): string {
  const [head = "", ...rest] = reply.lines.filter(Boolean);
  // A failed step's detail goes under the line it stopped at.
  if (!reply.ok) return head;
  const changes = rest.filter((l) => CHANGE.test(l) || NOTE.test(l)).map((l) => l.trim());
  if (!changes.length) return head;
  const shown = changes.slice(0, max).join("; ");
  return `${head}  → ${shown}${changes.length > max ? `; … ${changes.length - max} more` : ""}`;
}
