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
      /** False when the run ended via an uncaughtException, so the pool recycles this thread. */
      readonly clean?: boolean;
      /** True when the script mutated any exposed host constructor or prototype, so the pool recycles this thread. */
      readonly tainted?: boolean;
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

/** Envelope messages between a reusable warm worker thread and the main thread's pool adapter. */
export type MainToWorker =
  | { readonly _tag: "Run"; readonly runId: number; readonly init: ScriptInit }
  | { readonly _tag: "ToScript"; readonly runId: number; readonly message: ToScript }
  | { readonly _tag: "Reset"; readonly runId: number }
  | { readonly _tag: "Shutdown" };

export type WorkerToMain =
  | { readonly _tag: "Ready"; readonly runId: number }
  | { readonly _tag: "FromScript"; readonly runId: number; readonly message: FromScript };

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

interface ActiveRun {
  readonly runId: number;
  readonly onMessage: (message: ToScript) => void;
  readonly onUnhandledRejection: (reason: unknown, promise: Promise<unknown>) => void;
  readonly onRejectionHandled: (promise: Promise<unknown>) => void;
  readonly onUncaughtException: (error: unknown) => void;
  readonly cleanup: () => void;
}

const isCodeModeWorker =
  parentPort !== null &&
  typeof workerData === "object" &&
  workerData !== null &&
  (workerData as { readonly screenplayCodeModeWorker?: unknown }).screenplayCodeModeWorker === true;

interface ObjectSnapshot {
  readonly target: object;
  readonly proto: object | null;
  readonly extensible: boolean;
  readonly descriptors: ReadonlyMap<string | symbol, PropertyDescriptor>;
}

/**
 * Snapshot own property descriptors, prototype link, and extensibility of every exposed host
 * constructor, prototype, method function, and reachable core intrinsic. Checked at the end of
 * each run so any prototype pollution (e.g. `URL.prototype.evil = 1`) taints and recycles the
 * warm worker instead of leaking into the next run.
 */
function createHostIntegrityCheck(): () => boolean {
  const seen = new Set<object>();
  const addChain = (obj: unknown, includeMethodObjects = false) => {
    let cur: unknown = obj;
    while (isObject(cur) && !seen.has(cur)) {
      seen.add(cur);
      if (includeMethodObjects) {
        for (const key of Reflect.ownKeys(cur)) {
          const desc = Reflect.getOwnPropertyDescriptor(cur, key);
          if (!desc) continue;
          if (typeof desc.value === "function") seen.add(desc.value);
          if (typeof desc.get === "function") seen.add(desc.get);
          if (typeof desc.set === "function") seen.add(desc.set);
        }
      }
      cur = Reflect.getPrototypeOf(cur);
    }
  };

  const exposedRoots: unknown[] = [
    URL,
    URL.prototype,
    URLSearchParams,
    URLSearchParams.prototype,
    Object.getPrototypeOf(new URLSearchParams().entries()),
    TextEncoder,
    TextEncoder.prototype,
    TextDecoder,
    TextDecoder.prototype,
    structuredClone,
    atob,
    btoa,
    Console,
    Console.prototype,
  ];
  for (const root of exposedRoots) addChain(root, true);

  const webAndCoreRoots: unknown[] = [
    Object,
    Object.prototype,
    Function,
    Function.prototype,
    Array,
    Array.prototype,
    Promise,
    Promise.prototype,
    Error,
    Error.prototype,
    TypeError,
    TypeError.prototype,
    Uint8Array,
    Uint8Array.prototype,
    ArrayBuffer,
    ArrayBuffer.prototype,
    Date,
    Date.prototype,
    Map,
    Map.prototype,
    Set,
    Set.prototype,
    globalThis.AbortController,
    globalThis.AbortController?.prototype,
    globalThis.AbortSignal,
    globalThis.AbortSignal?.prototype,
    globalThis.Blob,
    globalThis.Blob?.prototype,
    globalThis.File,
    globalThis.File?.prototype,
    globalThis.FormData,
    globalThis.FormData?.prototype,
    globalThis.Headers,
    globalThis.Headers?.prototype,
    globalThis.Request,
    globalThis.Request?.prototype,
    globalThis.Response,
    globalThis.Response?.prototype,
    globalThis.Event,
    globalThis.Event?.prototype,
    globalThis.EventTarget,
    globalThis.EventTarget?.prototype,
    globalThis.DOMException,
    globalThis.DOMException?.prototype,
    globalThis.ReadableStream,
    globalThis.ReadableStream?.prototype,
    globalThis.WritableStream,
    globalThis.WritableStream?.prototype,
    globalThis.TransformStream,
    globalThis.TransformStream?.prototype,
  ];
  for (const root of webAndCoreRoots) addChain(root, false);

  const snapshots: ObjectSnapshot[] = [];
  for (const target of seen) {
    const descriptors = new Map<string | symbol, PropertyDescriptor>();
    for (const key of Reflect.ownKeys(target)) {
      const desc = Reflect.getOwnPropertyDescriptor(target, key);
      if (desc) descriptors.set(key, desc);
    }
    snapshots.push({
      target,
      proto: Reflect.getPrototypeOf(target),
      extensible: Reflect.isExtensible(target),
      descriptors,
    });
  }

  return () => {
    for (const snap of snapshots) {
      if (Reflect.getPrototypeOf(snap.target) !== snap.proto) return true;
      if (Reflect.isExtensible(snap.target) !== snap.extensible) return true;
      const keys = Reflect.ownKeys(snap.target);
      if (keys.length !== snap.descriptors.size) return true;
      for (const key of keys) {
        const orig = snap.descriptors.get(key);
        if (!orig) return true;
        const cur = Reflect.getOwnPropertyDescriptor(snap.target, key);
        if (
          !cur ||
          !Object.is(cur.value, orig.value) ||
          cur.get !== orig.get ||
          cur.set !== orig.set ||
          cur.writable !== orig.writable ||
          cur.enumerable !== orig.enumerable ||
          cur.configurable !== orig.configurable
        ) {
          return true;
        }
      }
    }
    return false;
  };
}

if (isCodeModeWorker && parentPort) {
  const port = parentPort;
  const post = (m: WorkerToMain) => port.postMessage(m);
  const isHostStateTainted = createHostIntegrityCheck();
  let activeRun: ActiveRun | null = null;

  process.on("unhandledRejection", (reason, promise) => {
    activeRun?.onUnhandledRejection(reason, promise);
  });
  process.on("rejectionHandled", (promise) => {
    activeRun?.onRejectionHandled(promise);
  });
  // A callback that throws (a timer's, say) stops the active script, as it would stop a Node process.
  // Between runs, exit so the pool discards a compromised idle worker.
  process.on("uncaughtException", (error) => {
    if (activeRun) activeRun.onUncaughtException(error);
    else process.exit(1);
  });

  const startRun = (runId: number, init: ScriptInit) => {
    activeRun?.cleanup();
    const tell = (message: FromScript) => post({ _tag: "FromScript", runId, message });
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
    const sleeps = new Map<ReturnType<typeof setTimeout>, Site | undefined>();
    /** Every script `setTimeout` handle so pending timers are cleared as soon as the run ends. */
    const timers = new Set<ReturnType<typeof setTimeout>>();
    let lastId = 0;
    /** Rejections nobody has handled yet. One the script handles later is taken off again. */
    const unhandled = new Map<Promise<unknown>, unknown>();
    let result: { readonly value: unknown } | { readonly error: unknown } | undefined;
    let ended = false;

    const cleanup = () => {
      ended = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const t of sleeps.keys()) clearTimeout(t);
      sleeps.clear();
      calls.clear();
      unhandled.clear();
      if (activeRun?.runId === runId) activeRun = null;
    };

    const failureOf = (error: unknown): Failure =>
      (isObject(error) && failures.get(error)) || {
        site: siteOf(stackOf(error)),
        detail: [describe(error)],
      };

    const end = (clean = true) => {
      if (ended || !result) return;
      ended = true;
      // The same rejection reaches every promise chained to it; it failed once.
      const reasons = [...new Set(unhandled.values())];
      const returned =
        "value" in result && result.value !== undefined ? printable(result.value) : {};
      const tainted = isHostStateTainted();
      const endMsg = {
        _tag: "End",
        ...returned,
        failure: "error" in result ? failureOf(result.error) : undefined,
        unawaited: reasons.map(failureOf),
        clean: clean && !tainted,
        ...(tainted ? { tainted: true as const } : {}),
      } as const;
      // A copy of state goes back; one that holds a function cannot travel, and the last run's stays.
      let cloned: { readonly state: unknown } | { readonly unsaved: string };
      try {
        cloned = { state: structuredClone(context.state) };
      } catch (e) {
        cloned = { unsaved: describe(e) };
      }
      cleanup();
      tell({ ...endMsg, ...cloned });
    };

    /**
     * End once the script's promise has settled and nothing it started is still out. That is
     * checked a turn later: a step's answer can start the next step (`s.find(…).then((b) =>
     * s.click(b))`), and Node reports rejections nobody handled only after the turn they happen in.
     */
    const settle = () => {
      if (ended || !result || calls.size || sleeps.size) return;
      setImmediate(() => {
        if (!ended && !calls.size && !sleeps.size) end(true);
      });
    };

    const call = (
      of: Owner,
      verb: string,
      args: unknown[],
      at?: { readonly site?: Site; readonly closes?: true },
    ): Promise<unknown> => {
      // After the end nothing more goes to the session.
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
      if (ended) return new Promise<void>(() => {});
      const site = siteOf(new Error().stack);
      return new Promise<void>((done) => {
        const timer = setTimeout(
          () => {
            sleeps.delete(timer);
            if (ended) return;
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
        if (!ended) tell({ _tag: "Print", text: String(chunk) });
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
      // Every timer is tracked and cleared when the run ends so pending timers never fire across runs.
      setTimeout: (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        if (ended) return 0 as unknown as ReturnType<typeof setTimeout>;
        const t = setTimeout(
          (...a: unknown[]) => {
            timers.delete(t);
            if (!ended) fn(...a);
          },
          Math.min(Number(ms) || 0, MAX_DELAY),
          ...args,
        );
        timers.add(t);
        return t;
      },
      clearTimeout: (t: ReturnType<typeof setTimeout>) => {
        timers.delete(t);
        clearTimeout(t);
      },
      URL,
      URLSearchParams,
      structuredClone,
      TextEncoder,
      TextDecoder,
      atob,
      btoa,
    });

    activeRun = {
      runId,
      onMessage: (message) => {
        if (ended) return;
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
          const error = message.wrongCall
            ? new TypeError(message.message)
            : new Error(message.message);
          failures.set(error, { site: pending.site, detail: message.detail });
          pending.reject(error);
        }
        settle();
      },
      onUnhandledRejection: (reason, promise) => {
        if (!ended) unhandled.set(promise, reason);
      },
      onRejectionHandled: (promise) => {
        unhandled.delete(promise);
      },
      onUncaughtException: (error) => {
        if (ended) return;
        result = { error };
        end(false);
      },
      cleanup,
    };

    post({ _tag: "Ready", runId });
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
  };

  port.on("message", (msg: MainToWorker) => {
    switch (msg._tag) {
      case "Run":
        startRun(msg.runId, msg.init);
        break;
      case "ToScript":
        if (activeRun?.runId === msg.runId) activeRun.onMessage(msg.message);
        break;
      case "Reset":
        if (activeRun?.runId === msg.runId) activeRun.cleanup();
        break;
      case "Shutdown":
        activeRun?.cleanup();
        process.exit(0);
    }
  });
}
