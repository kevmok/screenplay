# Effect in screenplay

screenplay is moving to Effect 4 (`effect` and `@effect/platform-node`, both pinned at 4.1.7). The plan is in [plans/effect-migration.md](plans/effect-migration.md). This page covers how the code is written now. Read `node_modules/effect/AGENTS.md` first, and check each API against the installed source in `node_modules/effect/src`. Effect 4 is not Effect 3, and recalled APIs are often wrong.

## Conventions

- **Generators.** Write `Effect.gen` inline. Use `Effect.fn("Module.name")` for a reusable function that should show up in traces, and `Effect.fnUntraced` on hot paths and small helpers (the schema decoders use it). Don't write a function that only returns an `Effect.gen`.
- **Services.** A service extends `Context.Service<Self, Interface>()("screenplay/<path>/<Name>")`, with the path of its file, and carries a `static readonly layer`.
- **Errors.** Every error is a `Schema.TaggedError` in `src/errors.ts`: `BrowserError`, `CaptureError`, `StepError`, `FfmpegError`, `RenderError`, `ScenarioLoadError`, `ConfigError`, `SessionError`, `TargetNotFound`, `TargetAmbiguous` and `InventoryError`. `SessionError`'s `reason` is one of `SessionNotRunning`, `SessionOlderBuild`, `SessionMismatch`, `SessionTimeout` or `SessionFileInvalid`. The resolver fails with `TargetNotFound` or `TargetAmbiguous`, and a Session step turns either into its `StepError`, with the same message. To wrap a thrown value, take its text with `messageOf(cause)` from the same file, and keep the cause. A message is a plain sentence that says what went wrong and what to do, like the `throw new Error(...)` messages it replaces. Keep those texts when you port code, because agents act on them. If you need a new error, add it to `src/errors.ts`.
- **Handling errors.** Catch a specific tag (`Effect.catchTag`, or `Effect.catchReason("SessionError", "SessionTimeout", ...)`), and add a comment saying why that error is fine to handle there. Never swallow an error without a word.
- **Untrusted data.** Parse it with `Schema`. Never write `JSON.parse(...) as T`. The decoders already exist:

  | Input                                                                  | Decoder                                            | Fails with                            |
  | ---------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------- |
  | `--config` JSON, a daemon's `--config` argument, a scenario's `config` | `decodeUserConfig` in `src/schema/config.ts`       | `ConfigError`                         |
  | `manifest.json`                                                        | `decodeManifest` in `src/schema/manifest.ts`       | `RenderError`                         |
  | `.screenplay/session.json`                                             | `decodeSessionInfo` in `src/schema/session.ts`     | `SessionError` (`SessionFileInvalid`) |
  | the inventory `screenplay explore` writes                              | `decodeIndex` and `readIndex` in `src/resolver.ts` | `InventoryError`                      |

  The first three also have a `…Sync` form for code that is not in Effect yet, and an optional last argument that names the input in the message (`"--config"`, the file path). Daemon messages and MCP inputs get schemas next to the code that owns them.

- **Types.** The config, manifest and session types are derived from the schemas (`Types.DeepMutable<typeof X.Type>`), and `src/types.ts` re-exports them under their old names. To add a field, add it to the schema. Use `Schema.optional` for an optional key, and `Schema.mutable(Schema.Array(...))` for an array, so a decoded value can be assigned to the exported type without a cast.
- **Type guards.** Use `Predicate` (`Predicate.isObject`, `Predicate.isString`, …) instead of writing your own.
- **Resources.** Acquire them with `Effect.acquireRelease` inside a `Scope`: browsers, tabs, screencasts, ffmpeg, workers. A finalizer does the saving and closing that a signal handler or `finally` does today. It runs on success, on failure and on interruption.
- **Processes, workers and the daemon protocol** go through `effect/process`, `effect/workers` and `effect/rpc`.
- **Plain code stays plain.** Code that runs inside a web page (`page.evaluate` arguments, `observe.ts`, the in-page parts of `inventory.ts`) is serialised, so it cannot close over Effect. Per-pixel and per-frame code (`compositor/draw.ts`, `background.ts`, `plan.ts`, `rgbaToI420`) stays as loops. Effect runs the worker that calls them.
- **Comments** say why, not what, in the voice of the existing code.

## Checks

`bun run validate` runs all five checks, cheapest first: `format:check`, `lint`, `typecheck`, `build` and `test`.

- **Formatting** is oxfmt with its default settings: `.oxfmtrc.json` holds only the schema. Run `bun run format` before you commit, and `format:check` fails on any file it would change. It formats TypeScript, JavaScript, JSON, Markdown, YAML, HTML and CSS. Don't hand-tune the layout or fence code off with an ignore comment: the formatter decides, so a diff shows only what changed. The one-time reformat that adopted it is listed in `.git-blame-ignore-revs`, so `git blame` skips it once you run `git config blame.ignoreRevsFile .git-blame-ignore-revs`. GitHub's blame view reads the file without that.
- **Typecheck** is `effect-tsgo tsrs`, the Effect-patched checker from `@effect/tsgo`. It reports the Effect language service's diagnostics too, and any of them fails it, a suggestion included. `tsconfig.json` allows the unstable Effect modules screenplay uses on purpose (`effect/cli`, `effect/rpc`, `effect/workers` and the rest). Add a module there only when the code needs it. When a suggestion is wrong for a line, turn it off for that line alone with `// @effect-diagnostics-next-line <rule>:off` and a comment saying why. Put the directive right above the expression the diagnostic points at, not above its statement: the formatter can break a statement across lines and leave the expression below the line the directive covers.
- **Lint** is oxlint with the [`@interfere/landmines`](https://github.com/interfere-inc/landmines) recommended rules: no test doubles, fixed sleeps, raised timeouts or retries, silent catches, or processes and browsers started inside a test body. When a rule fires, fix the code: no disable comments, `allow` entries or raised timeouts. Vitest's default 5s test timeout applies, so a test that starts the CLI, a session or a browser does that work in `beforeAll` with a timeout of its own, keeps what came out, and only asserts in its body. The one override in `.oxlintrc.json` turns `no-fixed-sleep` off in `src/`, where waiting on a page is the product.
- **Tests** that launch Chromium or start the CLI go in a file named `*.e2e.test.ts`. CI runs every other file (`bun run test:ci`, with no browser installed), and the e2e files run only on your machine, in `bun run validate`, so run it before merging into main. [`docs/ci.md`](ci.md) has why.

## Testing an Effect

Tests run on vitest (`bun run test`; a bare `bun test` starts Bun's own runner, which these tests don't use). Plain tests import `test` from `vitest` and keep using `node:assert/strict`. For Effect code, import from `@effect/vitest`. `it.effect` runs the generator with a `TestClock`, so a sleep or timeout resolves only when the test moves the clock:

```ts
import { assert, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { SessionError, SessionTimeout } from "../src/errors.js";

const ready = Effect.never.pipe(
  Effect.timeoutOrElse({
    duration: "90 seconds",
    orElse: () =>
      Effect.fail(
        new SessionError({
          reason: new SessionTimeout({
            message: "Session did not become ready within 90s.",
            timeoutMs: 90_000,
          }),
        }),
      ),
  }),
);

it.effect("gives up on a session that never gets ready", () =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.flip(ready));
    yield* TestClock.adjust("90 seconds");
    const error = yield* Fiber.join(fiber);
    assert.strictEqual(error.reason._tag, "SessionTimeout");
  }),
);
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
- `Session` is the same on a larger scale. Each step method has its program as a public field named after it plus `Effect`: `click` runs `s.clickEffect`, `waitFor` runs `s.waitForEffect`, and so on, on one runtime per session. Both share the session's state. Code that is already in Effect should yield the fields, not await the methods, so that a timeout or an interrupt stops the step where it is.
- Only the public API has facades. Inside screenplay, code calls the Effect programs directly; the internal facades were removed in wave 2.

## `NodeRuntime.runMain`

`runMain` goes at the bottom of each process entry point, once: `src/cli.ts` and `src/runner/session-daemon.ts`. `screenplay mcp` runs the MCP server inside the CLI's `runMain`. It runs the main program with that entry's layers provided. Library code never calls it, and neither do tests.

```ts
NodeRuntime.runMain(main.pipe(Effect.provide(MainLayer)), { disableErrorReporting: true });
```

On SIGINT or SIGTERM it interrupts the main fiber, so every finalizer runs: the manifest is saved, ffmpeg is killed, and the browser is closed. It then exits with 130 for an interruption, 1 for a failure and 0 for success. That replaces the hand-written signal handlers, and the two cleanup paths that used to race on Ctrl-C. Pass `disableErrorReporting` when the entry prints its own errors, as the CLI does with its plain messages.

The CLI adds three things around it, all from `src/signals.ts`, which loads neither Playwright nor the runner so that `--version` stays fast:

- `StoppedBy` names the signal it caught, so an interrupted take says "Stopped by SIGTERM" rather than guessing. The CLI's `teardown` turns 130 into 143 when the signal was SIGTERM, as a shell expects.
- `PlaywrightSignals` is false under `runMain`. Left on, Playwright closes its browsers on a signal and exits, before the finalizers that still need the browser (saving the take) have run.
- `LastWords` is for a second signal. A finalizer cannot be interrupted, and on a second signal `runMain` only interrupts again, so a browser or session that stopped answering would hold the first signal's cleanup for as long as it waited. Every wait on the way out has a time limit instead: Chromium has 1.5s to stop a screencast and the daemon 2.5s to stop a session capture, and a tab or browser has 2s to close. A capture that does not stop in time is saved from the frames on disk, whose names carry their times. A second SIGINT or SIGTERM ends the process at once. Before it exits, the CLI calls the last word each open run left with `leaveLastWord`, which saves what it can without waiting (a take its manifest, a dry run its `steps.json`) and says what was left unsaved. A browser the run launched goes with the process: Playwright kills the browsers it launched as the process exits. `recordScenario` does the same for a library call.

A failure prints through `failureText` in `src/errors.ts`, which the CLI and the MCP tools share. It prints the message, then the frames of the deepest cause, without Effect's run loop or Node's and tsx's loaders, so the scenario's own line is what is left. An argument the CLI refuses is a `UsageError`, printed without a stack.

A mistake the parser catches itself, such as an unknown flag, a missing argument or `--nth 0`, goes through the `Usage` presenter in `src/cli.ts`: one line for the error and one pointing to `screenplay <command> --help`, on stderr, with nothing on stdout. A flag that takes a number is checked as it is parsed, with a schema, so a NaN never reaches the daemon.

## The daemon protocol

The session daemon's commands are one RPC group, `SessionRpcs`, with their request and reply schemas, in `src/protocol.ts`. The same file has the typed client (`SessionClient`, `makeSessionClient`), which `screenplay do`, `look`, the journal, export and a session take's capture call. The server is in `src/protocol-server.ts`: `CommandQueue`, which runs commands one at a time within their budget, and the HTTP layers. A `do` step runs in the queue's fiber, on Session's `*Effect` programs, so a step that runs out of budget is interrupted where it is in the page.

To call the daemon, use `sessionCommand(info, (daemon) => daemon.Do(request))` from `src/runner/session-store.ts`. It fails only when the daemon cannot be reached, or runs an older screenplay (`SessionError`); whatever the command ran into is in its reply. Code that makes several calls on one client, as code mode does, builds it with `sessionClient(info)` and wraps each call in `answered` (a refused command becomes a failed reply) and `reaching(info)` (no answer becomes the `SessionError` it means). A reply has the lines the CLI prints, and some carry the same answer as data for a caller that reads fields: a `Look`'s `page`, a `Journal`'s `entries` and what an `Export` `written`. Code mode's `s.find` and `journal.*` read those, checked against their schemas. An export request is built by `exportRequest` in `src/package-import.ts`, which the CLI, the MCP tool and `journal.export()` share. The daemon serves the group on a loopback port. The two files are kept apart so that the CLI, which only calls the daemon, never loads an HTTP server. To add a command, add its `Rpc` to the group, then its handler in the daemon. Both ends then check its messages against the same schemas.

## The bundled CLI

`bun run build` runs `tsc`, then `scripts/bundle.mjs`. The bundle script uses esbuild to turn `src/cli.ts` into `dist/cli-main.js`, plus chunks that keep each command's lazy imports lazy. Loaded as hundreds of separate modules, Effect costs about 100ms on every start. `dist/cli.js` is a shim: it turns on Node's compile cache, then imports the bundle. Packages with native binaries or files of their own stay external, and so do tsx and esbuild. Everything else `tsc` writes runs unbundled from `dist`: the library (`index.js`), the session daemon and the render worker.

Bundling moves a module's `import.meta.url` into a chunk. To find one of screenplay's own files (fonts, the daemon, the worker), use `packageRoot` and `distFile` from `src/paths.ts`, not `import.meta.url`.
