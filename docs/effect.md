# Effect in screenplay

screenplay is moving to Effect 4 (`effect` and `@effect/platform-node`, both pinned at 4.1.7). The plan is in [plans/effect-migration.md](plans/effect-migration.md). This page covers how the code is written now. Read `node_modules/effect/AGENTS.md` first, and check each API against the installed source in `node_modules/effect/src`. Effect 4 is not Effect 3, and recalled APIs are often wrong.

## Conventions

- **Generators.** Write `Effect.gen` inline. Use `Effect.fn("Module.name")` for a reusable function that should show up in traces, and `Effect.fnUntraced` on hot paths and small helpers (the schema decoders use it). Don't write a function that only returns an `Effect.gen`.
- **Services.** A service extends `Context.Service<Self, Interface>()("screenplay/<path>/<Name>")`, with the path of its file, and carries a `static readonly layer`.
- **Errors.** Every error is a `Schema.TaggedError` in `src/errors.ts`: `BrowserError`, `StepError`, `FfmpegError`, `RenderError`, `ScenarioLoadError`, `ConfigError`, and `SessionError`. `SessionError`'s `reason` is one of `SessionNotRunning`, `SessionOlderBuild`, `SessionMismatch`, `SessionTimeout` or `SessionFileInvalid`. A message is a plain sentence that says what went wrong and what to do, like the `throw new Error(...)` messages it replaces. Keep those texts when you port code, because agents act on them. If you need a new error, add it to `src/errors.ts`.
- **Handling errors.** Catch a specific tag (`Effect.catchTag`, or `Effect.catchReason("SessionError", "SessionTimeout", ...)`), and add a comment saying why that error is fine to handle there. Never swallow an error without a word.
- **Untrusted data.** Parse it with `Schema`. Never write `JSON.parse(...) as T`. The decoders already exist:

  | Input | Decoder | Fails with |
  |---|---|---|
  | `--config` JSON, a daemon's `--config` argument, a scenario's `config` | `decodeUserConfig` in `src/schema/config.ts` | `ConfigError` |
  | `manifest.json` | `decodeManifest` in `src/schema/manifest.ts` | `RenderError` |
  | `.screenplay/session.json` | `decodeSessionInfo` in `src/schema/session.ts` | `SessionError` (`SessionFileInvalid`) |

  Each decoder also has a `…Sync` form for code that is not in Effect yet, and an optional last argument that names the input in the message (`"--config"`, the file path). Daemon messages and MCP inputs get schemas next to the code that owns them.
- **Types.** The config, manifest and session types are derived from the schemas (`Types.DeepMutable<typeof X.Type>`), and `src/types.ts` re-exports them under their old names. To add a field, add it to the schema. Use `Schema.optional` for an optional key, and `Schema.mutable(Schema.Array(...))` for an array, so a decoded value can be assigned to the exported type without a cast.
- **Type guards.** Use `Predicate` (`Predicate.isObject`, `Predicate.isString`, …) instead of writing your own.
- **Resources.** Acquire them with `Effect.acquireRelease` inside a `Scope`: browsers, tabs, screencasts, ffmpeg, workers. A finalizer does the saving and closing that a signal handler or `finally` does today. It runs on success, on failure and on interruption.
- **Processes, workers and the daemon protocol** go through `effect/process`, `effect/workers` and `effect/rpc`.
- **Plain code stays plain.** Code that runs inside a web page (`page.evaluate` arguments, `observe.ts`, the in-page parts of `inventory.ts`) is serialised, so it cannot close over Effect. Per-pixel and per-frame code (`compositor/draw.ts`, `background.ts`, `plan.ts`, `rgbaToI420`) stays as loops. Effect runs the worker that calls them.
- **Comments** say why, not what, in the voice of the existing code.

## Testing an Effect

Tests run on vitest (`npm test`). Plain tests import `test` from `vitest` and keep using `node:assert/strict`. For Effect code, import from `@effect/vitest`. `it.effect` runs the generator with a `TestClock`, so a sleep or timeout resolves only when the test moves the clock:

```ts
import { assert, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { SessionError, SessionTimeout } from "../src/errors.js";

const ready = Effect.never.pipe(
  Effect.timeoutOrElse({
    duration: "90 seconds",
    orElse: () =>
      Effect.fail(new SessionError({ reason: new SessionTimeout({ message: "Session did not become ready within 90s.", timeoutMs: 90_000 }) })),
  }),
);

it.effect("gives up on a session that never gets ready", () =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.flip(ready));
    yield* TestClock.adjust("90 seconds");
    const error = yield* Fiber.join(fiber);
    assert.strictEqual(error.reason._tag, "SessionTimeout");
  }));
```

- `Effect.flip` turns the expected failure into the value, so you can assert on its fields and message.
- `it.live` runs with the real clock, for tests that drive Chromium or ffmpeg.
- `layer(SomeService.layer)("SomeService", (it) => { ... })`, imported from `@effect/vitest`, shares one layer across the tests in a block.

`test/schema.test.ts` has working examples.

## Promise facades

The public API (everything `src/index.ts` exports, `defineScenario` and every `Session` method) stays Promise-based. Behind each public function is an Effect program, and the facade only runs it. The sync form of a decoder is a real example:

```ts
// src/schema/config.ts
export const decodeUserConfigSync = (input: unknown, source?: string): UserScenarioConfig =>
  Effect.runSync(decodeUserConfig(input, source));
```

A Promise facade has the same shape, built with `Effect.runPromise`. For example, a ported render:

```ts
export const renderRecording = (opts: RenderOptions): Promise<RenderResult> =>
  Effect.runPromise(render(opts).pipe(Effect.scoped));
```

- On failure, `runPromise` rejects with the tagged error itself, and `runSync` throws it. That error is an `Error` with the same message, so a caller that reads `e.message` keeps working, and new code can check `e._tag`.
- A facade whose program needs services builds one `ManagedRuntime` from the layers and calls `runtime.runPromise`. Don't build a runtime per call.
- To let a caller cancel, pass its `AbortSignal` with `Effect.runPromise(program, { signal })`. Aborting interrupts the program, so its finalizers run.
- Internal facades (a module calling another module's Promise function) are temporary. Wave 2 replaces them with direct Effect calls. Only the public ones stay.

## `NodeRuntime.runMain`

`runMain` goes at the bottom of each process entry point, once: `src/cli.ts`, `src/mcp.ts`, and `src/runner/session-daemon.ts`. It runs the main program with that entry's layers provided. Library code never calls it, and neither do tests.

```ts
NodeRuntime.runMain(main.pipe(Effect.provide(MainLayer)), { disableErrorReporting: true });
```

On SIGINT or SIGTERM it interrupts the main fiber, so every finalizer runs: the manifest is saved, ffmpeg is killed, and the browser is closed. It then exits with 130 for an interruption, 1 for a failure and 0 for success. That replaces the hand-written signal handlers, and the two cleanup paths that used to race on Ctrl-C. Pass `disableErrorReporting` when the entry prints its own errors, as the CLI does with its plain messages.
