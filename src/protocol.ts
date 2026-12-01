/**
 * The session daemon's commands, as one RPC group. The daemon serves it over HTTP on its control
 * port, loopback only (`protocol-server.ts`). `screenplay do`, `look`, the journal, export and a
 * session take's capture all call it through the client at the bottom, so both ends check every
 * message against the same schemas.
 */
import { Context, Effect, Layer, Schema } from "effect";
import type { Scope } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { Rpc, RpcClient, RpcGroup, RpcSerialization } from "effect/rpc";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { BrowserError, SessionError } from "./errors.js";
import { CaptureConfig } from "./schema/config.js";
import { FrameIndexEntry } from "./schema/manifest.js";

/** Where the group is served. Any other path answers in the reply shape older screenplays read. */
export const RPC_PATH = "/";

/** How long a command may take unless it says otherwise, as the daemon has always allowed. */
export const DEFAULT_BUDGET_MS = 45_000;

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/** What a command prints, and the numbered screenshot that goes with it. */
export const Reply = Schema.Struct({
  ok: Schema.Boolean,
  lines: Schema.mutable(Schema.Array(Schema.String)),
  /** The numbered screenshot for this reply, when there is one. */
  view: Schema.optional(Schema.String),
});
export type Reply = typeof Reply.Type;

/** Milliseconds the command may take, on top of its own wait. */
const budget = Schema.optional(Schema.Number);

/** The verbs `screenplay do` takes, in the order its "Unknown verb" message lists them. */
export const DO_VERBS = ["goto", "click", "type", "press", "hover", "scroll", "scroll-to", "wait-for", "wait-url", "wait", "zoom", "zoom-out", "spotlight", "spotlight-off", "caption", "sound", "mark"] as const;
export type DoVerb = (typeof DO_VERBS)[number];
export const isDoVerb = (verb: string): verb is DoVerb => (DO_VERBS as readonly string[]).includes(verb);

/** `screenplay do <verb> [args...]`. */
export const DoRequest = Schema.Struct({
  verb: Schema.String,
  args: Schema.optional(Schema.Array(Schema.String)),
  role: Schema.optional(Schema.String),
  nth: Schema.optional(Schema.Number),
  /** For wait-for and wait-url. It extends the budget by as much. */
  timeout: Schema.optional(Schema.Number),
  gone: Schema.optional(Schema.Boolean),
  budget,
});
export type DoRequest = typeof DoRequest.Type;

export const LookRequest = Schema.Struct({
  role: Schema.optional(Schema.String),
  filter: Schema.optional(Schema.String),
  all: Schema.optional(Schema.Boolean),
  budget,
});
export type LookRequest = typeof LookRequest.Type;

export const JournalRequest = Schema.Struct({
  action: Schema.optional(Schema.Literals(["drop", "keep", "setup", "clear"])),
  ids: Schema.optional(Schema.Array(Schema.Number)),
  budget,
});
export type JournalRequest = typeof JournalRequest.Type;

export const ExportRequest = Schema.Struct({
  file: Schema.String,
  name: Schema.optional(Schema.String),
  from: Schema.optional(Schema.String),
  verify: Schema.optional(Schema.Boolean),
  force: Schema.optional(Schema.Boolean),
  /** What the exported scenario imports screenplay from. */
  pkg: Schema.String,
  budget,
});
export type ExportRequest = typeof ExportRequest.Type;

/** `screenplay mark <name>`: a `do mark`, journaled the same way. */
export const MarkRequest = Schema.Struct({ name: Schema.String, budget });
export type MarkRequest = typeof MarkRequest.Type;

export const CaptureStartRequest = Schema.Struct({
  /** The CDP target id of the record tab. */
  target: Schema.String,
  /** Where the daemon writes the frames, for the take to read. */
  dir: Schema.String,
  cfg: Schema.optional(CaptureConfig),
});
export const CaptureStarted = Schema.Struct({
  id: Schema.String,
  /** The capture's clock origin, as Date.now() on this machine. */
  origin: Schema.Number,
});
export const CaptureRequest = Schema.Struct({ id: Schema.String });
const Frames = Schema.mutable(Schema.Array(FrameIndexEntry));
export const CaptureWritten = Schema.Struct({ frames: Frames });
export const CaptureStopped = Schema.Struct({
  frames: Frames,
  frameSize: Schema.NullOr(Schema.Struct({ width: Schema.Number, height: Schema.Number })),
});

// Commands share one page, so they fail only by running out of time; anything else that goes
// wrong is in the reply's lines. Capture fails when its tab or capture is gone.
export class SessionRpcs extends RpcGroup.make(
  Rpc.make("Do", { payload: DoRequest, success: Reply, error: SessionError }),
  Rpc.make("Look", { payload: LookRequest, success: Reply, error: SessionError }),
  Rpc.make("Journal", { payload: JournalRequest, success: Reply, error: SessionError }),
  Rpc.make("Export", { payload: ExportRequest, success: Reply, error: SessionError }),
  Rpc.make("Mark", { payload: MarkRequest, success: Reply, error: SessionError }),
  Rpc.make("CaptureStart", { payload: CaptureStartRequest, success: CaptureStarted, error: BrowserError }),
  Rpc.make("CaptureWritten", { payload: CaptureRequest, success: CaptureWritten, error: BrowserError }),
  Rpc.make("CaptureStop", { payload: CaptureRequest, success: CaptureStopped, error: BrowserError }),
) {}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export type SessionRpcClient = RpcClient.FromGroup<typeof SessionRpcs, RpcClientError>;

/** A typed client for the daemon on `controlPort`. */
export class SessionClient extends Context.Service<SessionClient, SessionRpcClient>()("screenplay/protocol/SessionClient") {
  static readonly layer = (controlPort: number): Layer.Layer<SessionClient> =>
    Layer.effect(SessionClient, RpcClient.make(SessionRpcs, { disableTracing: true })).pipe(
      Layer.provide(
        Layer.effect(
          RpcClient.Protocol,
          Effect.flatMap(HttpClient.HttpClient, (client) =>
            RpcClient.makeProtocolHttp(
              client.pipe(
                HttpClient.mapRequest(HttpClientRequest.prependUrl(`http://127.0.0.1:${controlPort}${RPC_PATH}`)),
                // A daemon only answers with an error status as it stops: the reply never comes.
                HttpClient.filterStatusOk,
              ),
            ),
          ),
        ),
      ),
      Layer.provide(RpcSerialization.layerJson),
      // node:http rather than fetch, which gives up on a reply that takes over 300s: a
      // `wait-for` may take longer, and the daemon's own budget ends every command. Its agent
      // keeps no connection open, so a CLI exits as soon as it has its reply.
      Layer.provide(NodeHttpClient.layerNodeHttp),
    );
}

/** A client for one call, in the caller's scope. */
export const makeSessionClient = (controlPort: number): Effect.Effect<SessionRpcClient, never, Scope.Scope> =>
  Effect.map(Layer.build(SessionClient.layer(controlPort)), Context.get(SessionClient));
