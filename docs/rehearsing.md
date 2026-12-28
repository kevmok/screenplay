# Rehearsing and MCP

screenplay records in two steps so agent think time never enters the video. First, you or your agent rehearse the path in a live browser or desktop app. Then you export the journal as a TypeScript scenario and record the replay.

## Setup

Install the package and download Chromium once (about 550 MB on macOS):

```bash
npm i -D screenplay-video
npx screenplay setup
```

If a Linux server lacks Chromium system libraries, run `npx screenplay setup --with-deps`. Run `npx screenplay doctor` at any time to check Node, FFmpeg, Chromium, `screenplay-gpu`, and native desktop permissions.

## Rehearse from the CLI

Start with `do goto`. Each command prints the visible controls as a numbered list grouped by landmark and saves a screenshot with matching numbers drawn on it.

![Numbered boxes around each control in a dialog](media/view.jpg)

```text
$ npx screenplay do goto http://harbor.localhost:4383/#/p/dashboard
Starting a browser session...
✓ #1 await s.goto("http://harbor.localhost:4383/#/p/dashboard");
url: blank -> /#/p/dashboard
header
  1 link "Acme Inc" -> /#/
  3 searchbox "Search projects"
main
  14 button "Promote dark-mode"
view: /tmp/screenplay-view-9222/001-step1.jpg
```

Act by number, by plain words, by `role:name`, by `text=...`, by `css=...`, or by `x,y` coordinates:

```bash
npx screenplay do click 14
npx screenplay do click "promote to production"
```

After a dialog opens, screenplay lists only the controls inside it. Subsequent steps print only what changed (`+` added, `-` removed, `~` state changed) along with alerts and page errors. screenplay reads element roles from markup and never clicks elements to probe what they do.

Available rehearsal verbs:

- `click`, `dblclick`, `right-click`, `type`, `press`, `drag <from> <to>`
- `select <target> <option>` (sets native `<select>` elements directly and clicks custom lists open)
- `upload <target> <file>` (accepts file inputs, labels, dropzones, or chooser buttons)
- `zoom`, `zoom-out`, `spotlight`, `spotlight-off`, `callout`, `callout-off`, `caption`
- `redact`, `unredact`, `wait`, `wait-for`, `menu`
- `lapse <speed>` ... `end` and `trim` ... `end` (wrap slow waits during rehearsal)

## Run several steps at once

When you know the next few targets, send one script with `npx screenplay run script.ts` (or `screenplay_run` over MCP). Each `s` call journals like `do`, and `s.find`, `s.findAll`, and `s.look` return page elements as data:

```ts
for (const row of await s.findAll("row", /failed/i)) {
  await s.click(await s.find("button", "Retry", { within: row }));
  await s.waitFor(`${row.name.split(" ").slice(0, 2).join(" ")} passed`);
}
```

Elements found through `s.find` journal by role and name, never by temporary index numbers.

## Mark, export, and record

```bash
npx screenplay mark start                # start the video here
npx screenplay mark setup                # mark unrecorded setup steps
npx screenplay journal                   # inspect, keep, or drop recorded steps
npx screenplay session export demo.ts    # replay to verify, then write demo.ts
npx screenplay record demo.ts            # fast-capture & render recordings/demo-<time>/output.mp4
```

Steps that cancel each other out, such as opening and closing a menu, drop automatically on export.

If a session is running, `record` and `dry-run` reuse a tab in that browser so login state and cache carry over. Over MCP, pass `screenplay_record { fromSession: true }` to export without an extra verification pass and record immediately on the warm browser. Pass `--no-session` to launch a fresh browser.

## Self-checking review sheets

Every `record` run writes two images next to the video:

- `steps.jpg`: one labelled frame per recorded step.
- Keyframe sheet: frames sampled across the finished video.

The command output also prints warnings for zooms that do not fit, typing that landed nowhere, loading spinners, failed network requests, and long still stretches.

Use `npx screenplay dry-run demo.ts` to verify pacing without capturing frames when a take creates data that is slow to reset.

## Faster authoring (`capture-human`, `dev`, `heal`, and Playwright import)

- **Record a human walkthrough:** Run `npx screenplay capture-human <url> -o demo.ts` to click through your app in a headed browser with a compact recorder bar. Screenplay coalesces typing, skips password values, strips detours, and writes a clean TypeScript scenario.
- **Watch mode:** Run `npx screenplay dev demo.ts --draft` to watch the scenario and its local imports. Look-only edits re-render through `.render-cache` without relaunching Chromium; step edits re-record from the earliest changed checkpoint.
- **Self-healing selectors:** When UI copy or layout changes break a target, run `npx screenplay heal demo.ts` (optionally `--take <dir>`) to score candidate repairs against live DOM and `layout.jsonl`, then `--apply` to verify a clean replay before writing. Login, 404, and error pages are refused automatically.
- **Import Playwright traces:** Run `npx screenplay import-trace trace.zip -o demo.ts` to convert an existing Playwright test trace directly into a scenario.

## The MCP server

Register the MCP server so coding agents run code-mode scripts instead of one shell call per step:

```bash
claude mcp add screenplay -- npx -y screenplay-video mcp
codex mcp add screenplay -- npx -y screenplay-video mcp
```

For other MCP clients, configure `{"command": "npx", "args": ["-y", "screenplay-video", "mcp"]}`. The MCP server and CLI share one active session, and each git worktree hashes automatically to its own default session port so parallel agents in separate worktrees never collide.

The MCP server sets read-only and destructive tool annotations, returns typed `structuredContent` alongside text replies, streams `notifications/progress` during long captures and encodes, persists `scriptState` across server restarts until `screenplay_stop`, attaches a failure screenshot on capture errors, and exposes take artifacts (`manifest`, `steps.jpg`, keyframes, warnings) as lazy `screenplay://take/<id>/*` MCP Resources so agents fetch images only when needed.

Default studio tools (`screenplay mcp`):

| Tool                                                                                   | Purpose                                                                                                            |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `screenplay_run {code, timeout, screenshot}`                                           | Runs a script against `s`, `journal`, and persistent `state` on a warm worker. With no code, returns current view. |
| `screenplay_record {file, fromSession, render, presets, chapter, from, take, draft}`   | Records, renders, and reviews a take (or exports & records in one pass with `fromSession: true`).                  |
| `screenplay_preview_sheet {dir, config, count, timestamps, width, columns, grid}`      | Renders a 6–12 tile JPEG visual QA sheet in milliseconds with no video encode (supports unsaved overrides).        |
| `screenplay_edits {dir, add, replace, removeIndices, clear, preview}`                  | Lists or mutates render-time zoom, caption, spotlight, callout, and timing (`cut`, `freeze`, `speed`) edits.       |
| `screenplay_frame {dir, at, config, grid, boxes, chapter}`                             | Renders an annotated single frame at an exact timestamp with redacted metadata masked.                             |
| `screenplay_render {dir, out, preset, outputs, draft, config, contactSheet, saveLook}` | Renders an existing take to MP4, WebM, GIF, WebP, or presets using incremental segment caching.                    |
| `screenplay_dry_run {file, fast, scale}`                                               | Replays a scenario at recording pace without capturing frames.                                                     |
| `screenplay_start {scenario, url, headed, viewport, app, appArgs, driver, cua}`        | Starts a browser session, hidden Electron app, or native desktop session.                                          |
| `screenplay_stop`                                                                      | Closes the session and clears `state`.                                                                             |

Pass `screenplay mcp --tools all` to expose per-step tools (`screenplay_do`, `screenplay_look`, `screenplay_mark`, `screenplay_journal`, `screenplay_export`) for hosts that run their own code mode.
