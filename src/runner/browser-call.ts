import { Effect } from "effect";
import { BrowserError, messageOf } from "../errors.js";

// The runner imports it from here, next to browserCall.
export { messageOf };

/** A Playwright call. A rejection is a `BrowserError` with the same message. */
export const browserCall = <A>(call: () => Promise<A>): Effect.Effect<A, BrowserError> =>
  Effect.tryPromise({
    try: call,
    catch: (cause) => new BrowserError({ message: messageOf(cause), cause }),
  });
