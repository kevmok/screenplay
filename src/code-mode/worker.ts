/**
 * The thread a code-mode script runs in. On the main thread, a loop after the script's first
 * await held the event loop, so neither the run's budget nor a signal could stop it, and the MCP
 * server stopped answering. Here the main thread keeps its event loop and ends the thread
 * wherever the script is. A rejection that nobody handles is this run's alone, so two runs at
 * once (MCP allows it) cannot take each other's.
 *
 * Each `s.<verb>` and `journal.<method>` call goes to the main thread, which checks it, sends it
 * to the daemon and answers with what the step reported. The script still runs in a `node:vm`
 * context, so that it sees `s`, `journal`, `state`, `console`, `sleep` and plain web globals, not
 * this thread's `process`. That is not a security boundary.
 *
 * `state` comes in as a copy of what the last run left, and goes back as a copy when the script
 * ends: a thread has no memory of its own across runs.
 *
 * It loads no Effect, as the render worker does not: a thread per run would pay for it on every
 * run. It speaks the main thread's effect/workers protocol by hand; the protocol's types come
 * from effect/workers, so a change to it fails to build.
 */
import { Console } from "node:console";
import { SourceMap } from "node:module";
import { Writable } from "node:stream";
import { format, inspect } from "node:util";
import vm from "node:vm";
import { parentPort, workerData } from "node:worker_threads";
import type { PlatformMessage as ToMain } from "effect/workers/Worker";
import type { PlatformMessage as FromMain } from "effect/workers/WorkerRunner";
import type { Owner } from "./api.js";

/** What the main thread starts a run with. */
export interface ScriptInit {
  /** The script as the body of an async function, compiled, and its source map. */
  readonly code: string;
  readonly map: string;
  /** The name it runs under, which is how its frames are found in a stack. */
  readonly file: string;
  /** The script as the agent sent it, whose lines a failure quotes. */
  readonly source: string;
  /** The methods of `s` (one per verb) and of `journal`. */
  readonly methods: Readonly<Record<Owner, ReadonlyArray<string>>>;
  /** The methods of `s` that take their steps last, as a function, and run them as a group: lapse and trim. */
  readonly wraps: ReadonlyArray<string>;
  /** What the script finds on `state`. */
  readonly state: unknown;
}

/** A statement of the script: its line in what the agent sent, and its text. */
export interface Site {
  readonly line: number;
  readonly text: string;
}

/** Why something the script ran failed, and where. */
export interface Failure {
  readonly site?: Site;
  readonly detail: ReadonlyArray<string>;
}

export type FromScript =
  | { readonly _tag: "Print"; readonly text: string }
  /** A call of a method. `closes`: the steps of a lapse or trim are done, and its group ends. */
  | {
      readonly _tag: "Call";
      readonly id: number;
      readonly of: Owner;
      readonly verb: string;
      readonly args: ReadonlyArray<unknown>;
      readonly site?: Site;
      readonly closes?: true;
    }
  /** The answer to a Ping, and the sleep the script is in, if any. */
  | { readonly _tag: "Pong"; readonly sleeping?: Site }
  /**
   * The script is done: its own promise settled and every call it made has its answer. What it
   * returned (printed, and as JSON when it is data) or why it stopped, the rejections it started
   * and never handled, and what it left on `state`, or why that cannot be kept.
   */
  | {
      readonly _tag: "End";
      readonly returned?: string;
      readonly json?: unknown;
      readonly failure?: Failure;
      readonly unawaited: ReadonlyArray<Failure>;
      readonly state?: unknown;
      readonly unsaved?: string;
    };

export type ToScript =
  | {
      readonly _tag: "Answer";
      readonly id: number;
      readonly value: unknown;
      readonly printsAs?: string;
    }
  /** A call that failed: a step that did not work, a call made wrong, or a session that did not answer. */
  | {
      readonly _tag: "Refusal";
      readonly id: number;
      readonly message: string;
      readonly detail: ReadonlyArray<string>;
      readonly wrongCall: boolean;
    }
  | { readonly _tag: "Ping" };

/** The longest a timer takes; a longer one would fire at once. No run's budget is longer. */
const MAX_DELAY = 2 ** 31 - 1;

/** Find the script's own frame in a stack and map it back to the line the agent wrote. */
function sites(
  file: string,
  code: string,
  map: string,
): (stack: string | undefined) => Site | undefined {
  const source = new SourceMap(JSON.parse(map));
  const lines = code.split("\n");
  const frame = new RegExp(`${file.replace(/\./g, "\\.")}:(\\d+):(\\d+)`);
  return (stack) => {
    const m = stack ? frame.exec(stack) : null;
    if (!m) return undefined;
    const origin = source.findOrigin(Number(m[1]), Number(m[2]));
    const line = ("lineNumber" in origin ? origin.lineNumber : Number(m[1])) - 1;
    if (line < 1 || line > lines.length) return undefined;
    return { line, text: lines[line - 1].trim() };
  };
}

const isObject = (u: unknown): u is object =>
  (typeof u === "object" && u !== null) || typeof u === "function";

/** What the script threw, in words. Reading it runs the script's own getters, so it may throw too. */
function describe(error: unknown): string {
  try {
    return error instanceof Error
      ? error.message
      : isObject(error) && "message" in error
        ? String(error.message)
        : format(error);
  } catch {
    return "the script threw a value that cannot be read";
  }
}

function stackOf(error: unknown): string | undefined {
  try {
    return isObject(error) && "stack" in error ? String(error.stack) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the script returned, as the reply prints it: JSON when it is data, so nothing nested is
 * left out, and a Look as its view. The JSON goes too, for the reply's fields.
 */
function printable(value: unknown): { readonly returned: string; readonly json?: unknown } {
  const printsAs = isObject(value) && Object.hasOwn(value, inspect.custom);
  try {
    const json = printsAs ? undefined : JSON.stringify(value);
    if (json !== undefined) return { returned: json, json: JSON.parse(json) };
    return {
      returned: format(value),
      json: printsAs ? JSON.parse(JSON.stringify(value)) : undefined,
    };
  } catch (e) {
    // A cycle, a BigInt, or a getter of the script's that throws.
    try {
      return { returned: format(value) };
    } catch {
      return { returned: `a value that cannot be printed (${describe(e)})` };
    }
  }
}

if (parentPort && workerData) {
  const port = parentPort;
  const init = workerData as ScriptInit;
  const send = (m: ToMain) => port.postMessage(m);
  const tell = (m: FromScript) => send([1, m]);
  const siteOf = sites(init.file, init.source, init.map);

  /**
   * Where each error a call rejected with came from. The error is made when the answer arrives,
   * outside the script's frames, so its stack cannot say; and a step's report has more lines than
   * its message.
   */
  const failures = new WeakMap<object, Failure>();
  /** The calls the script made that have no answer yet, and the sleeps it is in, with their lines. The run waits for both. */
  const calls = new Map<
    number,
    {
      readonly resolve: (value: unknown) => void;
      readonly reject: (error: Error) => void;
      readonly site?: Site;
    }
  >();
  const sleeps = new Map<object, Site | undefined>();
  let lastId = 0;
  /** Rejections nobody has handled yet. One the script handles later is taken off again. */
  const unhandled = new Map<Promise<unknown>, unknown>();
  let result: { readonly value: unknown } | { readonly error: unknown } | undefined;
  let ended = false;

  const failureOf = (error: unknown): Failure =>
    (isObject(error) && failures.get(error)) || {
      site: siteOf(stackOf(error)),
      detail: [describe(error)],
    };

  const end = () => {
    if (ended || !result) return;
    ended = true;
    // The same rejection reaches every promise chained to it; it failed once.
    const reasons = [...new Set(unhandled.values())];
    const returned = "value" in result && result.value !== undefined ? printable(result.value) : {};
    const end = {
      _tag: "End",
      ...returned,
      failure: "error" in result ? failureOf(result.error) : undefined,
      unawaited: reasons.map(failureOf),
    } as const;
    // A copy of state goes back; one that holds a function cannot travel, and the last run's stays.
    try {
      tell({ ...end, state: structuredClone(context.state) });
    } catch (e) {
      tell({ ...end, unsaved: describe(e) });
    }
  };

  /**
   * End once the script's promise has settled and nothing it started is still out. That is
   * checked a turn later: a step's answer can start the next step (`s.find(…).then((b) =>
   * s.click(b))`), and Node reports rejections nobody handled only after the turn they happen in.
   */
  const settle = () => {
    if (!result || calls.size || sleeps.size) return;
    setImmediate(() => {
      if (!calls.size && !sleeps.size) end();
    });
  };

  process.on("unhandledRejection", (reason, promise) => void unhandled.set(promise, reason));
  process.on("rejectionHandled", (promise) => void unhandled.delete(promise));
  // A callback that throws (a timer's, say) stops the script, as it would stop a Node process.
  process.on("uncaughtException", (error) => {
    if (ended) return;
    result = { error };
    end();
  });

  const call = (
    of: Owner,
    verb: string,
    args: unknown[],
    at?: { readonly site?: Site; readonly closes?: true },
  ): Promise<unknown> => {
    // After the end the thread is about to stop; nothing more goes to the session.
    if (ended) return new Promise(() => {});
    const site = at ? at.site : siteOf(new Error().stack);
    const id = ++lastId;
    try {
      tell({
        _tag: "Call",
        id,
        of,
        verb,
        args,
        site,
        ...(at?.closes ? { closes: true as const } : {}),
      });
    } catch (e) {
      // A function or a class instance cannot travel to the main thread.
      const error = new TypeError(
        `${of}.${verb} was called wrong: ${describe(e)} Pass strings, numbers, RegExps, elements from s.find and s.look, and plain objects of those.`,
      );
      failures.set(error, { site, detail: [error.message] });
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => void calls.set(id, { resolve, reject, site }));
  };

  const sleep = (ms: unknown) => {
    if (typeof ms !== "number" || !Number.isFinite(ms))
      return Promise.reject(
        new TypeError(`sleep takes milliseconds as a number, not ${format(ms)}.`),
      );
    const site = siteOf(new Error().stack);
    return new Promise<void>((done) => {
      const timer = setTimeout(
        () => {
          sleeps.delete(timer);
          done();
          settle();
        },
        Math.min(ms, MAX_DELAY),
      );
      sleeps.set(timer, site);
    });
  };

  // What the script prints, a call at a time, through Node's own console: every method, formatted as Node does.
  const printed = new Writable({
    decodeStrings: false,
    write(chunk, _encoding, done) {
      tell({ _tag: "Print", text: String(chunk) });
      done();
    },
  });

  /**
   * `s.lapse(8, async () => { … })`: the group opens, the steps run here, and the group closes
   * however they end. The function cannot travel to the main thread, so it never leaves this one.
   */
  const group =
    (verb: string) =>
    async (...args: unknown[]): Promise<unknown> => {
      const site = siteOf(new Error().stack);
      const steps = args.at(-1);
      if (typeof steps !== "function") {
        const error = new TypeError(
          `s.${verb} takes its steps last, as a function: s.${verb}(${verb === "lapse" ? "8, " : ""}async () => { await s.click(…); await s.waitFor(…); })`,
        );
        failures.set(error, { site, detail: [error.message] });
        throw error;
      }
      await call("s", verb, args.slice(0, -1), { site });
      try {
        return await (steps as () => unknown)();
      } finally {
        await call("s", verb, [], { site, closes: true });
      }
    };

  const methods = (of: Owner) =>
    Object.freeze(
      Object.fromEntries(
        init.methods[of].map((verb) => [
          verb,
          of === "s" && init.wraps.includes(verb)
            ? group(verb)
            : (...args: unknown[]) => call(of, verb, args),
        ]),
      ),
    );
  const context = vm.createContext({
    s: methods("s"),
    journal: methods("journal"),
    state: init.state,
    console: new Console({ stdout: printed, stderr: printed, colorMode: false }),
    sleep,
    // A timer still pending when the run ends never fires: the thread stops with the run.
    setTimeout: (fn: () => void, ms?: number, ...args: unknown[]) =>
      setTimeout(fn, Math.min(Number(ms) || 0, MAX_DELAY), ...args),
    clearTimeout,
    URL,
    URLSearchParams,
    structuredClone,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
  });

  port.on("message", (m: FromMain<ToScript>) => {
    // Closing. The main thread ends the thread itself when the script does not get here.
    if (m[0] === 1) return process.exit(0);
    const message = m[1];
    if (message._tag === "Ping") {
      tell({ _tag: "Pong", sleeping: [...sleeps.values()].at(-1) });
      return;
    }
    const pending = calls.get(message.id);
    if (!pending) return;
    calls.delete(message.id);
    if (message._tag === "Answer") {
      const value = message.value;
      // A Look prints as its view, which the copy from the main thread leaves out.
      if (message.printsAs !== undefined && isObject(value)) {
        const asText = { value: () => message.printsAs, enumerable: false };
        Object.defineProperties(value, { toString: asText, [inspect.custom]: asText });
      }
      pending.resolve(value);
    } else {
      const error = message.wrongCall ? new TypeError(message.message) : new Error(message.message);
      failures.set(error, { site: pending.site, detail: message.detail });
      pending.reject(error);
    }
    settle();
  });

  send([0]);
  try {
    const main = new vm.Script(init.code, { filename: init.file }).runInContext(
      context,
    ) as Promise<unknown>;
    main.then(
      (value) => {
        result = { value };
        settle();
      },
      (error: unknown) => {
        result = { error };
        settle();
      },
    );
  } catch (error) {
    result = { error };
    settle();
  }
}
