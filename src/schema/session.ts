/**
 * The session file the daemon publishes (`.screenplay/session.json`) and every command reads to
 * find the running browser.
 */
import { Effect, Schema } from "effect";
import type { Types } from "effect";
import { SessionError, SessionFileInvalid } from "../errors.js";
import { ColorScheme } from "./config.js";
import { describeIssue } from "./issue.js";

export const SessionBrowser = Schema.Struct({
  executablePath: Schema.optional(Schema.String),
  headless: Schema.Boolean,
  args: Schema.mutable(Schema.Array(Schema.String)),
  /** Forced on the whole browser, so frames come at device pixels; a tab cannot change it. */
  deviceScaleFactor: Schema.Finite,
  locale: Schema.optional(Schema.String),
  timezoneId: Schema.optional(Schema.String),
  colorScheme: Schema.optional(ColorScheme),
  /** Absolute path of the storage state file loaded at start. */
  storageState: Schema.optional(Schema.String),
});
export interface SessionBrowser extends Types.DeepMutable<typeof SessionBrowser.Type> {}

/** An app a session runs instead of a browser: hidden, with a profile of its own. */
export const SessionApp = Schema.Struct({
  name: Schema.String,
  /** Its `.app` bundle or `.exe`. */
  path: Schema.String,
  pid: Schema.Finite,
  /** Its window's DevTools id, which explore and find attach to. */
  target: Schema.String,
});

export const SessionInfo = Schema.Struct({
  pid: Schema.Finite,
  port: Schema.Finite,
  cdpUrl: Schema.String,
  userDataDir: Schema.String,
  startedAt: Schema.String,
  /** URL the session is currently on. */
  url: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
  /** Port of the daemon's command server (`screenplay do`, `look`, journal). */
  controlPort: Schema.optional(Schema.Finite),
  /** Scenario file the session took its login setup from. */
  scenario: Schema.optional(Schema.String),
  /** False while login setup is still running. */
  ready: Schema.optional(Schema.Boolean),
  setupError: Schema.optional(Schema.String),
  /** Why the browser did not start, left by a daemon that exited during startup. */
  startError: Schema.optional(Schema.String),
  /** What the session lost on the way in, such as session cookies that did not save or restore. Nothing failed for it. */
  warnings: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  /** Build of the daemon that runs this session, to notice a session left over from an older screenplay. */
  build: Schema.optional(Schema.String),
  /** What the session's browser was launched with, so `record` can tell whether a tab of it records the same way. */
  browser: Schema.optional(SessionBrowser),
  /** The Electron app the session runs, when it runs one instead of a browser. */
  app: Schema.optional(SessionApp),
});
export interface SessionInfo extends Types.DeepMutable<typeof SessionInfo.Type> {}

const decode = Schema.decodeUnknownEffect(SessionInfo);

/** Check a parsed session file. `file` names it in the message. */
export const decodeSessionInfo = Effect.fnUntraced(function* (
  input: unknown,
  file?: string,
): Effect.fn.Return<SessionInfo, SessionError> {
  return yield* decode(input, { errors: "all", reportInput: true }).pipe(
    Effect.mapError((e) => {
      const message = `${file ?? "The session file"} is not valid: ${describeIssue(e.issue).text}. Delete it to start a new session.`;
      return new SessionError({ reason: new SessionFileInvalid({ message, file }) });
    }),
  );
});

/** {@link decodeSessionInfo} for code outside Effect. Throws the `SessionError`. */
export const decodeSessionInfoSync = (input: unknown, file?: string): SessionInfo =>
  Effect.runSync(decodeSessionInfo(input, file));
