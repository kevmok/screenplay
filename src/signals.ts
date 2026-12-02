/**
 * What an entry point tells a run about the signals that stop it. Apart from `browser.ts` and
 * `runner/index.ts`, which load Playwright, so the CLI can provide these at `runMain` and still
 * answer `--version` without loading either.
 */
import { Context, Effect } from "effect";
import { messageOf } from "./errors.js";

/**
 * What a take says stopped it when it is interrupted. An entry point that turns signals into
 * interruption provides the signal it caught.
 */
export const StoppedBy = Context.Reference<() => string | undefined>(
  "screenplay/runner/StoppedBy",
  { defaultValue: () => () => undefined },
);

/**
 * Whether Playwright closes the browsers it launched on Ctrl-C (exiting the process) and on
 * SIGTERM. An entry point that turns those signals into interruption sets it to false, so the
 * scope closes the browser after the finalizers that still need it, such as the one that saves a
 * take's manifest. Left on, Playwright closes the browser under them and exits first.
 */
export const PlaywrightSignals = Context.Reference<boolean>(
  "screenplay/browser/PlaywrightSignals",
  { defaultValue: () => true },
);

/**
 * A run's last word: called when a second signal ends the process before the run's finalizers
 * have finished. It runs in the signal handler, just before the exit, so it keeps what it can
 * without waiting on anything, and says in a sentence what it kept and what was left unsaved.
 */
export type LastWord = () => string;

/**
 * The last words of the runs still open. An entry point that turns signals into interruption
 * provides the set, and on a second signal prints {@link secondSignal} and exits. A run that a
 * hard exit would cost something leaves its word with {@link leaveLastWord}.
 */
export const LastWords = Context.Reference<Set<LastWord>>("screenplay/signals/LastWords", {
  defaultValue: () => new Set(),
});

/** Leave `word` for a second signal for as long as the scope is open. */
export const leaveLastWord = Effect.fnUntraced(function* (word: LastWord) {
  const words = yield* LastWords;
  yield* Effect.acquireRelease(
    Effect.sync(() => void words.add(word)),
    () => Effect.sync(() => void words.delete(word)),
  );
});

/**
 * The one line a second signal prints as it ends the process: what each open run kept, and what
 * it left unsaved. The first signal is still waiting on its cleanup, which may never come: a
 * browser or a session that stopped answering. A browser the run launched does not outlive the
 * exit, since Playwright kills the browsers it launched as the process exits.
 */
export const secondSignal = (signal: NodeJS.Signals, words: Set<LastWord>) => {
  const said = [...words].map((word) => {
    try {
      return word();
    } catch (e) {
      // The process ends either way; the line says what it could not keep, and why.
      return `Saving what was left failed: ${messageOf(e)}`;
    }
  });
  return `Stopped by a second ${signal}, without waiting for the first to finish.${said.length ? ` ${said.join(" ")}` : ""}`;
};

/** The exit code a shell expects of a process ended by `signal`. */
export const signalExitCode = (signal: string | undefined) => (signal === "SIGTERM" ? 143 : 130);
