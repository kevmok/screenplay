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

/**
 * A wait in milliseconds. The daemon gives a command its timeout plus its budget, so NaN or a
 * negative in either would stop the command as soon as it starts, and blame the page.
 */
export const Millis = Schema.Number.check(
  Schema.isFinite().abort(),
  Schema.isGreaterThanOrEqualTo(0),
);

/** Which of several equally good matches: 1 is the best one. */
export const Nth = Schema.Number.check(Schema.isInt().abort(), Schema.isGreaterThanOrEqualTo(1));

/** Milliseconds the command may take, on top of its own wait. */
const budget = Schema.optional(
  Schema.Number.check(Schema.isFinite().abort(), Schema.isGreaterThan(0)),
);

/** The verbs `screenplay do` takes, in the order its "Unknown verb" message lists them. */
export const DO_VERBS = [
  "goto",
  "click",
  "type",
  "press",
  "hover",
  "scroll",
  "scroll-to",
  "wait-for",
  "wait-url",
  "wait",
  "zoom",
  "zoom-out",
  "spotlight",
  "spotlight-off",
  "caption",
  "say",
  "sound",
  "mark",
  "dblclick",
  "drag",
  "select",
  "upload",
  "lapse",
  "trim",
  "end",
  "redact",
  "unredact",
  "callout",
  "callout-off",
  "right-click",
  "menu",
  "set-value",
  "select-all",
  "set-range",
  "increment",
  "decrement",
] as const;
export type DoVerb = (typeof DO_VERBS)[number];
export const isDoVerb = (verb: string): verb is DoVerb =>
  (DO_VERBS as readonly string[]).includes(verb);

/**
 * An element a code-mode script took from a look, as a step's target. It is found again by role
 * and name, nearest where it was, so it holds when the page has changed since. Its number is not
 * sent: numbers change from view to view, and a step never journals one.
 */
export const ElementRef = Schema.Struct({
  role: Schema.String,
  name: Schema.String,
  x: Schema.Finite,
  y: Schema.Finite,
});
export type ElementRef = typeof ElementRef.Type;

/** A scenario's `{ role, name }` target, as a code-mode script writes it. */
export const RoleTargetRef = Schema.Struct({
  role: Schema.String,
  name: Schema.String,
  exact: Schema.optional(Schema.Boolean),
  nth: Schema.optional(Nth),
  near: Schema.optional(Schema.String),
});

/** A scenario's `{ text }` target, as a code-mode script writes it. */
export const TextTargetRef = Schema.Struct({
  text: Schema.String,
  exact: Schema.optional(Schema.Boolean),
  nth: Schema.optional(Nth),
  near: Schema.optional(Schema.String),
});

/** A scenario's `{ id }` target (native developer id: AXIdentifier / AutomationId). */
export const IdTargetRef = Schema.Struct({
  id: Schema.String,
});

/**
 * A scenario's own target, from a script. The step finds it as the recording will, waiting for it
 * as a scenario does, and is journaled with it as written: the export then replays what the
 * rehearsal proved.
 */
export const TargetRef = Schema.Union([IdTargetRef, RoleTargetRef, TextTargetRef]);
export type TargetRef = typeof TargetRef.Type;

/** Which option `select` picks: its value or label, or by label, value or place from 0. */
export const SelectOptionRef = Schema.Union([
  Schema.String,
  Schema.Struct({ label: Schema.String }),
  Schema.Struct({ value: Schema.String }),
  Schema.Struct({ index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
]);

/** `screenplay do <verb> [args...]`. */
export const DoRequest = Schema.Struct({
  verb: Schema.String,
  args: Schema.optional(Schema.Array(Schema.String)),
  role: Schema.optional(Schema.String),
  nth: Schema.optional(Nth),
  /** Takes the place of the target in `args`, which then only names it for a reader. */
  element: Schema.optional(ElementRef),
  /** The same, for a scenario's `{ role, name }` or `{ text }` target. */
  target: Schema.optional(TargetRef),
  /** For wait-for and wait-url. It extends the budget by as much. */
  timeout: Schema.optional(Millis),
  gone: Schema.optional(Schema.Boolean),
  /** For drag: where it ends, as `element` and `target` say where it starts. */
  toElement: Schema.optional(ElementRef),
  toTarget: Schema.optional(TargetRef),
  /** For select: the option, which then takes the place of the second arg. */
  option: Schema.optional(SelectOptionRef),
  /**
   * false: skip taking/drawing the numbered view screenshot for this step (used by code-mode
   * intermediate steps and callers passing screenshot: false).
   */
  view: Schema.optional(Schema.Boolean),
  /**
   * false: skip the post-step settle & unchanged-click wait (e.g. when the next script step is
   * waitFor/waitUrl or the caller knows no DOM diff will occur).
   */
  settle: Schema.optional(Schema.Boolean),
  budget,
});
export type DoRequest = typeof DoRequest.Type;

export const LookRequest = Schema.Struct({
  role: Schema.optional(Schema.String),
  filter: Schema.optional(Schema.String),
  all: Schema.optional(Schema.Boolean),
  /**
   * false: no numbered screenshot, and page errors stay queued for the next reply that shows
   * them. For a caller that only reads the elements, as code mode's `s.find` does.
   */
  view: Schema.optional(Schema.Boolean),
  budget,
});
export type LookRequest = typeof LookRequest.Type;

/** One numbered element of a look, as data. It is the line the view text prints for it, in fields. */
export const PageElement = Schema.Struct({
  /** The number drawn on the view. It changes from view to view; role and name are what last. */
  number: Schema.Finite,
  role: Schema.String,
  name: Schema.String,
  /** The landmark it sits in, as the view groups it: `nav "Project"`, `main`, `dialog "Create"`, or `page`. */
  region: Schema.String,
  box: Schema.Struct({
    x: Schema.Finite,
    y: Schema.Finite,
    width: Schema.Finite,
    height: Schema.Finite,
  }),
  disabled: Schema.Boolean,
  /** A field's value or a select's choice, cut to 30 characters as the view shows it. A password reads "••••". */
  value: Schema.optional(Schema.String),
  checked: Schema.optional(Schema.Union([Schema.Boolean, Schema.Literal("mixed")])),
  expanded: Schema.optional(Schema.Boolean),
  selected: Schema.optional(Schema.Boolean),
  pressed: Schema.optional(Schema.Boolean),
  current: Schema.optional(Schema.Boolean),
  href: Schema.optional(Schema.String),
  /** What sits on top of its centre and would take a click there. */
  covered: Schema.optional(Schema.String),
  offscreen: Schema.optional(Schema.Literals(["above", "below", "left", "right"])),
  /** How many options a native select has. */
  options: Schema.optional(Schema.Finite),
  /** It is a file input, or the control that shows for one: s.upload takes it. */
  upload: Schema.optional(Schema.Boolean),
});
export type PageElement = typeof PageElement.Type;

/** The page a look read, as data, from the same observation as its lines. */
export const LookPage = Schema.Struct({
  url: Schema.String,
  title: Schema.String,
  /** The open dialog's name. What is behind it is left out of `elements`. */
  dialog: Schema.optional(Schema.String),
  elements: Schema.mutable(Schema.Array(PageElement)),
});
export type LookPage = typeof LookPage.Type;

/** A look's reply: the lines it always had, and the page as data, which older clients do not read. */
export const LookReply = Schema.Struct({ ...Reply.fields, page: Schema.optional(LookPage) });
export type LookReply = typeof LookReply.Type;

export const JournalRequest = Schema.Struct({
  action: Schema.optional(Schema.Literals(["drop", "keep", "setup", "clear"])),
  ids: Schema.optional(Schema.Array(Schema.Finite)),
  budget,
});
export type JournalRequest = typeof JournalRequest.Type;

/** Where a journaled step lands in the export, as `screenplay journal` lists it. */
export const JOURNAL_LANDS = [
  "explore",
  "setup",
  "record",
  "detour",
  "drop",
  "failed",
  "mark",
] as const;

/** One journaled step, as data: the line `screenplay journal` prints for it, in fields. */
export const JournalLine = Schema.Struct({
  id: Schema.Finite,
  code: Schema.String,
  lands: Schema.Literals(JOURNAL_LANDS),
  /** For a step inside a lapse or a trim: the id of the step that opened it. */
  group: Schema.optional(Schema.Finite),
});
export type JournalLine = typeof JournalLine.Type;

/** The journal's reply: its lines, and the same steps as data, which older clients do not read. */
export const JournalReply = Schema.Struct({
  ...Reply.fields,
  entries: Schema.optional(Schema.Array(JournalLine)),
});
export type JournalReply = typeof JournalReply.Type;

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

/** The file an export wrote, and how many steps went into its setup and its recording. */
export const ExportWritten = Schema.Struct({
  file: Schema.String,
  setup: Schema.Finite,
  steps: Schema.Finite,
  verified: Schema.Boolean,
});

/** An export's reply: its lines, and what it wrote, when it wrote a file. */
export const ExportReply = Schema.Struct({
  ...Reply.fields,
  written: Schema.optional(ExportWritten),
});
export type ExportReply = typeof ExportReply.Type;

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
  origin: Schema.Finite,
});
export const CaptureRequest = Schema.Struct({ id: Schema.String });
export const CaptureSetWritingRequest = Schema.Struct({ id: Schema.String, on: Schema.Boolean });
export const CaptureActivity = Schema.Struct({
  /** Wall-clock ms (`Date.now()`) when the capture most recently received a frame (0 if none yet). */
  lastFrameWallMs: Schema.Finite,
});
export const HealthReply = Schema.Struct({ ok: Schema.Boolean });
const Frames = Schema.mutable(Schema.Array(FrameIndexEntry));
export const CaptureWritten = Schema.Struct({ frames: Frames });
export const CaptureStopped = Schema.Struct({
  frames: Frames,
  frameSize: Schema.NullOr(Schema.Struct({ width: Schema.Finite, height: Schema.Finite })),
});

// Commands share one page, so they fail only by running out of time; anything else that goes
// wrong is in the reply's lines. Capture fails when its tab or capture is gone.
export class SessionRpcs extends RpcGroup.make(
  Rpc.make("Health", { success: HealthReply }),
  Rpc.make("Shutdown", { success: Schema.Void }),
  Rpc.make("Do", { payload: DoRequest, success: Reply, error: SessionError }),
  Rpc.make("Look", { payload: LookRequest, success: LookReply, error: SessionError }),
  Rpc.make("Journal", { payload: JournalRequest, success: JournalReply, error: SessionError }),
  Rpc.make("Export", { payload: ExportRequest, success: ExportReply, error: SessionError }),
  Rpc.make("Mark", { payload: MarkRequest, success: Reply, error: SessionError }),
  Rpc.make("CaptureStart", {
    payload: CaptureStartRequest,
    success: CaptureStarted,
    error: BrowserError,
  }),
  Rpc.make("CaptureSetWriting", {
    payload: CaptureSetWritingRequest,
    success: Schema.Void,
    error: BrowserError,
  }),
  Rpc.make("CaptureActivity", {
    payload: CaptureRequest,
    success: CaptureActivity,
    error: BrowserError,
  }),
  Rpc.make("CaptureWritten", {
    payload: CaptureRequest,
    success: CaptureWritten,
    error: BrowserError,
  }),
  Rpc.make("CaptureStop", {
    payload: CaptureRequest,
    success: CaptureStopped,
    error: BrowserError,
  }),
) {}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export type SessionRpcClient = RpcClient.FromGroup<typeof SessionRpcs, RpcClientError>;

/** A typed client for the daemon on `controlPort`. */
export class SessionClient extends Context.Service<SessionClient, SessionRpcClient>()(
  "screenplay/protocol/SessionClient",
) {
  static readonly layer = (controlPort: number): Layer.Layer<SessionClient> =>
    Layer.effect(SessionClient, RpcClient.make(SessionRpcs, { disableTracing: true })).pipe(
      Layer.provide(
        Layer.effect(
          RpcClient.Protocol,
          Effect.flatMap(HttpClient.HttpClient, (client) =>
            RpcClient.makeProtocolHttp(
              client.pipe(
                HttpClient.mapRequest(
                  HttpClientRequest.prependUrl(`http://127.0.0.1:${controlPort}${RPC_PATH}`),
                ),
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
export const makeSessionClient = (
  controlPort: number,
): Effect.Effect<SessionRpcClient, never, Scope.Scope> =>
  Effect.map(Layer.build(SessionClient.layer(controlPort)), Context.get(SessionClient));
