/**
 * Code mode: an agent sends one script instead of one tool call per step. The script runs against
 * `s`, and each `s.<verb>` is the same daemon command a `screenplay do` sends, so the journal and
 * the export cannot tell the two apart. `journal.<method>` sends what `screenplay journal` and
 * `screenplay session export` send. Only what the steps report and what the script prints and
 * returns come back, with the page at the end: as text, and as the same report in fields.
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
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Layer,
  Option,
  Predicate,
  Result,
  Schema,
} from "effect";
import * as Worker from "effect/workers/Worker";
import { isWorkerError } from "effect/workers/WorkerError";
import { UsageError, messageOf, type SessionError } from "../errors.js";
import { distFile, fromSource, packageRoot } from "../paths.js";
import { exportRequest } from "../package-import.js";
import { DoRequest, JournalRequest, LookRequest } from "../protocol.js";
import {
  answered,
  reaching,
  sessionClient,
  type CommandReply,
  type SessionInfo,
} from "../runner/session-store.js";
import { describeIssue } from "../schema/issue.js";
import { API, END_GROUP, nearest, requestFor, type Owner, type Request, type Verb } from "./api.js";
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
        const call = (request: Request) => {
          // The body holds what the script passed, whatever its types say, so it is decoded as unknown:
          // each request checks it whole. Record<string, unknown> only looks like a request's encoded
          // form because every key of some requests is optional.
          const body = <S extends Schema.Decoder<unknown>>(schema: S) =>
            // @effect-diagnostics-next-line preferTypedSchemaDecoder:off
            Schema.decodeUnknownEffect(schema)(request.body, { errors: "all" });
          switch (request.path) {
            case "/look":
              return Effect.flatMap(body(LookRequest), (req) => client.Look(req));
            case "/journal":
              return Effect.flatMap(body(JournalRequest), (req) => client.Journal(req));
            case "/export":
              return Effect.flatMap(body(ExportOptions), (o) => client.Export(exportRequest(o)));
            case "/do":
              return Effect.flatMap(body(DoRequest), (req) => client.Do(req));
          }
        };
        return Rehearsal.of({
          send: (request) =>
            answered(call(request)).pipe(
              reaching(info),
              Effect.catchTag("SchemaError", (e) =>
                Effect.succeed<CommandReply>({
                  ok: false,
                  lines: [
                    `✗ The ${request.path} command is not valid: ${describeIssue(e.issue).text}.`,
                  ],
                }),
              ),
            ),
        });
      }),
    );
}

/** What a script's `journal.export()` sends, before the paths are resolved and the import is chosen. */
const ExportOptions = Schema.Struct({
  file: Schema.String,
  name: Schema.optional(Schema.String),
  from: Schema.optional(Schema.String),
  verify: Schema.optional(Schema.Boolean),
  force: Schema.optional(Schema.Boolean),
});

export const DEFAULT_TIMEOUT_MS = 120_000;

/** The longest budget a run can have: the most a timer waits, about 24.8 days. */
export const MAX_TIMEOUT_MS = 2 ** 31 - 1;

const Budget = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_TIMEOUT_MS }));
const BudgetInput = Schema.Union([Budget, Schema.FiniteFromString.pipe(Schema.decodeTo(Budget))]);

/**
 * A run's budget as the CLI's `--timeout` (text) or the MCP tool's `timeout` (a number) gives
 * it, checked here for both: whole milliseconds, at least 1, and no more than a timer takes.
 * `flag` names it in the error.
 */
export const runBudget = Effect.fnUntraced(function* (
  input: string | number | undefined,
  flag: string,
): Effect.fn.Return<number, UsageError> {
  if (input === undefined) return DEFAULT_TIMEOUT_MS;
  const ms = Schema.decodeOption(BudgetInput)(input);
  if (Option.isSome(ms)) return ms.value;
  return yield* new UsageError({
    message: `${flag} takes a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}, not ${JSON.stringify(input)}.`,
  });
});

/** How long the closing view may take. A step left running by a timeout holds the daemon's queue. */
const VIEW_TIMEOUT_MS = 15_000;

/** How long a script that ran out of budget has to say it is only waiting. One that cannot is running its own code. */
const PING_MS = 250;

/**
 * How long the script's thread has to start. The budget is the script's own, so it counts from
 * when the script starts: from source the thread boots tsx first, which on a busy machine can take
 * longer than a short budget, and the script had not run a line by then.
 */
const START_MS = 15_000;

type Outcome =
  | { readonly _tag: "Done"; readonly returned?: string; readonly json?: unknown }
  /** Something failed: the script stopped there (awaited), or it failed where the script did not wait for it. */
  | {
      readonly _tag: "Failed";
      readonly failure: Failure;
      readonly awaited: boolean;
      readonly also: ReadonlyArray<Failure>;
    }
  /** Refused before it ran: code that does not parse, or a name the API does not have. */
  | { readonly _tag: "NotRun"; readonly detail: string[]; readonly line?: number }
  /** Out of budget, while a step ran, while the script slept, ran its own code, or waited on something else; or its thread never started. */
  | {
      readonly _tag: "TimedOut";
      readonly doing: "step" | "sleep" | "code" | "waiting" | "start";
      readonly at?: Site;
    };

type Call = Extract<FromScript, { readonly _tag: "Call" }>;
type End = Extract<FromScript, { readonly _tag: "End" }>;

/** One step of a run, as the report lists it. */
export interface StepReport {
  /** Its place among this run's steps, from 1. */
  readonly n: number;
  /** Its journal id, the #N that `journal.drop` and the rest take. */
  readonly id?: number;
  /** The scenario line it was journaled as, or the script's statement when it never reached the journal. */
  readonly call: string;
  /** The line of the script that made it. */
  readonly line?: number;
  readonly ok: boolean;
  /** What it changed on the page, a line each, as the text lists them. */
  readonly changed: ReadonlyArray<string>;
}

/** A run, in fields: what the text says, for a client that reads data. */
export interface RunReport {
  readonly ok: boolean;
  readonly steps: ReadonlyArray<StepReport>;
  /** What the script printed, a line each. */
  readonly output: ReadonlyArray<string>;
  /** What the script returned, as JSON. A value past the cap is its JSON text, cut. */
  readonly returned?: unknown;
  readonly error?: { readonly line?: number; readonly message: string };
  /** The page at the end. */
  readonly view?: { readonly url: string; readonly title: string };
  /** Set when the reply was cut to fit the cap. */
  readonly truncated?: true;
}

/** A run's reply: the text and screenshot as a daemon reply has them, the same in fields, and the script's state after it. */
export interface CodeRun extends CommandReply {
  readonly report: RunReport;
  readonly state: unknown;
}

/** About how much text a reply may carry: what a script prints and returns is cut to fit. */
export const REPLY_CAP = 24_000;
export const TRUNCATED = "--- truncated: filter or summarize in the script ---";

/** What the script printed and returned gets at least this much, however long the rest is. */
const MIN_SCRIPT_TEXT = 2_000;

/**
 * A line of the reply: one the run reports, or one the script printed or returned, which is what
 * the cap cuts. `cut` marks a line cut short.
 */
interface Line {
  readonly text: string;
  readonly kind: "run" | "printed" | "returned";
  readonly cut?: true;
}

/** A line the run reports, which the cap keeps. */
const reported = (text: string): Line => ({ text, kind: "run" });

/**
 * Run a script against the session and report it: one line per step, what the script printed,
 * the time it took, then the numbered view of the page. The reply has the shape of a daemon
 * reply, so it prints and travels the same way. `state` is what the script finds on `state`;
 * the reply carries what it left there.
 */
export const runCode = Effect.fn("CodeMode.runCode")(function* (
  code: string,
  options: { readonly timeoutMs?: number; readonly state?: unknown } = {},
) {
  const rehearsal = yield* Rehearsal;
  const platform = yield* Worker.WorkerPlatform;
  const budget = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const stateBefore: unknown = options.state ?? {};
  let state = stateBefore;
  const started = yield* Clock.currentTimeMillis;
  const lines: Line[] = [];
  const steps: StepReport[] = [];
  let failedSteps = 0;
  // Once the run has its outcome, what the script or a late step says is no longer part of it.
  let over = false;
  /** The steps sent to the daemon and not answered yet, and where the script called each. */
  const running = new Map<number, Site | undefined>();
  /** What each failed step said first, by the line that called it. */
  const refusedAt = new Map<number, string>();
  /**
   * The lapses and trims this run opened and has not closed, and the ones still on their way to
   * the daemon. A run stopped inside one closes it, so a later step does not join it.
   */
  let groupsOpen = 0;
  const groupsSent = new Set<number>();

  /** The script is done: what it left on `state` is kept, unless it cannot be. */
  const ended = (end: End): Outcome => {
    if (end.unsaved !== undefined)
      lines.push(
        reported(
          `note: state was not kept for the next run, which keeps plain data only: ${end.unsaved}`,
        ),
      );
    else state = end.state;
    return ending(end);
  };

  const script = Effect.gen(function* () {
    const compiled = yield* Effect.result(
      Effect.tryPromise({
        try: () => compile(code),
        catch: (cause) => new CompileFailed({ cause }),
      }),
    );
    if (Result.isFailure(compiled)) return unparsable(compiled.failure.cause, code);
    const unknown = yield* Effect.promise(() => unknownMembers(code));
    if (unknown.length) return refused(unknown);
    const init: ScriptInit = {
      code: compiled.success.code,
      map: compiled.success.map,
      file: FILE,
      source: code,
      methods: { s: API.s.map((v) => v.name), journal: API.journal.map((v) => v.name) },
      wraps: API.s.filter((v) => v.wraps).map((v) => v.name),
      state: stateBefore,
    };
    let thread: NodeWorker | undefined;
    const worker = yield* platform
      .spawn<FromScript, ToScript>(0)
      .pipe(Effect.provideService(Worker.Spawner, () => (thread = spawnScript(init))));
    const done = yield* Deferred.make<Outcome>();
    /** The thread is up, and the script starts. */
    const up = yield* Deferred.make<void>();
    const pong = yield* Deferred.make<Site | undefined>();
    const answer = (m: ToScript) =>
      // A thread that has stopped has no one left to answer.
      worker.send(m).pipe(Effect.catchTag("WorkerError", () => Effect.void));

    /** The answer to a call once the daemon replied, or nothing when the run has reported without it. */
    const replied = (verb: Verb, m: Call, reply: CommandReply): ToScript | undefined => {
      running.delete(m.id);
      // The run has reported; a step that finishes this late is in the journal, not in this reply.
      if (over) return undefined;
      const text = reply.lines.filter((l) => l && !l.startsWith("view: ")).join("\n");
      if (verb.answer) {
        try {
          const value = verb.answer(reply, text, ...m.args);
          // A Look prints as its view, which does not survive the trip to the script's thread.
          const printsAs =
            Predicate.isObject(value) && Object.hasOwn(value, inspect.custom)
              ? String(value)
              : undefined;
          return { _tag: "Answer", id: m.id, value, printsAs };
        } catch (e) {
          return {
            _tag: "Refusal",
            id: m.id,
            message: messageOf(e),
            detail: messageOf(e).split("\n"),
            wrongCall: false,
          };
        }
      }
      steps.push(stepReport(steps.length + 1, reply, m));
      lines.push(reported(compact(reply)));
      if (reply.ok) return { _tag: "Answer", id: m.id, value: text };
      failedSteps++;
      // A step refused before it was journaled says why in its first line, which the text already shows.
      if (m.site) refusedAt.set(m.site.line, (reply.lines.find(Boolean) ?? "").replace(/^✗ /, ""));
      return {
        _tag: "Refusal",
        id: m.id,
        message: text,
        detail: reply.lines.slice(1).filter((l) => l && !l.startsWith("view: ")),
        wrongCall: false,
      };
    };

    /** The steps of a lapse or trim are done: its group ends. Not a step, so not counted as one. */
    const close = (m: Call): Effect.Effect<unknown> =>
      rehearsal.send(END_GROUP).pipe(
        Effect.map((reply): ToScript | undefined => {
          if (reply.ok) groupsOpen--;
          if (over) return undefined;
          lines.push(reported(reply.lines.find(Boolean) ?? ""));
          const text = reply.lines.join("\n");
          return reply.ok
            ? { _tag: "Answer", id: m.id, value: text }
            : { _tag: "Refusal", id: m.id, message: text, detail: reply.lines, wrongCall: false };
        }),
        Effect.catchTag("SessionError", (e) =>
          Effect.succeed<ToScript>({
            _tag: "Refusal",
            id: m.id,
            message: e.message,
            detail: [e.message],
            wrongCall: false,
          }),
        ),
        Effect.flatMap((a) => (a ? answer(a) : Effect.void)),
        Effect.forkDetach,
      );

    const call = (m: Call): Effect.Effect<unknown> => {
      if (m.closes) return close(m);
      const verb = API[m.of].find((v) => v.name === m.verb)!;
      const checked = requestFor(verb, [...m.args]);
      if ("error" in checked)
        return answer({
          _tag: "Refusal",
          id: m.id,
          message: checked.error,
          detail: [checked.error],
          wrongCall: true,
        });
      running.set(m.id, m.site);
      if (verb.wraps) groupsSent.add(m.id);
      return rehearsal.send(checked.request).pipe(
        Effect.map((reply) => {
          if (groupsSent.delete(m.id) && reply.ok) groupsOpen++;
          return replied(verb, m, reply);
        }),
        // The session did not answer: to the script, this call failed, at its line.
        Effect.catchTag("SessionError", (e) => {
          running.delete(m.id);
          return Effect.succeed<ToScript>({
            _tag: "Refusal",
            id: m.id,
            message: e.message,
            detail: [e.message],
            wrongCall: false,
          });
        }),
        Effect.flatMap((a) => (a ? answer(a) : Effect.void)),
        // Not bound to the run: a step the budget cuts short still finishes in the browser and is
        // journaled, as the same `screenplay do` would be.
        Effect.forkDetach,
      );
    };

    yield* worker
      .run(
        (m) => {
          switch (m._tag) {
            case "Print":
              return Effect.sync(
                () =>
                  void (
                    over ||
                    lines.push(
                      ...m.text
                        .replace(/\n$/, "")
                        .split("\n")
                        .map((text): Line => ({ text, kind: "printed" })),
                    )
                  ),
              );
            case "Call":
              return over ? Effect.void : Effect.suspend(() => call(m));
            case "Pong":
              return Deferred.succeed(pong, m.sleeping);
            case "End":
              over = true;
              return Deferred.succeed(done, ended(m));
          }
        },
        { onSpawn: Deferred.succeed(up, undefined) },
      )
      .pipe(
        // The thread died under the script (out of memory, say), which the script could not report
        // itself. A crash reports the error it threw.
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.void;
          const e = Cause.squash(cause);
          const why = isWorkerError(e) && e.reason.cause !== undefined ? e.reason.cause : e;
          return Deferred.succeed(done, {
            _tag: "Failed",
            failure: { detail: [`The script's thread stopped: ${messageOf(why)}`] },
            awaited: true,
            also: [],
          });
        }),
        Effect.forkScoped,
      );
    // However the run ends, the script stops where it is. A thread busy in a loop never reads a
    // request to close, so it is ended outright; nothing in it needs saving.
    yield* Effect.addFinalizer(() => Effect.promise(async () => void (await thread?.terminate())));

    // A thread that dies as it starts has its outcome already.
    const starting = yield* Effect.raceFirst(
      Deferred.await(up),
      Effect.asVoid(Deferred.await(done)),
    ).pipe(Effect.timeoutOption(START_MS));
    if (Option.isNone(starting)) {
      over = true;
      return { _tag: "TimedOut", doing: "start" } satisfies Outcome;
    }
    return yield* Deferred.await(done).pipe(
      Effect.timeoutOrElse({
        duration: budget,
        orElse: () =>
          Effect.gen(function* () {
            over = true;
            if (running.size)
              return {
                _tag: "TimedOut",
                doing: "step",
                at: [...running.values()].at(-1),
              } satisfies Outcome;
            // No step was running. A script that answers was only waiting; one that cannot is busy in its own code.
            yield* answer({ _tag: "Ping" });
            const reply = yield* Deferred.await(pong).pipe(Effect.timeoutOption(PING_MS));
            if (Option.isNone(reply)) return { _tag: "TimedOut", doing: "code" } satisfies Outcome;
            return (
              reply.value
                ? { _tag: "TimedOut", doing: "sleep", at: reply.value }
                : { _tag: "TimedOut", doing: "waiting" }
            ) satisfies Outcome;
          }),
      }),
    );
  }).pipe(Effect.scoped);

  const outcome: Outcome = yield* script;
  over = true;
  // A run stopped inside s.lapse or s.trim leaves the group open; the next step would join it. An
  // open still on its way is closed too: the daemon takes commands in order, so it opens first.
  for (let n = groupsOpen + groupsSent.size; n > 0; n--)
    yield* rehearsal.send(END_GROUP).pipe(
      Effect.timeoutOrElse({ duration: VIEW_TIMEOUT_MS, orElse: () => Effect.void }),
      // The group stays open; the closing view below says why the session did not answer.
      Effect.catchTag("SessionError", () => Effect.void),
    );

  const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
  const ran = steps.length - failedSteps;
  const ranLine = `${ran} step${ran === 1 ? "" : "s"}`;
  const stay = ran === 1 ? "it stays" : "they stay";
  const indent = (l: string) => (l.startsWith("  ") ? l : `  ${l}`);
  /** What the run says about how it ended, after what the steps and the script said. */
  const closing: string[] = [];
  let returned: Line | undefined;
  let json: unknown;
  let error: RunReport["error"];
  switch (outcome._tag) {
    case "Done":
      if (outcome.returned !== undefined) {
        returned = { text: `returned ${outcome.returned}`, kind: "returned" };
        json = outcome.json;
      }
      closing.push(`ran ${ranLine} in ${seconds.toFixed(1)}s`);
      break;
    case "NotRun": {
      const report: RunReport = {
        ok: false,
        steps: [],
        output: [],
        error: failedAt(outcome.line, outcome.detail.join("\n")),
      };
      return {
        ok: false,
        lines: [...lines.map((l) => l.text), ...outcome.detail],
        report,
        state,
      } satisfies CodeRun;
    }
    case "Failed": {
      const { failure, awaited, also } = outcome;
      const site = failure.site;
      // The step's own indent is the text's, under the line it stopped at.
      const detail = failure.detail.length
        ? failure.detail.map((l) => l.replace(/^ {2}/, "")).join("\n")
        : undefined;
      error = failedAt(
        site?.line,
        detail ?? (site && refusedAt.get(site.line)) ?? "the step failed",
      );
      closing.push(
        awaited
          ? `✗ stopped${at(site)}`
          : site
            ? `✗ failed at line ${site.line}, which the script did not await: ${site.text}`
            : "✗ failed in something the script did not await",
        ...failure.detail.map(indent),
      );
      // Others the script did not await failed too: each in a line, then its first.
      for (const f of also.slice(0, 3))
        closing.push(
          `✗ also failed${f.site ? ` at line ${f.site.line}` : ""}, not awaited${f.site ? `: ${f.site.text}` : ""}`,
          ...f.detail.slice(0, 1).map(indent),
        );
      if (also.length > 3) closing.push(`✗ and ${also.length - 3} more the script did not await`);
      closing.push(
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
          closing.push(`${head}${at(outcome.at)}`);
          closing.push(
            `${ranLine} ran, and ${stay} in the journal. The step that was running finishes in the browser and is journaled too. Raise timeout if the app is that slow.`,
          );
          break;
        case "sleep":
          closing.push(
            `${head}${at(outcome.at)}`,
            `${ranLine} ran, and ${stay} in the journal. Raise timeout if the script needs that long.`,
          );
          break;
        case "code":
          closing.push(
            `${head} while the script ran its own code, not a step: a loop that never ends?`,
            `${ranLine} ran, and ${stay} in the journal.`,
          );
          break;
        case "waiting":
          closing.push(
            `${head} while the script waited on something that is not a step: a promise that never settles?`,
            `${ranLine} ran, and ${stay} in the journal.`,
          );
          break;
        case "start":
          closing.push(
            `✗ the script's thread did not start within ${START_MS / 1000}s, so the script did not run.`,
          );
          break;
      }
      error = failedAt(outcome.at?.line, closing[0].slice(2));
      break;
    }
  }

  const view = yield* rehearsal.send({ path: "/look", body: {} }).pipe(
    Effect.timeoutOrElse({
      duration: VIEW_TIMEOUT_MS,
      orElse: () =>
        Effect.succeed<CommandReply>({
          ok: false,
          lines: [
            `no view: the session did not answer within ${VIEW_TIMEOUT_MS / 1000}s (still finishing the last step?)`,
          ],
        }),
    }),
    // The script's result stands without the view; say why it is missing.
    Effect.catchTag("SessionError", (e) =>
      Effect.succeed<CommandReply>({ ok: false, lines: [`no view: ${e.message}`] }),
    ),
  );
  const ok = outcome._tag === "Done";
  const fit = capped([
    ...lines,
    ...(returned ? [returned] : []),
    ...closing.map(reported),
    ...view.lines.map(reported),
  ]);
  const kept = fit.lines.find((l) => l.kind === "returned");
  const report: RunReport = {
    ok,
    steps,
    output: fit.lines.filter((l) => l.kind === "printed").map((l) => l.text),
    // Cut short, it is the JSON text the reply shows.
    ...(returned
      ? {
          returned:
            kept && !kept.cut && json !== undefined
              ? json
              : (kept?.text ?? "").replace(/^returned /, ""),
        }
      : {}),
    ...(error ? { error } : {}),
    ...viewOf(view),
    ...(fit.truncated ? { truncated: true as const } : {}),
  };
  return {
    ok,
    lines: fit.lines.map((l) => l.text),
    view: view.view,
    report,
    state,
  } satisfies CodeRun;
});

/** How the script's thread said it was done, as the run's outcome. */
function ending(end: End): Outcome {
  if (end.failure)
    return { _tag: "Failed", failure: end.failure, awaited: true, also: end.unawaited };
  const [first, ...also] = end.unawaited;
  if (first) return { _tag: "Failed", failure: first, awaited: false, also };
  return { _tag: "Done", returned: end.returned, json: end.json };
}

/** A step's reply in fields. Its first line is `✓ #12 <scenario line>`, or `✗` and why when it never reached the journal. */
function stepReport(n: number, reply: CommandReply, m: Call): StepReport {
  const head = /^[✓✗] #(\d+) (.*)$/.exec(reply.lines.find(Boolean) ?? "");
  return {
    n,
    ...(head ? { id: Number(head[1]) } : {}),
    call: head ? head[2] : (m.site?.text ?? `${m.of}.${m.verb}(…)`),
    ...(m.site ? { line: m.site.line } : {}),
    ok: reply.ok,
    changed: reply.ok ? changesOf(reply) : [],
  };
}

/**
 * Why a run failed, in fields. A line nobody knows is left out rather than sent as undefined,
 * which the protocol's encoding refuses: the whole reply would become an internal error.
 */
const failedAt = (line: number | undefined, message: string): NonNullable<RunReport["error"]> =>
  line === undefined ? { message } : { line, message };

/** A look in fields, as a run with no code reports it. */
export function lookReport(reply: CommandReply): RunReport {
  return {
    ok: reply.ok,
    steps: [],
    output: [],
    ...(reply.ok ? {} : { error: { message: reply.lines.join("\n") } }),
    ...viewOf(reply),
  };
}

/** The page the closing view shows, when the session sent it. */
function viewOf(view: CommandReply): { readonly view?: { url: string; title: string } } {
  const page = Schema.decodeUnknownOption(ViewPage)((view as { page?: unknown }).page);
  return Option.isSome(page) ? { view: { url: page.value.url, title: page.value.title } } : {};
}
const ViewPage = Schema.Struct({ url: Schema.String, title: Schema.String });

/**
 * The reply cut to about `cap` characters. What the run reports (each step, how it ended, the
 * view) is kept; what the script printed and returned shares the room left, the return value
 * first, and is cut where it runs out, with a line that says so. Only when the run's own lines
 * are past the cap is the end of the reply cut too.
 */
export function capped(
  all: ReadonlyArray<Line>,
  cap = REPLY_CAP,
): { readonly lines: ReadonlyArray<Line>; readonly truncated: boolean } {
  const size = (ls: ReadonlyArray<Line>) => ls.reduce((n, l) => n + l.text.length + 1, 0);
  if (size(all) <= cap) return { lines: all, truncated: false };
  const marker = reported(TRUNCATED);
  const room = Math.max(
    cap - size(all.filter((l) => l.kind === "run")) - 2 * (TRUNCATED.length + 1),
    MIN_SCRIPT_TEXT,
  );
  const printed = size(all.filter((l) => l.kind === "printed"));
  const returnedSize = size(all.filter((l) => l.kind === "returned"));
  let forReturned = Math.min(returnedSize, Math.max(room - printed, Math.floor(room / 2)));
  let forPrinted = room - forReturned;
  const out: Line[] = [];
  let dropping = false;
  for (const l of all) {
    if (l.kind === "run") {
      out.push(l);
      continue;
    }
    const left = l.kind === "printed" ? forPrinted : forReturned;
    if (l.kind === "printed" && dropping) continue;
    if (l.text.length + 1 <= left) {
      out.push(l);
      if (l.kind === "printed") forPrinted -= l.text.length + 1;
      else forReturned -= l.text.length + 1;
      continue;
    }
    if (left > 1) out.push({ ...l, text: l.text.slice(0, left - 1), cut: true });
    out.push(marker);
    if (l.kind === "printed") dropping = true;
    else forReturned = 0;
  }
  if (size(out) <= cap + TRUNCATED.length + 1) return { lines: out, truncated: true };
  // The run's own lines are past the cap: a thousand steps, or a view of a very long page.
  const head: Line[] = [];
  let used = 0;
  for (const l of out) {
    if (used + l.text.length + 1 > cap) break;
    head.push(l);
    used += l.text.length + 1;
  }
  return { lines: [...head, marker], truncated: true };
}

/** A name the script uses that `s` or `journal` does not have, and where. */
interface Unknown {
  readonly of: Owner;
  readonly name: string;
  readonly line: number;
  readonly text: string;
}

/**
 * Every `s.<name>` and `journal.<name>` the script uses that the API does not have. esbuild does
 * the reading: bundled against a module per object that exports its methods, each name it lacks
 * is a warning, at its line, and a local `s` (a loop variable, say) is the script's own. Nothing
 * else the script imports is looked at.
 */
async function unknownMembers(code: string): Promise<ReadonlyArray<Unknown>> {
  const { build } = await import("esbuild");
  const owners = Object.keys(API) as Owner[];
  // One line, so line n of the script is line n + 1 here, as in compile.
  const imports = owners.map((of) => `import * as ${of} from "screenplay:${of}";`).join(" ");
  const result = await build({
    stdin: {
      contents: `${imports} (async () => {\n${code}\n})();`,
      loader: "ts",
      sourcefile: FILE,
    },
    bundle: true,
    write: false,
    format: "esm",
    target: "node22",
    logLevel: "silent",
    plugins: [
      {
        name: "screenplay-api",
        setup(b) {
          b.onResolve({ filter: /^screenplay:(s|journal)$/ }, (a) => ({
            path: a.path.slice("screenplay:".length),
            namespace: "screenplay-api",
          }));
          b.onResolve({ filter: /.*/ }, (a) => ({ path: a.path, external: true }));
          // Exported by alias, since one is named `export`.
          b.onLoad({ filter: /.*/, namespace: "screenplay-api" }, (a) => {
            const names = API[a.path as Owner].map((v) => v.name);
            return {
              contents: `${names.map((_, i) => `const m${i} = 0;`).join(" ")} export { ${names.map((n, i) => `m${i} as ${n}`).join(", ")} };`,
              loader: "js",
            };
          });
        },
      },
    ],
  }).catch((e: unknown) => ({
    warnings:
      Predicate.hasProperty(e, "warnings") && Array.isArray(e.warnings)
        ? (e.warnings as EsbuildWarning[])
        : [],
  }));
  const found = new Map<string, Unknown>();
  for (const w of result.warnings as ReadonlyArray<EsbuildWarning>) {
    const m =
      /^Import "(.+)" will always be undefined because there is no matching export in "screenplay-api:(s|journal)"$/.exec(
        w.text,
      );
    if (!m || !w.location) continue;
    const u: Unknown = {
      of: m[2] as Owner,
      name: m[1],
      line: w.location.line - 1,
      text: w.location.lineText.trim(),
    };
    found.set(`${u.of}.${u.name}:${u.line}`, u);
  }
  return [...found.values()];
}

interface EsbuildWarning {
  readonly text: string;
  readonly location: { readonly line: number; readonly lineText: string } | null;
}

/** A script that uses a name the API does not have, refused before any step runs, with the name it likely meant. */
function refused(unknown: ReadonlyArray<Unknown>): Outcome {
  const detail = unknown.flatMap((u) => {
    const meant = nearest(u.of, u.name);
    const hint = meant
      ? `did you mean ${u.of}.${meant}?`
      : `it has ${API[u.of].map((v) => v.name).join(", ")}.`;
    return [
      `✗ line ${u.line} uses ${u.of}.${u.name}, which ${u.of} does not have: ${hint}`,
      `  ${u.text}`,
    ];
  });
  return { _tag: "NotRun", detail: [...detail, "Nothing ran."], line: unknown[0]?.line };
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

/** The name the script runs under, which is how its frames are found in a stack. */
const FILE = "screenplay-run.ts";

/** The script as the body of an async function, types stripped. The wrapper is one line, so line n of the script is line n + 1 here. */
async function compile(code: string): Promise<{ code: string; map: string }> {
  const { transform } = await import("esbuild");
  return transform(`(async () => {\n${code}\n})()`, {
    loader: "ts",
    sourcemap: "external",
    sourcefile: FILE,
    target: "node22",
  });
}

const at = (site: Site | undefined) => (site ? ` at line ${site.line}: ${site.text}` : "");

/** What esbuild says when the script ends with something open: it read on into the wrapper's `})()`. */
const OPEN: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Unexpected "\)"$/, "{"],
  [/^Expected "\)" but found "\}"$/, "("],
  [/^Expected "\]" but found "\}"$/, "["],
];

/** esbuild refused the script; `cause` is what it threw, usually a list of messages. */
class CompileFailed extends Schema.TaggedError<CompileFailed, { readonly brand: unique symbol }>()(
  "CompileFailed",
  { cause: Schema.Unknown },
) {}

function unparsable(error: unknown, code: string): Outcome {
  const first =
    Predicate.isObject(error) && Array.isArray((error as { errors?: unknown }).errors)
      ? (error as { errors: EsbuildMessage[] }).errors[0]
      : undefined;
  if (!first?.location)
    return { _tag: "NotRun", detail: [`✗ the code did not compile: ${describe(error)}`] };
  const lines = code.split("\n");
  const line = first.location.line - 1;
  if (line <= lines.length)
    return {
      _tag: "NotRun",
      detail: [
        `✗ the code does not parse at line ${line}: ${first.text}`,
        `  ${first.location.lineText.trim()}`,
        "Nothing ran.",
      ],
      line,
    };
  // Past the script's end, in the wrapper: say so at the script's last line, in its words.
  let last = lines.length;
  while (last > 1 && !lines[last - 1].trim()) last--;
  const open = OPEN.find(([text]) => text.test(first.text))?.[1];
  const what = open ? `it ends before a ${open} is closed` : first.text;
  return {
    _tag: "NotRun",
    detail: [
      `✗ the code does not parse at line ${last}, its last: ${what}`,
      `  ${lines[last - 1].trim()}`,
      "Nothing ran.",
    ],
    line: last,
  };
}

interface EsbuildMessage {
  readonly text: string;
  readonly location: { readonly line: number; readonly lineText: string } | null;
}

const describe = (error: unknown) =>
  Predicate.isError(error)
    ? error.message
    : Predicate.isObject(error) && "message" in error
      ? String(error.message)
      : format(error);

/** What a step changed, kept to one line: the step, then the changes the daemon listed. */
const CHANGE =
  /^(\+ |- |~ |url:|dialog|alert:|headings\+:|new page:|no visible change|met after|the page was still changing|! )/;
const NOTE = /^\s+(warning:|camera:)/;

/** What a step's reply says it changed, a line each. */
const changesOf = (reply: CommandReply) =>
  reply.lines
    .filter(Boolean)
    .slice(1)
    .filter((l) => CHANGE.test(l) || NOTE.test(l))
    .map((l) => l.trim());

export function compact(reply: CommandReply, max = 4): string {
  const head = reply.lines.find(Boolean) ?? "";
  // A failed step's detail goes under the line it stopped at.
  if (!reply.ok) return head;
  const changes = changesOf(reply);
  if (!changes.length) return head;
  const shown = changes.slice(0, max).join("; ");
  return `${head}  → ${shown}${changes.length > max ? `; … ${changes.length - max} more` : ""}`;
}
