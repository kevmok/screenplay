/**
 * The errors screenplay fails with. Each is caught by its tag. A message is a plain sentence that
 * says what went wrong and, where there is one, what to do about it: agents act on these.
 */
import { Predicate, Schema } from "effect";

/** An error's own message, for a failure screenplay passes on under one of these tags. */
export const messageOf = (cause: unknown): string =>
  Predicate.isError(cause) ? cause.message : String(cause);

/**
 * Frames that say nothing about where a failure came from: Effect's own run loop, Node's
 * internals, and the TypeScript loader's, as a scenario that fails to load shows them.
 */
const RUN_LOOP =
  /~effect\/|\bFiberImpl\b|\bMixedScheduler\b|\brunFiber\b|\brunPromise\b|[( ]node:|\/node_modules\/tsx\//;

/**
 * A failure as the CLI prints it: what went wrong, then where. A tagged error is made inside a
 * fiber, so its own stack is Effect's run loop. The error it wraps still has the stack that runs
 * through the scenario's line, which is the line an agent goes and fixes; the run loop's frames
 * around it are left out.
 */
export function failureText(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  let origin: Error = e;
  while (origin.cause instanceof Error) origin = origin.cause;
  if (origin !== e)
    return [
      e.message,
      ...(origin.stack ?? "").split("\n").filter((l) => /^\s+at /.test(l) && !RUN_LOOP.test(l)),
    ].join("\n");
  // A tagged error with nothing under it is screenplay's own sentence, and complete without the fiber's frames.
  return "_tag" in e ? e.message : (e.stack ?? e.message);
}

/** Chromium did not start, connect or answer. */
export class BrowserError extends Schema.TaggedError<
  BrowserError,
  { readonly brand: unique symbol }
>()("BrowserError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A take's frames could not be captured: the session's capture refused, or a frame could not be written. */
export class CaptureError extends Schema.TaggedError<
  CaptureError,
  { readonly brand: unique symbol }
>()("CaptureError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A scenario or rehearsal step failed: its target was missing or hidden, or the page did not settle. */
export class StepError extends Schema.TaggedError<StepError, { readonly brand: unique symbol }>()(
  "StepError",
  {
    /** The step as the journal names it, such as `click "Create project"`. */
    step: Schema.String,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** ffmpeg was not found, or exited with an error. */
export class FfmpegError extends Schema.TaggedError<
  FfmpegError,
  { readonly brand: unique symbol }
>()("FfmpegError", {
  message: Schema.String,
  /** Null when a signal stopped ffmpeg; absent when it never started. */
  exitCode: Schema.optional(Schema.NullOr(Schema.Finite)),
  /** What ffmpeg printed, which says why it failed. */
  stderr: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A recording could not be rendered: no frames, a manifest that does not decode, a worker that died. */
export class RenderError extends Schema.TaggedError<
  RenderError,
  { readonly brand: unique symbol }
>()("RenderError", {
  message: Schema.String,
  /** The recording folder. */
  recording: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A scenario file was missing, did not load, or did not export a scenario. */
export class ScenarioLoadError extends Schema.TaggedError<
  ScenarioLoadError,
  { readonly brand: unique symbol }
>()("ScenarioLoadError", {
  file: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** Config that does not match the config schema. */
export class ConfigError extends Schema.TaggedError<
  ConfigError,
  { readonly brand: unique symbol }
>()("ConfigError", {
  message: Schema.String,
  /** The first key that was wrong, such as `frame.window.style`. */
  path: Schema.optional(Schema.String),
}) {}

/** A command was given arguments it cannot use. The message says what it takes instead. */
export class UsageError extends Schema.TaggedError<UsageError, { readonly brand: unique symbol }>()(
  "UsageError",
  {
    message: Schema.String,
  },
) {}

// Why a session cannot be used. Each says so in its message, so after `Effect.unwrapReason` a
// reason still reads on its own.

/** No session daemon answers. */
export class SessionNotRunning extends Schema.TaggedError<
  SessionNotRunning,
  { readonly brand: unique symbol }
>()("SessionNotRunning", {
  message: Schema.String,
  /** The session's debugging port. */
  port: Schema.optional(Schema.Finite),
}) {}

/** The session was started by an older screenplay, so it runs the old code or lacks a command. */
export class SessionOlderBuild extends Schema.TaggedError<
  SessionOlderBuild,
  { readonly brand: unique symbol }
>()("SessionOlderBuild", {
  message: Schema.String,
  /** The daemon build the session reported, when it reported one. */
  build: Schema.optional(Schema.String),
}) {}

/** A take cannot record in a tab of the session's browser, because it was started differently. */
export class SessionMismatch extends Schema.TaggedError<
  SessionMismatch,
  { readonly brand: unique symbol }
>()("SessionMismatch", {
  message: Schema.String,
  /** What differs, as `sessionMismatch` words it. */
  mismatch: Schema.String,
}) {}

/** The session did not become ready, or a command did not finish, in time. */
export class SessionTimeout extends Schema.TaggedError<
  SessionTimeout,
  { readonly brand: unique symbol }
>()("SessionTimeout", {
  message: Schema.String,
  timeoutMs: Schema.Finite,
}) {}

/** The session file is not one screenplay wrote. */
export class SessionFileInvalid extends Schema.TaggedError<
  SessionFileInvalid,
  { readonly brand: unique symbol }
>()("SessionFileInvalid", {
  message: Schema.String,
  file: Schema.optional(Schema.String),
}) {}

export const SessionErrorReason = Schema.Union([
  SessionNotRunning,
  SessionOlderBuild,
  SessionMismatch,
  SessionTimeout,
  SessionFileInvalid,
]);
export type SessionErrorReason = typeof SessionErrorReason.Type;

/** The browser session could not be used. `reason` says why. */
export class SessionError extends Schema.TaggedError<
  SessionError,
  { readonly brand: unique symbol }
>()("SessionError", {
  reason: SessionErrorReason,
}) {
  override get message(): string {
    return this.reason.message;
  }
}

// Why a target did not give a step one element to act on. A step that fails on one fails with a
// StepError carrying its message.

export const PageKind = Schema.Literals(["normal", "login", "not_found", "error"]);
export type PageKind = typeof PageKind.Type;

export const NearMissCandidate = Schema.Struct({
  handle: Schema.String,
  role: Schema.String,
  name: Schema.String,
  nameFrom: Schema.optional(Schema.String),
  region: Schema.optional(Schema.String),
  near: Schema.optional(Schema.String),
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite,
  height: Schema.Finite,
  score: Schema.Finite,
});
export type NearMissCandidate = typeof NearMissCandidate.Type;

/** Nothing on the page answers to a target, or nothing a step can act on. A page still rendering may yet show it. */
export class TargetNotFound extends Schema.TaggedError<
  TargetNotFound,
  { readonly brand: unique symbol }
>()("TargetNotFound", {
  message: Schema.String,
  /** The target that was searched for, when available, so `heal` can match it to source code. */
  target: Schema.optional(
    Schema.Struct({
      role: Schema.optional(Schema.String),
      name: Schema.optional(Schema.String),
      text: Schema.optional(Schema.String),
      near: Schema.optional(Schema.String),
      within: Schema.optional(Schema.String),
      nth: Schema.optional(Schema.Finite),
    }),
  ),
  /** Structured near-miss candidates from live inventory, when diagnosed. */
  candidates: Schema.optional(Schema.mutable(Schema.Array(NearMissCandidate))),
  url: Schema.optional(Schema.String),
  pageKind: Schema.optional(PageKind),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** Several elements answer to a target and it does not pick one. Waiting will not change that. */
export class TargetAmbiguous extends Schema.TaggedError<
  TargetAmbiguous,
  { readonly brand: unique symbol }
>()("TargetAmbiguous", {
  message: Schema.String,
  /** How many elements matched. */
  count: Schema.Finite,
}) {}

/** The inventory `screenplay explore` writes could not be read, so its `@eNN` handles do not resolve. */
export class InventoryError extends Schema.TaggedError<
  InventoryError,
  { readonly brand: unique symbol }
>()("InventoryError", {
  message: Schema.String,
  file: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A plugin manifest, integrity check, capability check, or module failed. */
export class PluginError extends Schema.TaggedError<
  PluginError,
  { readonly brand: unique symbol }
>()("PluginError", {
  message: Schema.String,
  plugin: Schema.optional(Schema.String),
  capability: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A template file, row schema validation, or batch render failed. */
export class TemplateError extends Schema.TaggedError<
  TemplateError,
  { readonly brand: unique symbol }
>()("TemplateError", {
  message: Schema.String,
  template: Schema.optional(Schema.String),
  row: Schema.optional(Schema.Finite),
  cause: Schema.optional(Schema.Defect()),
}) {}
