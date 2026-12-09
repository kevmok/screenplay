/**
 * A connection to an Electron app's Node inspector: the main process, where the hook lives. It
 * speaks the same protocol as CDP, over Node's own WebSocket, so it needs no dependency.
 */
import { Effect, Scope } from "effect";
import { BrowserError, messageOf } from "../errors.js";

/** An inspector event, such as `Debugger.paused`. */
export interface InspectorEvent {
  method: string;
  params: Record<string, unknown>;
}

export interface Inspector {
  /** One protocol call, answered within `timeoutMs`. */
  readonly send: (
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ) => Effect.Effect<Record<string, unknown>, BrowserError>;
  /** Listen to events until the returned function is called. */
  readonly on: (listener: (event: InspectorEvent) => void) => () => void;
  /**
   * Evaluate an expression in the main process and return its value, awaited when it is a
   * promise. What it throws fails with its message.
   */
  readonly evaluate: (
    expression: string,
    timeoutMs?: number,
  ) => Effect.Effect<unknown, BrowserError>;
  /** False once the app has gone, or the connection with it. */
  readonly open: () => boolean;
  readonly close: () => void;
}

/** How long a main-process call has unless it says otherwise. The calls are all quick. */
const CALL_MS = 10_000;

/** The thrown value's description in an evaluation's reply, when it threw. */
const thrown = (reply: Record<string, unknown>): string | undefined => {
  const details = reply.exceptionDetails as
    | { text?: string; exception?: { description?: string } }
    | undefined;
  return details ? (details.exception?.description ?? details.text ?? "an exception") : undefined;
};

/** Connect to the inspector at `url`. Closing the scope closes the connection. */
export const connectInspector = Effect.fn("Electron.connectInspector")(function* (
  url: string,
): Effect.fn.Return<Inspector, BrowserError, Scope.Scope> {
  const ws = yield* Effect.acquireRelease(
    Effect.callback<WebSocket, BrowserError>((resume) => {
      const socket = new WebSocket(url);
      socket.onopen = () => resume(Effect.succeed(socket));
      socket.onerror = (e) =>
        resume(
          Effect.fail(
            new BrowserError({
              message: `Could not connect to the app's inspector at ${url}: ${messageOf((e as ErrorEvent).error ?? e.type)}`,
            }),
          ),
        );
    }),
    (socket) => Effect.sync(() => socket.close()),
  );
  let id = 0;
  let open = true;
  const pending = new Map<number, (reply: { result?: unknown; error?: unknown }) => void>();
  const listeners = new Set<(event: InspectorEvent) => void>();
  ws.onmessage = (m) => {
    const msg = JSON.parse(String(m.data)) as {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: unknown;
    };
    if (msg.id !== undefined) pending.get(msg.id)?.(msg);
    else if (msg.method)
      for (const l of listeners) l({ method: msg.method, params: msg.params ?? {} });
  };
  ws.onclose = () => {
    open = false;
    // Every call still waiting gets its answer: the app is gone.
    for (const done of pending.values()) done({ error: { message: "the app closed" } });
  };

  const send: Inspector["send"] = (method, params = {}, timeoutMs = CALL_MS) =>
    Effect.callback<Record<string, unknown>, BrowserError>((resume) => {
      if (!open)
        return resume(
          Effect.fail(new BrowserError({ message: `The app has closed, so ${method} can't run.` })),
        );
      const n = ++id;
      pending.set(n, (reply) => {
        pending.delete(n);
        resume(
          reply.error
            ? Effect.fail(
                new BrowserError({
                  message: `The app's main process refused ${method}: ${JSON.stringify(reply.error)}`,
                }),
              )
            : Effect.succeed((reply.result ?? {}) as Record<string, unknown>),
        );
      });
      ws.send(JSON.stringify({ id: n, method, params }));
      return Effect.sync(() => void pending.delete(n));
    }).pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () =>
          Effect.fail(
            new BrowserError({
              message: `The app's main process did not answer ${method} within ${timeoutMs / 1000}s.`,
            }),
          ),
      }),
    );

  const evaluate: Inspector["evaluate"] = (expression, timeoutMs) =>
    Effect.flatMap(
      send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, timeoutMs),
      (reply) => {
        const error = thrown(reply);
        return error
          ? Effect.fail(
              new BrowserError({
                message: `The app's main process threw: ${error.split("\n")[0]}`,
              }),
            )
          : Effect.succeed((reply.result as { value?: unknown } | undefined)?.value);
      },
    );

  return {
    send,
    on: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    evaluate,
    open: () => open,
    close: () => ws.close(),
  };
});

export { thrown as thrownBy };
