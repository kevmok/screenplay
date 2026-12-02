# MCP code mode for 0.3.0

`screenplay mcp` becomes code-first. An agent drives the page, reads it and edits the journal in one script per turn. A few curated tools stay for the long operations that return images.

## What the leaders do, and what applies here

| Source                                                    | Practice                                                                                                                                                                                                                              | Here                                                                                                                                                         |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Cloudflare `codeMcpServer()`                              | One `code` tool. Its description holds generated TypeScript declarations (`{{types}}`) and an example (`{{example}}`). Tool errors become exceptions. The final reply is capped at about 6,000 tokens and marked `--- TRUNCATED ---`. | The interface is already generated from one verb table (`src/code-mode/api.ts`). Add examples, a cap and a truncation marker.                                |
| Cloudflare search + execute                               | For thousands of operations, keep the schema out of context and discover it in code.                                                                                                                                                  | Not needed. Our API is about 25 methods, roughly 1.6k tokens; the MCP guide says up to 1–5% of context is fine to load up front.                             |
| Anthropic, code execution with MCP                        | Filter and branch in code so only the result reaches the model. Keep state between runs. Bound the execution environment.                                                                                                             | Steps return data (`look`, `find`, `findAll`), and the reply is what the script returns plus what it printed.                                                |
| Anthropic programmatic tool calling                       | Document the output format. Return structured data. Keep responses concise. A poor fit is a strictly sequential flow where every call needs the model's judgement.                                                                    | Add `outputSchema` and `structuredContent`. Keep a one-script-per-look rhythm: the model still looks, then writes the next script.                           |
| MCP client best practices (2026-07-28)                    | Uncaught errors surface as the script's result, so the model can self-correct and knows which side effects are committed. Resource limits. Truncate console output. Each brokered call is still checked.                              | A failed step names its line, and the steps before it stay journaled. Every `s.*` call is still one journaled, separately logged step. Fix A bounds the run. |
| AAIF, "where code mode belongs"; Cloudflare portal policy | Don't wrap code mode twice. A host with its own code execution should get plain tools.                                                                                                                                                | `screenplay mcp --tools all` keeps the classic per-step tools for hosts that script MCP themselves.                                                          |
| Playwright MCP                                            | `browser_run_code_unsafe` is an escape hatch next to 25 curated tools.                                                                                                                                                                | Here code is the front door. The `s` API is the scenario API the agent is ultimately writing, so a script is a draft of the deliverable, not a detour.       |

## Tools

The default is `screenplay mcp`, with 5 tools:

1. `screenplay_run` takes `{ code?, timeout?, screenshot? }`. In scope are `s` (page steps, each one journaled), `journal`, `console`, `sleep`, and bounded timers. With no code, it only returns the view, which replaces `screenplay_look`.
2. `screenplay_dry_run`: unchanged. It returns the contact sheet image.
3. `screenplay_record`: unchanged. It is long and writes the video, so it stays a separate call the host can approve on its own.
4. `screenplay_start`: unchanged. It handles login setup, the start URL and a headed browser.
5. `screenplay_stop`: unchanged.

`screenplay mcp --tools all` also exposes `screenplay_do`, `screenplay_look`, `screenplay_mark`, `screenplay_journal` and `screenplay_export`, exactly as they are today.

## The script API

```ts
interface Journal {
  /** The journaled steps, oldest first. */
  entries(): Promise<JournalEntry[]>;
  drop(ids: number | number[]): Promise<void>;
  /** Drop every step except these. */
  keep(ids: number[]): Promise<void>;
  /** Mark steps as setup: replayed before the recording starts, not recorded. */
  setup(ids: number | number[]): Promise<void>;
  clear(): Promise<void>;
  /** Write the journal as a scenario file, replay it in a fresh tab to verify it, and return what happened. */
  export(
    file?: string,
    opts?: { name?: string; verify?: boolean },
  ): Promise<{ file: string; steps: number; verified: boolean; notes: string[] }>;
}
interface JournalEntry {
  id: number;
  code: string;
  setup?: boolean;
  mark?: string;
}
```

`journal.*` calls go through the same daemon requests as `screenplay journal` and `screenplay export`. They are not steps and are not journaled. Each is a row in the verb table, so the interface, the argument checks and the requests stay in one place, as they do for `s`.

## The description

The tool description is laid out in this order:

1. What the tool is, and when to use it: every page interaction.
2. The rules:
   - Each `await s.*` is one journaled step.
   - A failed step throws. `try`/`catch` works.
   - An uncaught failure stops the script, the reply names its line, and the steps before it stay journaled.
   - Whatever the script returns comes back as JSON, as does what it prints.
   - The reply is capped. Filter in code.
3. The generated interface: `s`, `journal`, `PageElement`, `Look`, and each step's result, with JSDoc on each member.
4. Three short examples:
   - find a row, then click the button within it;
   - wait for a status with a loop and return what changed;
   - clean up and export the journal.

Measure it with `tools/list`. The 5 tools should come in under the current 10 (about 3.1k tokens).

## The reply

- **`content`:**
  - One line per step, with what changed.
  - What the script printed.
  - `returned <json>`.
  - On failure, the line and the error.
  - The numbered view and its screenshot, unless `screenshot: false`.
- **`structuredContent`**, declared as `outputSchema`:
  ```
  { ok, steps: [{ n, call, line, ok, changed: string[] }], output: string[], returned?: unknown,
    error?: { line?: number, message }, view?: { url, title } }
  ```
- **The cap.** Text past about 24k characters is cut with `--- truncated: filter or summarize in the script ---`. The structured copy is cut the same way.

## Before anything runs

The script is parsed and every `s.<name>` and `journal.<name>` member it uses is checked against the API. An unknown name fails the run before any step runs, with the nearest name suggested. A script that calls `s.clik` should not run three steps first and then fail.

## Bounds

Fix A (`src/code-mode/run.ts`) makes the whole run bounded, including code after an `await`, and makes the script's unawaited rejections the run's failure. Code mode for MCP depends on that fix. If Fix A runs scripts in a worker thread, also set `resourceLimits` so a runaway allocation fails the run instead of the server.

## State between runs

Values the script stores on `state` (one object per MCP server, cleared by `screenplay_stop`) are there on the next run. A found `PageElement` stays usable, because a step finds it again by role and name.

## Docs and tests

- **Docs:** In `skills/screenplay/SKILL.md` and the README's MCP section, present code mode first, list the 5 tools and `--tools all`, and update the examples. Add a CHANGELOG line under For agents.
- **Tests (`test/mcp.test.ts`):**
  - The tool list in both modes.
  - The `outputSchema` matches the `structuredContent` of real replies.
  - Truncation.
  - Unknown-member pre-checks.
  - The journal methods.
  - An end-to-end over stdio using only the 5 tools: rehearse a flow on `test/fixtures/builds.html`, clean up the journal and export from a script, then dry-run and record the export.
- **Gate:** run that flow with both tool sets and compare the tool calls and reply bytes it takes.

## Measured (0.3.0)

- **`tools/list`** (the JSON of the `tools` array): the ten tools at b3acb87 were 11,470 characters. Code mode's five are 10,800, `screenplay_run` with its `outputSchema` 8,899 of them. `--tools all` lists 14,302.
- **The gate** (`test/mcp-stdio.e2e.test.ts`; `npx vitest run test/mcp-stdio.e2e.test.ts --silent=false` prints it). One flow on `test/fixtures/builds.html`: look around, mark the start, retry the failed build, make a slip, drop the slip from the journal, export, then dry-run, record and stop. Screenshots are on, as they are by default.

  |                               | Tool calls to the export | Reply bytes to the export | Tool calls in all | Reply bytes in all |
  | ----------------------------- | ------------------------ | ------------------------- | ----------------- | ------------------ |
  | Code mode, 5 tools            | 2                        | 55,293                    | 5                 | 226,130            |
  | `--tools all`, per-step tools | 11                       | 305,402                   | 14                | 475,070            |

- **Departures from this plan.** `journal.keep(ids)` means what `screenplay journal keep` means (export these though they look like a detour), not "drop every step except these". It is the same daemon request, and one word should not mean two things. `drop`, `keep`, `setup` and `clear` resolve to the journal after the change, and `JournalEntry` carries `lands` (where the export puts the step) in place of `setup` and `mark`. `journal.export` also takes `from` and `force`, as `screenplay_export` does, since code mode has no other way to pass them. Steps in the structured reply carry their journal `id`, and a cut reply sets `truncated`.
