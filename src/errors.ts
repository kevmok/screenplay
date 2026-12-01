/**
 * The errors screenplay fails with. Each is caught by its tag. A message is a plain sentence that
 * says what went wrong and, where there is one, what to do about it: agents act on these.
 */
import { Predicate, Schema } from "effect";

/** An error's own message, for a failure screenplay passes on under one of these tags. */
export const messageOf = (cause: unknown): string => (Predicate.isError(cause) ? cause.message : String(cause));

/** Chromium did not start, connect or answer. */
export class BrowserError extends Schema.TaggedError<BrowserError>()("BrowserError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A take's frames could not be captured: the session's capture refused, or a frame could not be written. */
export class CaptureError extends Schema.TaggedError<CaptureError>()("CaptureError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A scenario or rehearsal step failed: its target was missing or hidden, or the page did not settle. */
export class StepError extends Schema.TaggedError<StepError>()("StepError", {
  /** The step as the journal names it, such as `click "Create project"`. */
  step: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** ffmpeg was not found, or exited with an error. */
export class FfmpegError extends Schema.TaggedError<FfmpegError>()("FfmpegError", {
  message: Schema.String,
  /** Null when a signal stopped ffmpeg; absent when it never started. */
  exitCode: Schema.optional(Schema.NullOr(Schema.Number)),
  /** What ffmpeg printed, which says why it failed. */
  stderr: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A recording could not be rendered: no frames, a manifest that does not decode, a worker that died. */
export class RenderError extends Schema.TaggedError<RenderError>()("RenderError", {
  message: Schema.String,
  /** The recording folder. */
  recording: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** A scenario file was missing, did not load, or did not export a scenario. */
export class ScenarioLoadError extends Schema.TaggedError<ScenarioLoadError>()("ScenarioLoadError", {
  file: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** Config that does not match the config schema. */
export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", {
  message: Schema.String,
  /** The first key that was wrong, such as `frame.window.style`. */
  path: Schema.optional(Schema.String),
}) {}

// Why a session cannot be used. Each says so in its message, so after `Effect.unwrapReason` a
// reason still reads on its own.

/** No session daemon answers. */
export class SessionNotRunning extends Schema.TaggedError<SessionNotRunning>()("SessionNotRunning", {
  message: Schema.String,
  /** The session's debugging port. */
  port: Schema.optional(Schema.Number),
}) {}

/** The session was started by an older screenplay, so it runs the old code or lacks a command. */
export class SessionOlderBuild extends Schema.TaggedError<SessionOlderBuild>()("SessionOlderBuild", {
  message: Schema.String,
  /** The daemon build the session reported, when it reported one. */
  build: Schema.optional(Schema.String),
}) {}

/** A take cannot record in a tab of the session's browser, because it was started differently. */
export class SessionMismatch extends Schema.TaggedError<SessionMismatch>()("SessionMismatch", {
  message: Schema.String,
  /** What differs, as `sessionMismatch` words it. */
  mismatch: Schema.String,
}) {}

/** The session did not become ready, or a command did not finish, in time. */
export class SessionTimeout extends Schema.TaggedError<SessionTimeout>()("SessionTimeout", {
  message: Schema.String,
  timeoutMs: Schema.Number,
}) {}

/** The session file is not one screenplay wrote. */
export class SessionFileInvalid extends Schema.TaggedError<SessionFileInvalid>()("SessionFileInvalid", {
  message: Schema.String,
  file: Schema.optional(Schema.String),
}) {}

export const SessionErrorReason = Schema.Union([SessionNotRunning, SessionOlderBuild, SessionMismatch, SessionTimeout, SessionFileInvalid]);
export type SessionErrorReason = typeof SessionErrorReason.Type;

/** The browser session could not be used. `reason` says why. */
export class SessionError extends Schema.TaggedError<SessionError>()("SessionError", {
  reason: SessionErrorReason,
}) {
  override get message(): string {
    return this.reason.message;
  }
}

// Why a target did not give a step one element to act on. A step that fails on one fails with a
// StepError carrying its message.

/** Nothing on the page answers to a target, or nothing a step can act on. A page still rendering may yet show it. */
export class TargetNotFound extends Schema.TaggedError<TargetNotFound>()("TargetNotFound", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** Several elements answer to a target and it does not pick one. Waiting will not change that. */
export class TargetAmbiguous extends Schema.TaggedError<TargetAmbiguous>()("TargetAmbiguous", {
  message: Schema.String,
  /** How many elements matched. */
  count: Schema.Number,
}) {}

/** The inventory `screenplay explore` writes could not be read, so its `@eNN` handles do not resolve. */
export class InventoryError extends Schema.TaggedError<InventoryError>()("InventoryError", {
  message: Schema.String,
  file: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
