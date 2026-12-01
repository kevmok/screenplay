import { Effect, Predicate } from "effect";
import { BrowserError } from "../errors.js";

/** What went wrong, in the thrower's own words: agents read Playwright's messages as they are. */
export const messageOf = (cause: unknown): string => (Predicate.isError(cause) ? cause.message : String(cause));

/** A Playwright call. A rejection is a `BrowserError` with the same message. */
export const browserCall = <A>(call: () => Promise<A>): Effect.Effect<A, BrowserError> =>
  Effect.tryPromise({ try: call, catch: (cause) => new BrowserError({ message: messageOf(cause), cause }) });
