/**
 * What an entry point tells a run about the signals that stop it. Apart from `browser.ts` and
 * `runner/index.ts`, which load Playwright, so the CLI can provide these at `runMain` and still
 * answer `--version` without loading either.
 */
import { Context } from "effect";

/**
 * What a take says stopped it when it is interrupted. An entry point that turns signals into
 * interruption provides the signal it caught.
 */
export const StoppedBy = Context.Reference<() => string | undefined>("screenplay/runner/StoppedBy", { defaultValue: () => () => undefined });

/**
 * Whether Playwright closes the browsers it launched on Ctrl-C (exiting the process) and on
 * SIGTERM. An entry point that turns those signals into interruption sets it to false, so the
 * scope closes the browser after the finalizers that still need it, such as the one that saves a
 * take's manifest. Left on, Playwright closes the browser under them and exits first.
 */
export const PlaywrightSignals = Context.Reference<boolean>("screenplay/browser/PlaywrightSignals", { defaultValue: () => true });
