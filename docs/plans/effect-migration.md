# Moving screenplay to Effect, and a code mode for agents

Status: planned on 2026-12-01. Integration branch: `effect`. One PR to `main` at the end.

## Why

screenplay is mostly processes and resources: Chromium, tabs, screencasts, ffmpeg, render workers, the session daemon, signals. Today that is hand-written `try`/`finally` blocks, `Promise.race` timeouts, `AbortController`s, a hand-made command queue, a hand-made worker pool with a reorder buffer, and JSON that is parsed and cast. The cost shows in bugs from the last week:

- A Ctrl-C exited with 1 instead of 130 because two cleanup paths raced.
- A session capture could outlive its take.
- Daemon replies are cast with `as any`.
- There are 41 places that swallow an error.

Effect 4 (4.1.7, the version truehit's platform repo pins) covers all of it in one package: `Scope` and finalizers, interruption, `Schema`, `effect/rpc`, `effect/cli`, `effect/process`, `effect/workers`, `Stream`, and `effect/ai` `McpServer`.

## What does not change

- **The public library API stays Promise-based.** That is everything `src/index.ts` exports, including `defineScenario(async (s) => …)` and every `Session` method. Agents and users write plain async code; Effect stays inside. Behind each public function is an Effect program, run with `Effect.runPromise` or a `ManagedRuntime`.
- **Functions that run inside a web page stay plain functions.** That covers every `page.evaluate` argument, `observe.ts`, the in-page parts of `inventory.ts`, and `resolver.ts` helpers. They are serialised, so they cannot close over anything.
- **Per-pixel and per-frame hot code stays plain.** That covers `compositor/draw.ts`, `compositor/background.ts`, `rgbaToI420`, and `compositor/plan.ts`. Effect runs the worker that calls them, not the loops.
- **The output stays the same.** The same take renders to the same frames, and nothing gets slower. See "Baselines".

## Conventions

Read `node_modules/effect/AGENTS.md` before writing Effect code, and follow it. In short:

- `Effect.gen` inline. `Effect.fn("Module.name")` for reusable functions that should trace, and `Effect.fnUntraced` on hot paths. No function that only wraps `Effect.gen`.
- Services extend `Context.Service<Self, Interface>()("screenplay/<path>/<Name>")` and carry a `static readonly layer`.
- Errors are `Schema.TaggedError`s, defined in `src/errors.ts`, and caught by tag. Never swallow an error silently. Either handle a specific tag and say why in a comment, or let it fail.
- All parsing of untrusted data goes through `Schema`: config, manifest, session file, daemon messages and MCP inputs.
- Use `Predicate` instead of hand-written type guards.
- Resources are acquired with `Effect.acquireRelease` inside a `Scope`. Signals interrupt the main fiber (`NodeRuntime.runMain`), and finalizers do the saving and closing that the signal handlers do today.
- Child processes go through `effect/process`, workers through `effect/workers`, and the daemon protocol through `effect/rpc`.
- Pin exact versions: `effect` and `@effect/platform-node` at 4.1.7.
- Comments explain why, not what, in the voice of the existing code.

## Baselines (measured on `main` at 98e4e02, Apple M5 Pro)

| What                                           | Value                               | How                                              |
| ---------------------------------------------- | ----------------------------------- | ------------------------------------------------ |
| CLI start                                      | 0.17–0.22s                          | `time node dist/cli.js --version`                |
| Rehearsal steps                                | `type` 0.54s, `click` 0.85s         | e2e fixture `test/fixtures/app.html`             |
| Capture cadence, 1080p at 2x, scroll           | p95 gap 18ms, 3840×2160 frames      | manifest frame timestamps, fresh and session tab |
| Render, 2x scroll-and-zoom fixture, 752 frames | about 5.8s, 130 fps                 | `screenplay render`                              |
| Render, 10s synthetic 4K source to 1080p60     | 3.4–3.8s; 4.5–4.7s with motion blur | earlier benchmark                                |

Gates:

- **CLI start** must stay under 0.25s. Bundle the CLI entry; an unbundled `effect` plus `effect/cli` import costs about 100ms.
- **Steps and render** must stay within 5% of these numbers.
- **Frames** must be identical (`ffmpeg -f framemd5` of the decoded output) for the same recording and look.

## Code mode for the MCP server

Today an agent rehearses one `screenplay_do` at a time. Every step costs a model round trip, even when the agent already knows the next five steps. Code mode, [as Cloudflare](https://blog.cloudflare.com/code-mode/) and [Anthropic](https://www.anthropic.com/engineering/code-execution-with-mcp) describe it, lets the agent send one script that calls a typed API. Only the results it prints come back.

**`screenplay_run {code, screenshot?}`** is the MCP tool, and **`screenplay run [file|-]`** is the CLI form.

- **The code.** It is the body of an async function, in JavaScript or TypeScript (types stripped with esbuild's `transform`; add `esbuild` as a direct dependency, since today it only arrives through tsx). It runs with one global `s`, plus `console` and `sleep`.
- **The `s` API.** It mirrors the `do` verbs: `goto`, `click`, `type`, `press`, `hover`, `scroll`, `scrollTo`, `waitFor`, `waitUrl`, `wait`, `zoom`, `zoomOut`, `spotlight`, `spotlightOff`, `caption`, `sound`, `mark`, `look`. Each call is one daemon `do` (or `look`/`mark`). The daemon journals it exactly as a `do` step, so `export` is unchanged.
- **The reply.** One compact line per step with what changed, everything the script printed, and the elapsed time. It ends with one numbered view, and the screenshot unless `screenshot: false`.
- **Failures.** A failed step throws with the daemon's lines and stops the script. The reply names the failing statement and line, and lists the steps that already ran (they stay in the journal).
- **Timeouts.** The whole run has a budget (default 120s, `timeout` to change it), enforced with `Effect.timeout`. Interrupting the run stops at the current step.
- **Sandboxing.** The code runs in `node:vm` with only those globals. That is not a security boundary, and the docs say so. The server is local, and the agent already has the user's shell.
- **The tool description.** It carries the TypeScript interface of `s`, so the model writes against types.
- **The MCP instructions.** They say to use `screenplay_run` for sequences whose targets are known, and `screenplay_do` for single exploratory steps.

**Later, in wave 2:** `s.look()` returns structured elements (role, name, number, state) rather than text, so a script can pick its own targets (`s.find("button", /create/i)`). That needs the daemon to return the observation as data.

## Work breakdown

### Wave 0: foundation (one worker, sequential)

This wave owns `package.json`, `tsconfig.json`, `src/types.ts`, `src/config.ts`, the new `src/schema/*`, the new `src/errors.ts`, and the test setup.

1. Add `effect@4.1.7`, `@effect/platform-node@4.1.7` and `esbuild` (direct). Add `vitest` and `@effect/vitest@4.1.7` as dev dependencies. Move the tests to vitest; `npm test` stays the command.
2. Write a `Schema` for the user and resolved config, the recording manifest (events as a union tagged by `type`) and the session file.
   - Every type `src/types.ts` exports today keeps its name and shape, derived from the schemas.
   - `resolveConfig(...)` keeps its signature and behaviour, defaults included.
   - Add `decodeManifest` and `decodeSessionInfo`.
3. Write `src/errors.ts` with the tagged errors the other waves need: `BrowserError`, `StepError`, `FfmpegError`, `RenderError`, `SessionError` (with a tagged reason: not running, older build, mismatch, timeout), `ScenarioLoadError` and `ConfigError`.
4. Add a short `docs/effect.md`: the conventions above as they apply here, how to test an Effect with `@effect/vitest`, and how a Promise facade wraps an Effect program.
5. Gate: typecheck, all tests pass, and no behaviour change. Commit on the worker's branch.

### Wave 1: five workers in parallel, each in its own worktree from the foundation commit

Each worker owns a set of files and edits nothing else. If a change elsewhere is unavoidable, it keeps it minimal and lists it in its report. Every exported function other modules call keeps its name, arguments and Promise return type as a facade, so the workers never wait on one another. Wave 2 removes the internal facades.

| Worker                        | Owns                                                                                                                                                                    | Builds                                                                                                                                                                                                                                                                                                                                                                                                                                              | Effort |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| **A. Render**                 | `compositor/render.ts`, `compositor/native-worker.ts`, `ffmpeg.ts`, `contact-sheet.ts`; deletes `compositor/page.ts` and the Chromium renderer (`output.renderer` goes) | The render as an Effect: an `effect/workers` pool with transferable YUV frames, `Stream.mapEffect` with ordered concurrency in place of the reorder buffer, ffmpeg through `effect/process` with backpressure, the audio mix, interruption that kills ffmpeg and workers                                                                                                                                                                            | high   |
| **B. Daemon and protocol**    | `runner/session-daemon.ts`, `runner/session-store.ts`, `runner/view.ts`, `runner/live.ts`, new `src/protocol.ts`                                                        | The daemon's commands as an `effect/rpc` group (do, look, journal, export, capture start/written/stop) served over HTTP, one at a time through a `Semaphore` (capture alongside), each with `Effect.timeout`. A typed client. `sendCommand`, `ensureSession` and friends kept as facades. Daemon startup and shutdown as scoped layers, so the browser closes and cookies save on interruption                                                      | xhigh  |
| **C. Runner**                 | `runner/index.ts`, `runner/capture.ts`, `browser.ts`, `runner/explore.ts`, `load-scenario.ts`                                                                           | `recordScenario`, `dryRunScenario` and `exploreScenario` as scoped Effects: browser or session tab via `acquireRelease`, screencast as a `Stream` written to disk, Ctrl-C as interruption whose finalizer saves the manifest and keeps frames (exit 130), take review as Effects                                                                                                                                                                    | xhigh  |
| **D. CLI, MCP and code mode** | `cli.ts`, `mcp.ts`, new `src/code-mode/*`, a bundling script                                                                                                            | `effect/cli` commands with the same flags and JSON output. The MCP server on `effect/ai` `McpServer` over stdio, if its tool results can carry image content; otherwise the existing JSON-RPC loop with Schema-checked inputs, and say which. Code mode as specified above. The CLI bundled with esbuild into `dist/cli.js` (externals: playwright, @napi-rs/canvas, ffmpeg-static, tsx, esbuild), with the daemon and worker paths still resolving | high   |
| **E. Session internals**      | `runner/session.ts`, `resolver.ts`, `motion.ts`                                                                                                                         | Session's waits, settle, retries and timeouts in Effect (`Schedule`, `Effect.timeout`, `Clock`), with every public method unchanged in signature and pacing. Event timestamps and step durations for the e2e fixture match the baseline within 5%                                                                                                                                                                                                   | xhigh  |

Each worker:

- reads this plan and `docs/effect.md` first;
- runs `npm install` in its worktree;
- iterates with the narrowest check;
- runs `npm run typecheck && npm test` once before reporting;
- commits on its own branch with messages in the repo's style, ending with the Co-Authored-By line;
- does not push, open PRs or touch `main`;
- reports its branch, head SHA, what it changed outside its files, gate results with numbers, and anything it could not finish.

### Wave 2: integration (the orchestrator, sequential)

1. Merge A to E into `effect` and resolve conflicts.
2. Replace the internal Promise facades with direct Effect calls. Keep the public ones in `src/index.ts`.
3. Give each entry point (`cli`, `mcp`, `session-daemon`) one `NodeRuntime.runMain` with its layers.
4. Add structured `look` for code mode (`s.find`).
5. Validate end to end through the CLI: rehearse, `run` a script, export, record in a session tab and in a fresh browser, render. Check every baseline gate and compare frames with `framemd5`.
6. Review the whole diff with a reviewer that has not seen it.
7. Update README, SKILL.md and the scenario API reference, then open the PR.

## Risks

- **Image content in MCP replies.** Effect's `McpServer` may not return image content blocks. Worker D checks before committing to it.
- **Bundled paths.** `session-store.ts` and `render.ts` find the daemon and the worker next to their own files. Bundling moves `import.meta.url`, so D resolves those from the package root.
- **Pacing.** Session timing is what the video looks like. E keeps every sleep and wait the same length, and the baseline comparison proves it.
- **Two clients on one browser.** Worker C keeps the session-tab capture in the daemon (B's capture RPC), because frames over a second client's WebSocket drop to under 50 fps.

## Wave 2 follow-ups found in wave 1

From D (merged at 100b22a):

- Remove `commander` from dependencies; nothing imports it.
- `test/code-mode-api.test.ts` reads the daemon's verbs from `session-daemon.ts` source text between `buildStep` and `doCommand`. Check the verbs against B's protocol schema instead.
- MCP `record` and `dry_run` still spawn the CLI, because the runner's SIGINT handler calls `process.exit`. Run them in-process once `runMain` owns signals.

From A (merged at d4179c4):

- README (the renderer paragraph) still describes the Chromium fallback and `output.renderer: "chromium"`.
- The headers of `compositor/draw.ts` and `compositor/fonts.ts` say "both renderers", and `draw.ts` keeps a no-imports rule that only existed so Chromium could load it.
- `output.lossless` does nothing now; it only applied to the Chromium renderer. Map it to x264 lossless (`-qp 0`) or remove it.
- `contact-sheet.ts` falls back to Chromium when Skia does not load. Skia is required to render at all now, so remove the fallback.
- Importing `render.js` unbundled (library users) costs about 100ms more, from the `effect` index. Check whether deep imports (`effect/Stream` and so on) bring it back.
- Re-measure render time on a quiet machine: wave 1 medians were within noise (−8% to +9%). Recordings and the old build are in `/tmp/screenplay-wave1-A/`. The merged bundled CLI renders frame-identical to the old build (checked at d4179c4).

From C (merged after 8a3ea81):

- When E's Session runs its methods as Effects, check that a failed step still prints the scenario's own line (`at async Object.run (scenario.ts:4:3)`). An error made inside a fiber has no async frames from the awaiting scenario, so the facade may need to capture its caller's stack on entry and attach it. The CLI already prints the wrapped error's frames (`failureText` in cli.ts).
- `SessionCapture` decodes the `/capture` reply with its own small schema; replace it with B's RPC client.
- The inventory index (`AvrIndex`, resolver.ts) is still parsed with a cast.
- `ensureChromium` downloads with a blocking `spawnSync`, because it has synchronous callers.
- `StoppedBy` names the signal in "Stopped by SIGINT…"; provide it from `runMain`.
- Re-measure capture cadence (p95 frame gap ≤ ~18ms) on a quiet machine. Under load 12–20 the old and new builds both measured 34–50ms.

From B (merged after a379d12):

- Measured on the merged bundled CLI (load 5–9): `do wait 1` median 221ms against 227ms for the old build, `--version` 50ms against 178ms. The RPC client's cost does not show once bundled.
- The daemon rewrites `startedAt` on every publish, as it always has.
- Cookie save and restore failures go to the daemon's stderr, which nobody reads. Surface them in `session status` or the next reply.
- `docs/effect.md` does not cover the protocol yet (`protocol.ts` for the group and client, `protocol-server.ts` for the server, kept apart so the CLI never loads an HTTP server).
- Checked end to end at this merge: `screenplay run` (TypeScript, 7 steps) against the new daemon, `session export` with replay, `record` in a session tab (3840×2160 frames) and the Skia render, and `session stop` removing session.json.

From E (merged after 52dbec9):

- Measured on the merged bundled CLI (load 4–8), `screenplay do` medians: type 516ms against 482–532ms for the old build, click 485–511ms against 507–513ms.
- A failed step still prints the scenario's line (`at Object.run (fail.ts:4:11)`), but Effect's run-loop frames sit between it and the message. Trim them in `failureText`.
- `explore.ts` reads the inventory index with a cast and a silent catch; `readIndex` / `decodeIndex` in resolver.ts are there for it.
- The daemon's `CommandQueue` times a command out and runs the next one, but `runStep` calls Session's Promise methods, so the timed-out step keeps going in the page. Run the `*Effect` programs (`s.clickEffect` and so on) from `runStep`, so the timeout interrupts the step.
- `toLocator` can loop when a handle's index entry points at itself and no candidate matches. It did before too.
- Re-measure pacing on a quiet machine with `npx tsx test/pacing.ts ab <old checkout> --runs 7`.

## Wave 2, as run

All of wave 1 is merged at this commit, so wave 2 splits three ways by file:

| Worker                              | Owns                                                                                                                                                                              | Effort |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| **F. Effect all the way through**   | cli.ts, mcp.ts (not tool descriptions), runner/index.ts, capture.ts, explore.ts, browser.ts, session-store.ts, live.ts `runStep`, the daemon's `runStep` call                     | xhigh  |
| **G. Structured look and `s.find`** | protocol.ts `Look`, the daemon's look command, code-mode/*, the MCP tool description                                                                                              | high   |
| **H. Cleanup**                      | the A–E follow-ups that are not F's or G's: commander, the Chromium leftovers, `output.lossless`, render import cost, cookie failures, `toLocator`, `failureText`, docs/effect.md | high   |

Then the orchestrator: gates on a quiet machine, code mode against do-by-do, an independent review, README and SKILL.md, and the PR.

From G (merged after 5fee999):

- Measured on test/fixtures/builds.html: retrying the failed builds took 1 `screenplay run` call and 1.9s with `s.findAll` and `s.find`. Reading the view first and clicking numbers took 6 calls and 2.7s, or 2 calls and 2.2s with the clicks batched. Each extra call also costs a model turn. A find with `view: false` takes 5ms, against 102ms for a look that draws its screenshot.
- At the merge, a found element that has moved is refused when other elements share its role and name (`refindElement`), rather than matched to the nearest. A scroll or a banner can shift every row by more than a row, and then the nearest is another row's button. `byNumber` still takes the nearest, as before.
- `s.look()` still draws a screenshot, so its text keeps the page-error lines. Moving it to `view: false` would save about 100ms per look.
- `find` has no way to match any role.
- `screenplay run --help` (cli.ts, F's file) still says "plus mark and look". It should name find and findAll after F merges.
- Pre-existing: the change list after a click among several same-named buttons reports buttons that never changed ("~ 8 button "Retry" is now enabled"), because the diff pairs elements by role and name in order.

From H (merged after aa5f17b):

- Library import cost, as medians of 15 runs at load 4.5–5.5: `dist/index.js` takes 255ms against 149ms for the old build, and `dist/compositor/render.js` takes 233ms against 149ms. Most of `index.js`'s extra cost is `session-store.ts` loading `protocol.ts`, which pulls in `effect/rpc`, `effect/http` and `NodeHttpClient`; loading the client only when a command is sent would remove it. Deep imports (`effect/Effect`) save only about 25ms per entry point, and a single whole-package import anywhere undoes that, so they are not used.
- `output.lossless` now encodes without loss: x264 `-qp 0` or VP9 `-lossless 1`. The mp4 needs the High 4:4:4 Predictive profile, which Safari and QuickTime cannot open.
- At the merge, all four saved recordings render frame for frame (framemd5) the same as the old build.
- `failureText` trimming is still open (cli.ts, F's).
- `tsconfig` does not cover `test/`, so the tests are only checked by running them.

From F (merged after 3dfb1e6):

- The CLI and the MCP server run as Effect programs under `runMain`, which owns SIGINT and SIGTERM (exit 130 and 143, with "Stopped by SIGINT/SIGTERM" naming the real signal). MCP `record` and `dry_run` run in-process; closing stdin stops calls in flight, as the MCP spec treats it as shutdown. A capture call gives up after 15s, so a silent daemon cannot hang a Ctrl-C.
- A `do` step runs in the daemon's fiber, so a step that runs out of budget stops in the page (`test/step-timeout.e2e.test.ts`).
- The internal Promise facades are gone: `sessionCommand(info, (daemon) => daemon.Do(…))` replaces `sendCommand`, on `sessionClient`, `reaching` and `answered`.
- A failure created inside the fiber after an await, such as target-not-found, has no scenario frame in its stack. Session's facade would have to capture the caller's stack to bring it back.
- Two of Effect's promise-resume frames are anonymous in the bundle and still print.
- At the merge: a `.ts` scenario in a package without `{"type":"module"}` loads now (tsx loads it as CommonJS), and a failure no longer prints Node's or tsx's loader frames.

## Gates at 636f84c

Alternated runs against the pre-Effect build, at the machine's resting load of about 4.6:

| Gate                                                      | Old              | New                        |
| --------------------------------------------------------- | ---------------- | -------------------------- |
| Render, short take with motion blur (5 runs, median wall) | 4.39s            | 4.47s                      |
| Render, long take with blur / without (3 runs each)       | 9.85s / 4.29s    | 9.99s / 4.23s              |
| Frames, four saved takes (framemd5, audio included)       |                  | identical                  |
| Capture cadence, p95 gap of a 4K scroll take (4 runs)     | 19, 21, 19, 19ms | 19, 20, 20, 19ms           |
| Pacing, recording mode (`test/pacing.ts ab`, 7 runs)      |                  | every step within a few ms |
| `--version` (15 runs)                                     | 188ms            | 57ms                       |
| `do type` / `do click` (F, 30 runs, against 5fee999)      | 509 / 828ms      | 515 / 847ms                |
| Library import (`dist/index.js`)                          | 149ms            | 255ms                      |

The library's extra 100ms is Effect itself (about 85ms) and its RPC client (about 30ms); Playwright costs both builds 147ms. It is paid once per process.
