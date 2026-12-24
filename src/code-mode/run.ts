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
import { EventEmitter } from "node:events";
import { SourceMap } from "node:module";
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
import type {
  Failure,
  FromScript,
  MainToWorker,
  ScriptInit,
  Site,
  ToScript,
  WorkerToMain,
} from "./worker.js";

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
  options: {
    readonly timeoutMs?: number;
    readonly state?: unknown;
    readonly screenshot?: boolean;
  } = {},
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
    const unknown = unknownMembers(compiled.success.code, compiled.success.map, code);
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
    let port: PooledWorkerPort | undefined;
    const worker = yield* platform
      .spawn<FromScript, ToScript>(0)
      .pipe(Effect.provideService(Worker.Spawner, () => (port = new PooledWorkerPort(init))));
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
      // Intermediate /do steps discard reply.view in runCode; tell the daemon to skip drawing views.
      const request =
        checked.request.path === "/do" && checked.request.body.view === undefined
          ? { ...checked.request, body: { ...checked.request.body, view: false } }
          : checked.request;
      return rehearsal.send(request).pipe(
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
              if (m.clean !== false) port?.markReusable();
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
    // Clean runs return the warm thread to the idle pool (unref'd); timed-out, interrupted,
    // crashed, or uncaught-exception runs terminate the thread outright so nothing lingers.
    yield* Effect.addFinalizer(() => Effect.promise(async () => void (await port?.close())));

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

  const closingLookBody = options.screenshot === undefined ? {} : { view: options.screenshot };
  const view = yield* rehearsal.send({ path: "/look", body: closingLookBody }).pipe(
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

const KNOWN_MEMBERS: Readonly<Record<Owner, ReadonlySet<string>>> = {
  s: new Set(API.s.map((v) => v.name)),
  journal: new Set(API.journal.map((v) => v.name)),
};

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "new",
  "else",
  "do",
]);

interface JsToken {
  readonly kind: "ident" | "punct" | "other";
  readonly value: string;
  readonly line: number;
  readonly col: number;
}

const isIdentStart = (ch: string) =>
  (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$";
const isIdentPart = (ch: string) => isIdentStart(ch) || (ch >= "0" && ch <= "9");

/**
 * Lightweight JS tokenizer for already-transformed ES2022 code. Skips comments, strings,
 * template literal text (while lexing `${...}` expressions), and regex literals accurately.
 */
function tokenizeJs(src: string): JsToken[] {
  const tokens: JsToken[] = [];
  const len = src.length;
  let i = 0;
  let line = 1;
  let col = 1;
  /** Brace depth of each nested `${ ... }` inside template literals. */
  const templateBraceDepths: number[] = [];
  let braceDepth = 0;

  const advance = () => {
    const ch = src[i++];
    if (ch === "\n") {
      line++;
      col = 1;
    } else {
      col++;
    }
    return ch;
  };

  const scanTemplateTail = () => {
    const startLine = line;
    const startCol = col;
    while (i < len) {
      const ch = advance();
      if (ch === "\\") {
        if (i < len) advance();
      } else if (ch === "`") {
        tokens.push({ kind: "other", value: "`", line: startLine, col: startCol });
        return;
      } else if (ch === "$" && src[i] === "{") {
        advance();
        braceDepth++;
        templateBraceDepths.push(braceDepth);
        tokens.push({ kind: "punct", value: "${", line: startLine, col: startCol });
        return;
      }
    }
  };

  const canStartRegex = (): boolean => {
    const prev = tokens.at(-1);
    if (!prev) return true;
    if (prev.kind === "ident") return REGEX_PREV_KEYWORDS.has(prev.value);
    if (prev.kind === "other") return false;
    return prev.value !== ")" && prev.value !== "]" && prev.value !== "++" && prev.value !== "--";
  };

  while (i < len) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v") {
      advance();
      continue;
    }
    const startLine = line;
    const startCol = col;
    // Comments
    if (ch === "/" && src[i + 1] === "/") {
      while (i < len && src[i] !== "\n") advance();
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      advance();
      advance();
      while (i < len && !(src[i] === "*" && src[i + 1] === "/")) advance();
      if (i < len) {
        advance();
        advance();
      }
      continue;
    }
    // Strings
    if (ch === '"' || ch === "'") {
      const quote = advance();
      while (i < len) {
        const c = advance();
        if (c === "\\") {
          if (i < len) advance();
        } else if (c === quote) break;
      }
      tokens.push({ kind: "other", value: quote, line: startLine, col: startCol });
      continue;
    }
    // Template literal start
    if (ch === "`") {
      advance();
      scanTemplateTail();
      continue;
    }
    // Regex literal vs division
    if (ch === "/" && canStartRegex()) {
      advance();
      let inClass = false;
      while (i < len) {
        const c = advance();
        if (c === "\\") {
          if (i < len) advance();
        } else if (c === "[") {
          inClass = true;
        } else if (c === "]") {
          inClass = false;
        } else if (c === "/" && !inClass) {
          while (i < len && isIdentPart(src[i])) advance();
          break;
        } else if (c === "\n") {
          break;
        }
      }
      tokens.push({ kind: "other", value: "/", line: startLine, col: startCol });
      continue;
    }
    // Numbers
    if ((ch >= "0" && ch <= "9") || (ch === "." && src[i + 1] >= "0" && src[i + 1] <= "9")) {
      while (i < len && (isIdentPart(src[i]) || src[i] === ".")) advance();
      tokens.push({ kind: "other", value: "0", line: startLine, col: startCol });
      continue;
    }
    // Identifiers
    if (isIdentStart(ch)) {
      const start = i;
      while (i < len && isIdentPart(src[i])) advance();
      tokens.push({ kind: "ident", value: src.slice(start, i), line: startLine, col: startCol });
      continue;
    }
    // Braces (including template `${...}` closing)
    if (ch === "{") {
      advance();
      braceDepth++;
      tokens.push({ kind: "punct", value: "{", line: startLine, col: startCol });
      continue;
    }
    if (ch === "}") {
      advance();
      if (templateBraceDepths.at(-1) === braceDepth) {
        templateBraceDepths.pop();
        braceDepth--;
        tokens.push({ kind: "punct", value: "}", line: startLine, col: startCol });
        scanTemplateTail();
      } else {
        braceDepth = Math.max(0, braceDepth - 1);
        tokens.push({ kind: "punct", value: "}", line: startLine, col: startCol });
      }
      continue;
    }
    // Multi-char punctuators we care about
    const two = src.slice(i, i + 2);
    if (two === "?." && !(src[i + 2] >= "0" && src[i + 2] <= "9")) {
      advance();
      advance();
      tokens.push({ kind: "punct", value: "?.", line: startLine, col: startCol });
      continue;
    }
    if (two === "=>" || two === "++" || two === "--") {
      advance();
      advance();
      tokens.push({ kind: "punct", value: two, line: startLine, col: startCol });
      continue;
    }
    advance();
    tokens.push({ kind: "punct", value: ch, line: startLine, col: startCol });
  }
  return tokens;
}

const isOwner = (name: string): name is Owner => name === "s" || name === "journal";

/**
 * Extract bound `s`/`journal` names from a binding pattern (`s`, `{ a: s }`, `[s]`, `...s`),
 * starting at `start` and stopping at `end` (or when the binding finishes at `=` / `,` / `in` / `of` / `;` / `)`).
 */
function collectBindingOwners(
  tokens: ReadonlyArray<JsToken>,
  start: number,
  end: number,
  out: Set<Owner>,
): number {
  let i = start;
  const parsePattern = (): void => {
    if (i >= end) return;
    const t = tokens[i];
    if (t.kind === "ident") {
      if (isOwner(t.value)) out.add(t.value);
      i++;
      return;
    }
    if (t.value === "{") {
      i++;
      while (i < end && tokens[i].value !== "}") {
        if (
          tokens[i].value === "." &&
          tokens[i + 1]?.value === "." &&
          tokens[i + 2]?.value === "."
        ) {
          i += 3;
          parsePattern();
        } else if (tokens[i].value === "[") {
          // Computed property key: skip `[expr]` then expect `: pattern`
          let depth = 1;
          i++;
          while (i < end && depth > 0) {
            if (tokens[i].value === "[") depth++;
            else if (tokens[i].value === "]") depth--;
            i++;
          }
          if (tokens[i]?.value === ":") {
            i++;
            parsePattern();
          }
        } else {
          const key = tokens[i];
          i++;
          if (tokens[i]?.value === ":") {
            i++;
            parsePattern();
          } else if (key.kind === "ident" && isOwner(key.value)) {
            out.add(key.value);
          }
        }
        if (tokens[i]?.value === "=") {
          i++;
          skipDefaultExpr(end);
        }
        if (tokens[i]?.value === ",") i++;
      }
      if (tokens[i]?.value === "}") i++;
      return;
    }
    if (t.value === "[") {
      i++;
      while (i < end && tokens[i].value !== "]") {
        if (tokens[i].value === ",") {
          i++;
          continue;
        }
        if (
          tokens[i].value === "." &&
          tokens[i + 1]?.value === "." &&
          tokens[i + 2]?.value === "."
        ) {
          i += 3;
        }
        parsePattern();
        if (tokens[i]?.value === "=") {
          i++;
          skipDefaultExpr(end);
        }
        if (tokens[i]?.value === ",") i++;
      }
      if (tokens[i]?.value === "]") i++;
    }
  };

  const skipDefaultExpr = (limit: number) => {
    let p = 0;
    let b = 0;
    let c = 0;
    while (i < limit) {
      const v = tokens[i].value;
      if (
        p === 0 &&
        b === 0 &&
        c === 0 &&
        (v === "," || v === "}" || v === "]" || v === ")" || v === ";")
      )
        break;
      if (v === "(") p++;
      else if (v === ")") p = Math.max(0, p - 1);
      else if (v === "[") b++;
      else if (v === "]") b = Math.max(0, b - 1);
      else if (v === "{" || v === "${") c++;
      else if (v === "}") c = Math.max(0, c - 1);
      i++;
    }
  };

  parsePattern();
  return i;
}

/** Find matching closing delimiter index for `(`, `[`, or `{`, or `-1`. */
function matchClose(tokens: ReadonlyArray<JsToken>, openIdx: number): number {
  const open = tokens[openIdx]?.value;
  const close = open === "(" ? ")" : open === "[" ? "]" : open === "{" ? "}" : "";
  if (!close) return -1;
  let depth = 1;
  for (let i = openIdx + 1; i < tokens.length; i++) {
    const v = tokens[i].value;
    if (v === open || (open === "{" && v === "${")) depth++;
    else if (v === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Collect any `s` / `journal` parameter names from a `(...)` parameter list. */
function collectParamOwners(
  tokens: ReadonlyArray<JsToken>,
  openParen: number,
  closeParen: number,
): Set<Owner> {
  const out = new Set<Owner>();
  let i = openParen + 1;
  while (i < closeParen) {
    if (tokens[i].value === "." && tokens[i + 1]?.value === "." && tokens[i + 2]?.value === ".") {
      i += 3;
    }
    i = collectBindingOwners(tokens, i, closeParen, out);
    // Skip default value `= expr` up to next `,` at depth 0
    if (tokens[i]?.value === "=") {
      i++;
      let p = 0;
      let b = 0;
      let c = 0;
      while (i < closeParen) {
        const v = tokens[i].value;
        if (p === 0 && b === 0 && c === 0 && v === ",") break;
        if (v === "(") p++;
        else if (v === ")") p--;
        else if (v === "[") b++;
        else if (v === "]") b--;
        else if (v === "{" || v === "${") c++;
        else if (v === "}") c--;
        i++;
      }
    }
    if (tokens[i]?.value === ",") i++;
    else if (i < closeParen) i++;
  }
  return out;
}

/**
 * Every `s.<name>` and `journal.<name>` the script uses that the API does not have.
 * Runs synchronously over the already-transformed ES2022 JS from `compile()` with `SourceMap`
 * line mapping and lexical scope tracking, avoiding a second `esbuild.build()` pass.
 */
export function unknownMembers(
  compiledCode: string,
  compiledMap: string,
  sourceCode: string,
): ReadonlyArray<Unknown> {
  const tokens = tokenizeJs(compiledCode);
  const sourceMap = new SourceMap(JSON.parse(compiledMap));
  const sourceLines = sourceCode.split("\n");
  const found = new Map<string, Unknown>();

  interface Scope {
    readonly shadowed: Set<Owner>;
    readonly kind: "block" | "stmt" | "expr";
    readonly braceDepth: number;
    readonly parenDepth: number;
    readonly bracketDepth: number;
  }

  const scopes: Scope[] = [
    { shadowed: new Set(), kind: "block", braceDepth: 0, parenDepth: 0, bracketDepth: 0 },
  ];
  /** Bindings waiting to attach to the next `{` (or single statement/expression) body. */
  const pendingBodyBindings: Array<{ owners: Set<Owner>; mode: "block" | "stmt" | "expr" }> = [];
  /** Map from token index of `)` or `{` where pending bindings activate. */
  const activateAt = new Map<number, { owners: Set<Owner>; mode: "stmt" | "expr" }>();

  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  const isShadowed = (owner: Owner) => scopes.some((sc) => sc.shadowed.has(owner));

  const pushScope = (owners: Set<Owner>, kind: Scope["kind"], targetBrace = braceDepth) => {
    scopes.push({
      shadowed: new Set(owners),
      kind,
      braceDepth: targetBrace,
      parenDepth,
      bracketDepth,
    });
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : undefined;
    const next = i + 1 < tokens.length ? tokens[i + 1] : undefined;

    // Activate any single-statement or expression-arrow scope starting at this token.
    const act = activateAt.get(i);
    if (act) {
      activateAt.delete(i);
      if (tok.value === "{") {
        pendingBodyBindings.push({ owners: act.owners, mode: "block" });
      } else {
        pushScope(act.owners, act.mode);
      }
    }

    // Close expression-arrow scopes on delimiter at matching depth.
    while (scopes.length > 1) {
      const top = scopes.at(-1)!;
      if (
        top.kind === "expr" &&
        braceDepth === top.braceDepth &&
        parenDepth === top.parenDepth &&
        bracketDepth === top.bracketDepth &&
        (tok.value === "," ||
          tok.value === ";" ||
          tok.value === ")" ||
          tok.value === "]" ||
          tok.value === "}")
      ) {
        scopes.pop();
        continue;
      }
      break;
    }

    // Track delimiters & block scopes.
    if (tok.value === "{" || tok.value === "${") {
      braceDepth++;
      const pending = pendingBodyBindings.pop();
      pushScope(pending ? pending.owners : new Set(), "block", braceDepth);
      continue;
    }
    if (tok.value === "}") {
      while (scopes.length > 1 && scopes.at(-1)!.braceDepth >= braceDepth) {
        scopes.pop();
      }
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }
    if (tok.value === "(") {
      // Detect parenthesized arrow parameters `(...) =>`
      const close = matchClose(tokens, i);
      if (close > i && tokens[close + 1]?.value === "=>") {
        const owners = collectParamOwners(tokens, i, close);
        if (owners.size) {
          activateAt.set(close + 2, { owners, mode: "expr" });
        }
      }
      parenDepth++;
      continue;
    }
    if (tok.value === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (tok.value === "[") {
      bracketDepth++;
      continue;
    }
    if (tok.value === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    if (tok.value === ";") {
      while (
        scopes.length > 1 &&
        scopes.at(-1)!.kind === "stmt" &&
        braceDepth === scopes.at(-1)!.braceDepth &&
        parenDepth === scopes.at(-1)!.parenDepth &&
        bracketDepth === scopes.at(-1)!.bracketDepth
      ) {
        scopes.pop();
      }
      continue;
    }

    // Single-identifier arrow parameter: `s => ...`
    if (tok.kind === "ident" && isOwner(tok.value) && next?.value === "=>") {
      activateAt.set(i + 2, { owners: new Set([tok.value]), mode: "expr" });
      continue;
    }

    // `for (const/let/var ...)` header
    if (tok.kind === "ident" && tok.value === "for") {
      let openIdx = i + 1;
      if (tokens[openIdx]?.value === "await") openIdx++;
      if (tokens[openIdx]?.value === "(") {
        const closeIdx = matchClose(tokens, openIdx);
        if (closeIdx > openIdx) {
          const owners = new Set<Owner>();
          for (let j = openIdx + 1; j < closeIdx; j++) {
            const v = tokens[j].value;
            if (tokens[j].kind === "ident" && (v === "const" || v === "let" || v === "var")) {
              j = collectBindingOwners(tokens, j + 1, closeIdx, owners) - 1;
              while (j + 1 < closeIdx && tokens[j + 1].value === ",") {
                j = collectBindingOwners(tokens, j + 2, closeIdx, owners) - 1;
              }
            }
          }
          if (owners.size) {
            activateAt.set(closeIdx + 1, { owners, mode: "stmt" });
            // Also shadow inside the header itself (e.g. `for (let s = 0; s < 3; s++)`).
            const headerScope: Scope = {
              shadowed: owners,
              kind: "block",
              braceDepth,
              parenDepth: parenDepth + 1,
              bracketDepth,
            };
            // Pop header scope after `closeIdx` by scanning inside header normally:
            // simpler — activate inside header by adding to `activateAt` at `openIdx + 1`?
            // Even cleaner: push header owners onto `scopes` only while inside header; we handle
            // `for (const s of ...)` where RHS shouldn't shadow `s` before loop body anyway.
            void headerScope;
          }
          // Skip advancing past `const`/`let`/`var` inside the `for(...)` header so it doesn't leak to outer block!
          // We still inspect tokens inside the header for unknown member accesses (e.g. `for (const x of s.bad())`).
          for (let j = openIdx + 1; j < closeIdx; j++) {
            const ht = tokens[j];
            const hPrev = j > 0 ? tokens[j - 1] : undefined;
            const hNext = j + 1 < closeIdx ? tokens[j + 1] : undefined;
            const hProp = j + 2 < closeIdx ? tokens[j + 2] : undefined;
            if (
              ht.kind === "ident" &&
              isOwner(ht.value) &&
              hPrev?.value !== "." &&
              hPrev?.value !== "?." &&
              !isShadowed(ht.value) &&
              !owners.has(ht.value) &&
              (hNext?.value === "." || hNext?.value === "?.") &&
              hProp?.kind === "ident" &&
              !KNOWN_MEMBERS[ht.value].has(hProp.value)
            ) {
              const origin = sourceMap.findOrigin(hProp.line, hProp.col);
              const line = ("lineNumber" in origin ? origin.lineNumber : hProp.line) - 1;
              if (line >= 1 && line <= sourceLines.length) {
                const u: Unknown = {
                  of: ht.value,
                  name: hProp.value,
                  line,
                  text: sourceLines[line - 1].trim(),
                };
                found.set(`${u.of}.${u.name}:${u.line}`, u);
              }
            }
          }
          i = closeIdx;
          continue;
        }
      }
    }

    // `function [name](params) { ... }`
    if (tok.kind === "ident" && tok.value === "function") {
      let cursor = i + 1;
      if (tokens[cursor]?.value === "*") cursor++;
      if (tokens[cursor]?.kind === "ident") {
        if (isOwner(tokens[cursor].value))
          scopes.at(-1)!.shadowed.add(tokens[cursor].value as Owner);
        cursor++;
      }
      if (tokens[cursor]?.value === "(") {
        const close = matchClose(tokens, cursor);
        if (close > cursor) {
          const owners = collectParamOwners(tokens, cursor, close);
          if (owners.size) pendingBodyBindings.push({ owners, mode: "block" });
        }
      }
      continue;
    }

    // `catch (s) { ... }`
    if (tok.kind === "ident" && tok.value === "catch" && next?.value === "(") {
      const close = matchClose(tokens, i + 1);
      if (close > i + 1) {
        const owners = collectParamOwners(tokens, i + 1, close);
        if (owners.size) pendingBodyBindings.push({ owners, mode: "block" });
      }
      continue;
    }

    // `const` / `let` / `var` in current scope (including multi-declarators like `const a = 1, s = {}`)
    if (
      tok.kind === "ident" &&
      (tok.value === "const" || tok.value === "let" || tok.value === "var") &&
      prev?.value !== "." &&
      prev?.value !== "?."
    ) {
      const owners = new Set<Owner>();
      let cursor = i + 1;
      while (cursor < tokens.length) {
        cursor = collectBindingOwners(tokens, cursor, tokens.length, owners);
        // Skip initializer `= expr` up to `,` or `;` at depth 0
        if (tokens[cursor]?.value === "=") {
          cursor++;
          let p = 0;
          let b = 0;
          let c = 0;
          while (cursor < tokens.length) {
            const v = tokens[cursor].value;
            if (p === 0 && b === 0 && c === 0 && (v === "," || v === ";" || v === "}")) break;
            if (v === "(") p++;
            else if (v === ")") p = Math.max(0, p - 1);
            else if (v === "[") b++;
            else if (v === "]") b = Math.max(0, b - 1);
            else if (v === "{" || v === "${") c++;
            else if (v === "}") c = Math.max(0, c - 1);
            cursor++;
          }
        }
        if (tokens[cursor]?.value === ",") {
          cursor++;
          continue;
        }
        break;
      }
      for (const o of owners) scopes.at(-1)!.shadowed.add(o);
      continue;
    }

    // Check `s.<prop>` / `s?.<prop>` and `journal.<prop>` / `journal?.<prop>`
    if (
      tok.kind === "ident" &&
      isOwner(tok.value) &&
      prev?.value !== "." &&
      prev?.value !== "?." &&
      !isShadowed(tok.value) &&
      (next?.value === "." || next?.value === "?.")
    ) {
      const prop = tokens[i + 2];
      if (prop?.kind === "ident" && !KNOWN_MEMBERS[tok.value].has(prop.value)) {
        const origin = sourceMap.findOrigin(prop.line, prop.col);
        const line = ("lineNumber" in origin ? origin.lineNumber : prop.line) - 1;
        if (line >= 1 && line <= sourceLines.length) {
          const u: Unknown = {
            of: tok.value,
            name: prop.value,
            line,
            text: sourceLines[line - 1].trim(),
          };
          found.set(`${u.of}.${u.name}:${u.line}`, u);
        }
      }
    }
  }

  return [...found.values()];
}

/** Compile and run the fast unknown-member check on raw TS/JS code (exported for tests). */
export async function checkUnknownMembers(code: string): Promise<ReadonlyArray<Unknown>> {
  const compiled = await compile(code);
  return unknownMembers(compiled.code, compiled.map, code);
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
 * Warm reusable NodeWorker pool. Keeps 1 idle `.unref()`'d thread ready so subsequent `runCode`
 * calls skip worker boot (and `tsx/esm/api` registration in source mode), while still isolating
 * every run in a fresh `vm.Context` and terminating threads on timeout/interruption/crash.
 */
const MAX_IDLE_WORKERS = 1;

interface IdleWorker {
  readonly worker: NodeWorker;
  readonly onExit: () => void;
  readonly onError: () => void;
}

const idleWorkers: IdleWorker[] = [];
let nextRunId = 0;
let poolSpawned = 0;
let poolReused = 0;

/** Pool counters for diagnostics and tests. */
export const workerPoolStats = () => ({
  idle: idleWorkers.length,
  spawned: poolSpawned,
  reused: poolReused,
});

/** Terminate all idle warm workers (primarily for tests). */
export async function drainWorkerPool(): Promise<void> {
  const drained = idleWorkers.splice(0, idleWorkers.length);
  await Promise.all(
    drained.map(async (entry) => {
      entry.worker.off("exit", entry.onExit);
      entry.worker.off("error", entry.onError);
      await entry.worker.terminate().catch(() => undefined);
    }),
  );
}

/**
 * Spawn a fresh reusable worker thread. Built, it is the script next to this file. Run from
 * source through tsx (the tests), the thread registers tsx once and stays warm across runs.
 */
function spawnRawWorker(): NodeWorker {
  const workerData = { screenplayCodeModeWorker: true };
  if (!fromSource) return new NodeWorker(distFile("code-mode/worker.js"), { workerData });
  const target = pathToFileURL(join(packageRoot, "src/code-mode/worker.ts")).href;
  const boot = `import("tsx/esm/api").then((m) => { m.register(); return import(${JSON.stringify(target)}); });`;
  return new NodeWorker(boot, { eval: true, workerData });
}

function checkoutWorker(): NodeWorker {
  const entry = idleWorkers.pop();
  if (entry) {
    entry.worker.off("exit", entry.onExit);
    entry.worker.off("error", entry.onError);
    entry.worker.ref();
    poolReused++;
    return entry.worker;
  }
  poolSpawned++;
  return spawnRawWorker();
}

function returnOrTerminateWorker(worker: NodeWorker, reusable: boolean): Promise<void> {
  if (reusable && idleWorkers.length < MAX_IDLE_WORKERS) {
    const entry: IdleWorker = {
      worker,
      onExit: () => {
        const idx = idleWorkers.indexOf(entry);
        if (idx >= 0) idleWorkers.splice(idx, 1);
      },
      onError: () => {
        const idx = idleWorkers.indexOf(entry);
        if (idx >= 0) idleWorkers.splice(idx, 1);
      },
    };
    worker.on("exit", entry.onExit);
    worker.on("error", entry.onError);
    // Unref idle workers so CLI commands and test runners exit immediately without hanging.
    worker.unref();
    idleWorkers.push(entry);
    return Promise.resolve();
  }
  return worker.terminate().then(
    () => undefined,
    () => undefined,
  );
}

/**
 * Per-run port adapter over a pooled `NodeWorker` that speaks `effect/workers`'s `NodeWorker`
 * event interface (`postMessage`, `terminate`, `on`). Starts execution when `NodeWorkerPlatform`
 * attaches its `"message"` listener so `[0]` ready signals can never race ahead of `listen()`.
 */
class PooledWorkerPort extends EventEmitter {
  private readonly runId: number;
  private readonly init: ScriptInit;
  private readonly worker: NodeWorker;
  private started = false;
  private reusable = false;
  private crashed = false;
  private closed: Promise<void> | undefined;

  private readonly handleMessage = (msg: WorkerToMain) => {
    if (this.closed || msg.runId !== this.runId) return;
    if (msg._tag === "Ready") this.emit("message", [0]);
    else this.emit("message", [1, msg.message]);
  };
  private readonly handleMessageError = (err: unknown) => {
    this.crashed = true;
    this.reusable = false;
    if (!this.closed) this.emit("messageerror", err);
  };
  private readonly handleError = (err: unknown) => {
    this.crashed = true;
    this.reusable = false;
    if (!this.closed) this.emit("error", err);
  };
  private readonly handleExit = (code: number) => {
    this.crashed = true;
    this.reusable = false;
    if (!this.closed) this.emit("exit", code);
  };

  constructor(init: ScriptInit) {
    super();
    this.runId = ++nextRunId;
    this.init = init;
    this.worker = checkoutWorker();
    this.worker.on("message", this.handleMessage);
    this.worker.on("messageerror", this.handleMessageError);
    this.worker.on("error", this.handleError);
    this.worker.on("exit", this.handleExit);
  }

  override on(eventName: string | symbol, listener: (...args: any[]) => void): this {
    super.on(eventName, listener);
    if (eventName === "message" && !this.started && !this.closed) {
      this.started = true;
      const msg: MainToWorker = { _tag: "Run", runId: this.runId, init: this.init };
      this.worker.postMessage(msg);
    }
    return this;
  }

  postMessage(msg: unknown): void {
    if (this.closed) return;
    if (Array.isArray(msg) && msg[0] === 1) {
      void this.close();
      return;
    }
    if (Array.isArray(msg) && msg[0] === 0) {
      const forwarded: MainToWorker = {
        _tag: "ToScript",
        runId: this.runId,
        message: msg[1] as ToScript,
      };
      this.worker.postMessage(forwarded);
    }
  }

  markReusable(): void {
    if (!this.crashed && !this.closed) this.reusable = true;
  }

  close(): Promise<void> {
    if (this.closed) return this.closed;
    const reuse = this.reusable && !this.crashed;
    this.worker.off("message", this.handleMessage);
    this.worker.off("messageerror", this.handleMessageError);
    this.worker.off("error", this.handleError);
    this.worker.off("exit", this.handleExit);
    this.closed = returnOrTerminateWorker(this.worker, reuse).finally(() => {
      this.emit("exit", 0);
    });
    return this.closed;
  }

  terminate(): Promise<void> {
    return this.close();
  }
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
