/**
 * The daemon's side of the protocol: its commands one at a time on a loopback port. Apart from
 * `protocol.ts` so that a CLI, which only calls the daemon, never loads an HTTP server.
 */
import { createServer } from "node:http";
import { Context, Effect, Fiber, Layer, Semaphore } from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { SessionError, SessionTimeout } from "./errors.js";
import { RPC_PATH, SessionRpcs } from "./protocol.js";

/**
 * Runs commands one at a time, because they share a page, each within its budget. Out of time, a
 * command is answered and stopped, and the next one starts at once.
 */
export class CommandQueue extends Context.Service<
  CommandQueue,
  {
    readonly run: <A, E, R>(
      what: string,
      budgetMs: number,
      command: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | SessionError, R>;
  }
>()("screenplay/protocol/CommandQueue") {
  /** `timedOut` words the failure when it happens, so it can say where the page is by then. */
  static readonly layer = (
    timedOut: (what: string, budgetMs: number) => string,
  ): Layer.Layer<CommandQueue> =>
    Layer.effect(
      CommandQueue,
      Effect.gen(function* () {
        const permit = yield* Semaphore.make(1);
        const scope = yield* Effect.scope;
        return CommandQueue.of({
          run: (what, budgetMs, command) =>
            command.pipe(
              Effect.timeoutOrElse({
                duration: budgetMs,
                orElse: () =>
                  Effect.failSync(
                    () =>
                      new SessionError({
                        reason: new SessionTimeout({
                          message: timedOut(what, budgetMs),
                          timeoutMs: budgetMs,
                        }),
                      }),
                  ),
              }),
              permit.withPermit,
              // A command runs on when its caller goes away (a Ctrl-C'd CLI): stopped halfway, it
              // would leave a step taken but not journaled. Only its budget, or the daemon
              // stopping, interrupts it.
              Effect.forkIn(scope),
              Effect.flatMap(Fiber.join),
            ),
        });
      }),
    );
}

/**
 * The control port: any free loopback port. Commands find it in the session file, and port + 1
 * could be the debugging port of a session on the next port.
 */
export const layerHttp = NodeHttpServer.layerServer(createServer, {
  port: 0,
  host: "127.0.0.1",
  // Stopping waits for no command: each is interrupted where it is, as SIGTERM always did.
  disablePreemptiveShutdown: true,
});

/** Serves the group on the `HttpServer`, with the handlers it is provided. */
export const layerServe = Layer.effectDiscard(
  Effect.gen(function* () {
    const rpc = yield* RpcServer.toHttpEffect(SessionRpcs, { disableTracing: true });
    yield* HttpServer.serveEffect()(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.method === "GET" && request.url === "/health")
          return HttpServerResponse.jsonUnsafe({ ok: true });
        if (request.method === "POST" && request.url === RPC_PATH) return yield* rpc;
        // An older screenplay posts its command to /do, /look, ... and reads `lines`.
        return HttpServerResponse.jsonUnsafe({
          ok: false,
          lines: [
            "This session was started by a newer screenplay. Run `screenplay session stop` and start it again.",
          ],
        });
      }).pipe(
        // A client that goes away stops only its wait for the answer (see CommandQueue), and
        // shutdown waits for no request.
        Effect.interruptible,
      ),
    );
  }),
).pipe(Layer.provide(RpcSerialization.layerJson));

/** The port the server listens on. */
export const serverPort = Effect.map(HttpServer.HttpServer, ({ address }) =>
  "port" in address ? address.port : 0,
);
