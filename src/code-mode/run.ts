/**
 * Code mode: an agent sends one script instead of one tool call per step. The script runs against
 * `s`, and each `s.<verb>` is the same daemon command a `screenplay do` sends, so the journal and
 * the export cannot tell the two apart. Only what the steps report and what the script prints
 * come back, with the page at the end.
 *
 * The script runs in a thread of its own (see worker.ts), so the run's budget, a signal, or the
 * MCP server's other calls never wait on it: when the run is over the thread is stopped,
 * wherever the script is. The script's calls come back here, where they are checked and sent to
 * the daemon.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { format, inspect } from "node:util";
import { Worker as NodeWorker } from "node:worker_threads";
import { Cause, Clock, Context, Deferred, Effect, Layer, Option, Predicate, Result, Schema, SchemaParser } from "effect";
import * as Worker from "effect/workers/Worker";
import { isWorkerError } from "effect/workers/WorkerError";
import { UsageError, messageOf, type SessionError } from "../errors.js";
import { distFile, fromSource, packageRoot } from "../paths.js";
import { DoRequest, LookPage, LookRequest } from "../protocol.js";
import { answered, reaching, sessionClient, type CommandReply, type SessionInfo } from "../runner/session-store.js";
import { describeIssue } from "../schema/issue.js";
import { requestFor, VERBS, type Request, type Verb } from "./api.js";
import type { Failure, FromScript, ScriptInit, Site, ToScript } from "./worker.js";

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

/** The longest budget a run can have: the most a timer waits, about 24.8 days. */
export const MAX_TIMEOUT_MS = 2 ** 31 - 1;

const Budget = Schema.Number.check(Schema.makeFilter((ms: number) => Number.isInteger(ms) && ms >= 1 && ms <= MAX_TIMEOUT_MS));
const BudgetInput = Schema.Union([Budget, Schema.NumberFromString.pipe(Schema.decodeTo(Budget))]);

/**
 * A run's budget as the CLI's `--timeout` (text) or the MCP tool's `timeout` (a number) gives
 * it, checked here for both: whole milliseconds, at least 1, and no more than a timer takes.
 * `flag` names it in the error.
 */
export const runBudget = Effect.fnUntraced(function* (input: string | number | undefined, flag: string): Effect.fn.Return<number, UsageError> {
  if (input === undefined) return DEFAULT_TIMEOUT_MS;
  const ms = Schema.decodeUnknownOption(BudgetInput)(input);
  if (Option.isSome(ms)) return ms.value;
  return yield* new UsageError({ message: `${flag} takes a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}, not ${JSON.stringify(input)}.` });
});

/** How long the closing view may take. A step left running by a timeout holds the daemon's queue. */
const VIEW_TIMEOUT_MS = 15_000;

/** How long a script that ran out of budget has to say it is only waiting. One that cannot is running its own code. */
const PING_MS = 250;

type Outcome =
  | { readonly _tag: "Done"; readonly returned?: string }
  /** Something failed: the script stopped there (awaited), or it failed where the script did not wait for it. */
  | { readonly _tag: "Failed"; readonly failure: Failure; readonly awaited: boolean; readonly also: ReadonlyArray<Failure> }
  | { readonly _tag: "Unparsable"; readonly detail: string[] }
  /** Out of budget, while a step ran, while the script slept, ran its own code, or waited on something else. */
  | { readonly _tag: "TimedOut"; readonly doing: "step" | "sleep" | "code" | "waiting"; readonly at?: Site };

type Call = Extract<FromScript, { readonly _tag: "Call" }>;

/**
 * Run a script against the session and report it: one line per step, what the script printed,
 * the time it took, then the numbered view of the page. The reply has the shape of a daemon
 * reply, so it prints and travels the same way.
 */
export const runCode = Effect.fn("CodeMode.runCode")(function* (code: string, options: { readonly timeoutMs?: number } = {}) {
  const rehearsal = yield* Rehearsal;
  const platform = yield* Worker.WorkerPlatform;
  const budget = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const started = yield* Clock.currentTimeMillis;
  const lines: string[] = [];
  let steps = 0;
  let failedSteps = 0;
  // Once the run has its outcome, what the script or a late step says is no longer part of it.
  let over = false;
  /** The steps sent to the daemon and not answered yet, and where the script called each. */
  const running = new Map<number, Site | undefined>();

  const run = Effect.gen(function* () {
    const compiled = yield* Effect.result(Effect.tryPromise({ try: () => compile(code), catch: (e) => e }));
    if (Result.isFailure(compiled)) return unparsable(compiled.failure, code);
    const init: ScriptInit = { code: compiled.success.code, map: compiled.success.map, file: FILE, source: code, verbs: VERBS.map((v) => v.name) };
    let thread: NodeWorker | undefined;
    const worker = yield* platform.spawn<FromScript, ToScript>(0).pipe(Effect.provideService(Worker.Spawner, () => (thread = spawnScript(init))));
    const ended = yield* Deferred.make<Outcome>();
    const pong = yield* Deferred.make<Site | undefined>();
    const answer = (m: ToScript) =>
      // A thread that has stopped has no one left to answer.
      worker.send(m).pipe(Effect.catchTag("WorkerError", () => Effect.void));

    /** The answer to a step once the daemon replied, or nothing when the run has reported without it. */
    const replied = (verb: Verb, m: Call, reply: CommandReply): ToScript | undefined => {
      running.delete(m.id);
      // The run has reported; a step that finishes this late is in the journal, not in this reply.
      if (over) return undefined;
      const text = reply.lines.filter((l) => l && !l.startsWith("view: ")).join("\n");
      if (verb.read) {
        try {
          const value = verb.read(pageOf(reply, verb), text, ...m.args);
          // A Look prints as its view, which does not survive the trip to the script's thread.
          const printsAs = Predicate.isObject(value) && Object.hasOwn(value, inspect.custom) ? String(value) : undefined;
          return { _tag: "Answer", id: m.id, value, printsAs };
        } catch (e) {
          return { _tag: "Refusal", id: m.id, message: messageOf(e), detail: [messageOf(e)], wrongCall: false };
        }
      }
      steps++;
      lines.push(compact(reply));
      if (reply.ok) return { _tag: "Answer", id: m.id, value: text };
      failedSteps++;
      return { _tag: "Refusal", id: m.id, message: text, detail: reply.lines.slice(1).filter((l) => l && !l.startsWith("view: ")), wrongCall: false };
    };

    const call = (m: Call): Effect.Effect<unknown> => {
      const verb = VERBS.find((v) => v.name === m.verb)!;
      const checked = requestFor(verb, [...m.args]);
      if ("error" in checked) return answer({ _tag: "Refusal", id: m.id, message: checked.error, detail: [checked.error], wrongCall: true });
      running.set(m.id, m.site);
      return rehearsal.send(checked.request).pipe(
        Effect.map((reply) => replied(verb, m, reply)),
        // The session did not answer: to the script, this call failed, at its line.
        Effect.catchTag("SessionError", (e) => {
          running.delete(m.id);
          return Effect.succeed<ToScript>({ _tag: "Refusal", id: m.id, message: e.message, detail: [e.message], wrongCall: false });
        }),
        Effect.flatMap((a) => (a ? answer(a) : Effect.void)),
        // Not bound to the run: a step the budget cuts short still finishes in the browser and is
        // journaled, as the same `screenplay do` would be.
        Effect.forkDetach,
      );
    };

    yield* worker
      .run((m) => {
        switch (m._tag) {
          case "Print":
            return Effect.sync(() => void (over || lines.push(...m.text.replace(/\n$/, "").split("\n"))));
          case "Call":
            return over ? Effect.void : Effect.suspend(() => call(m));
          case "Pong":
            return Deferred.succeed(pong, m.sleeping);
          case "End":
            over = true;
            return Deferred.succeed(ended, ending(m));
        }
      })
      .pipe(
        // The thread died under the script (out of memory, say), which the script could not report
        // itself. A crash reports the error it threw.
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.void;
          const e = Cause.squash(cause);
          const why = isWorkerError(e) && e.reason.cause !== undefined ? e.reason.cause : e;
          return Deferred.succeed(ended, { _tag: "Failed", failure: { detail: [`The script's thread stopped: ${messageOf(why)}`] }, awaited: true, also: [] });
        }),
        Effect.forkScoped,
      );
    // However the run ends, the script stops where it is. A thread busy in a loop never reads a
    // request to close, so it is ended outright; nothing in it needs saving.
    yield* Effect.addFinalizer(() => Effect.promise(async () => void (await thread?.terminate())));

    return yield* Deferred.await(ended).pipe(
      Effect.timeoutOrElse({
        duration: budget,
        orElse: () =>
          Effect.gen(function* () {
            over = true;
            if (running.size) return { _tag: "TimedOut", doing: "step", at: [...running.values()].at(-1) } satisfies Outcome;
            // No step was running. A script that answers was only waiting; one that cannot is busy in its own code.
            yield* answer({ _tag: "Ping" });
            const reply = yield* Deferred.await(pong).pipe(Effect.timeoutOption(PING_MS));
            if (Option.isNone(reply)) return { _tag: "TimedOut", doing: "code" } satisfies Outcome;
            return (reply.value ? { _tag: "TimedOut", doing: "sleep", at: reply.value } : { _tag: "TimedOut", doing: "waiting" }) satisfies Outcome;
          }),
      }),
    );
  }).pipe(Effect.scoped);

  const outcome: Outcome = yield* run;
  over = true;

  const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
  const ran = steps - failedSteps;
  const ranLine = `${ran} step${ran === 1 ? "" : "s"}`;
  const stay = ran === 1 ? "it stays" : "they stay";
  const indent = (l: string) => (l.startsWith("  ") ? l : `  ${l}`);
  switch (outcome._tag) {
    case "Done":
      if (outcome.returned !== undefined) lines.push(`returned ${outcome.returned}`);
      lines.push(`ran ${ranLine} in ${seconds.toFixed(1)}s`);
      break;
    case "Unparsable":
      lines.push(...outcome.detail);
      return { ok: false, lines } satisfies CommandReply;
    case "Failed": {
      const { failure, awaited, also } = outcome;
      const site = failure.site;
      lines.push(
        awaited ? `✗ stopped${at(site)}` : site ? `✗ failed at line ${site.line}, which the script did not await: ${site.text}` : "✗ failed in something the script did not await",
        ...failure.detail.map(indent),
      );
      // Others the script did not await failed too: each in a line, then its first.
      for (const f of also.slice(0, 3)) lines.push(`✗ also failed${f.site ? ` at line ${f.site.line}` : ""}, not awaited${f.site ? `: ${f.site.text}` : ""}`, ...f.detail.slice(0, 1).map(indent));
      if (also.length > 3) lines.push(`✗ and ${also.length - 3} more the script did not await`);
      lines.push(
        awaited
          ? `${ranLine} ran before it, in ${seconds.toFixed(1)}s, and ${stay} in the journal. Fix that line and send the rest, not the whole script again.`
          : `${ranLine} ran, in ${seconds.toFixed(1)}s, and ${stay} in the journal. Fix that line, and await it, so that a failure stops the script where it happens.`,
      );
      break;
    }
    case "TimedOut": {
      const head = `✗ the run went past its ${budget / 1000}s budget and was stopped`;
      switch (outcome.doing) {
        case "step":
          lines.push(`${head}${at(outcome.at)}`);
          lines.push(`${ranLine} ran, and ${stay} in the journal. The step that was running finishes in the browser and is journaled too. Raise timeout if the app is that slow.`);
          break;
        case "sleep":
          lines.push(`${head}${at(outcome.at)}`, `${ranLine} ran, and ${stay} in the journal. Raise timeout if the script needs that long.`);
          break;
        case "code":
          lines.push(`${head} while the script ran its own code, not a step: a loop that never ends?`, `${ranLine} ran, and ${stay} in the journal.`);
          break;
        case "waiting":
          lines.push(`${head} while the script waited on something that is not a step: a promise that never settles?`, `${ranLine} ran, and ${stay} in the journal.`);
          break;
      }
      break;
    }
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

/** How the script's thread said it was done, as the run's outcome. */
function ending(end: Extract<FromScript, { readonly _tag: "End" }>): Outcome {
  if (end.failure) return { _tag: "Failed", failure: end.failure, awaited: true, also: end.unawaited };
  const [first, ...also] = end.unawaited;
  if (first) return { _tag: "Failed", failure: first, awaited: false, also };
  return { _tag: "Done", returned: end.returned };
}

/**
 * The thread a script runs in. Built, it is the script next to this file. Run from source
 * through tsx (the tests), the thread registers tsx itself first: a worker does not inherit the
 * loader.
 */
function spawnScript(init: ScriptInit): NodeWorker {
  if (!fromSource) return new NodeWorker(distFile("code-mode/worker.js"), { workerData: init });
  const target = pathToFileURL(join(packageRoot, "src/code-mode/worker.ts")).href;
  const boot = `import("tsx/esm/api").then((m) => { m.register(); return import(${JSON.stringify(target)}); });`;
  return new NodeWorker(boot, { eval: true, workerData: init });
}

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

/** The name the script runs under, which is how its frames are found in a stack. */
const FILE = "screenplay-run.ts";

/** The script as the body of an async function, types stripped. The wrapper is one line, so line n of the script is line n + 1 here. */
async function compile(code: string): Promise<{ code: string; map: string }> {
  const { transform } = await import("esbuild");
  return transform(`(async () => {\n${code}\n})()`, { loader: "ts", sourcemap: "external", sourcefile: FILE, target: "node22" });
}

const at = (site: Site | undefined) => (site ? ` at line ${site.line}: ${site.text}` : "");

/** What esbuild says when the script ends with something open: it read on into the wrapper's `})()`. */
const OPEN: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Unexpected "\)"$/, "{"],
  [/^Expected "\)" but found "\}"$/, "("],
  [/^Expected "\]" but found "\}"$/, "["],
];

function unparsable(error: unknown, code: string): Outcome {
  const first = Predicate.isObject(error) && Array.isArray((error as { errors?: unknown }).errors) ? (error as { errors: EsbuildMessage[] }).errors[0] : undefined;
  if (!first?.location) return { _tag: "Unparsable", detail: [`✗ the code did not compile: ${describe(error)}`] };
  const lines = code.split("\n");
  const line = first.location.line - 1;
  if (line <= lines.length)
    return { _tag: "Unparsable", detail: [`✗ the code does not parse at line ${line}: ${first.text}`, `  ${first.location.lineText.trim()}`, "Nothing ran."] };
  // Past the script's end, in the wrapper: say so at the script's last line, in its words.
  let last = lines.length;
  while (last > 1 && !lines[last - 1].trim()) last--;
  const open = OPEN.find(([text]) => text.test(first.text))?.[1];
  const what = open ? `it ends before a ${open} is closed` : first.text;
  return { _tag: "Unparsable", detail: [`✗ the code does not parse at line ${last}, its last: ${what}`, `  ${lines[last - 1].trim()}`, "Nothing ran."] };
}

interface EsbuildMessage {
  readonly text: string;
  readonly location: { readonly line: number; readonly lineText: string } | null;
}

const describe = (error: unknown) => (Predicate.isError(error) ? error.message : Predicate.isObject(error) && "message" in error ? String(error.message) : format(error));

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
