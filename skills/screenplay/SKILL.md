---
name: screenplay
description: Record web apps, terminals, hidden Electron apps, native desktop apps, or mobile simulators with screenplay (the screenplay-video npm package). Use for demo videos, GIFs, interactive tours, MDX guides, PR walkthroughs, or Playwright E2E recordings. Covers setup, MCP 2026 resources, worktree auto-sessions, rehearsal scripts, capture-human, dev watch, self-healing selectors (heal), Playwright trace import, recording takes, and reviewing results. For editing scenario files use screenplay-scenarios. For preview studios, looks, motion craft, comparisons, tours, localization, or re-exporting use screenplay-look. For planning and publishing a video use demo-video.
---

# screenplay

screenplay records web apps in headless Chromium. On macOS and Windows it can launch Electron apps hidden or attach to a running native window in the background. For those, start with [Desktop apps](#desktop-apps-electron-and-native). Rehearse the steps, export a scenario and record its replay so thinking time stays off camera. The cursor, camera, frame and overlays are drawn afterwards.

The loop, Fast First Cut then Slow Down and Edit, runs in this order:

1. **Plan** three to six beats, and where the output goes.
2. **Author** by picking the fastest source path below: reuse a Playwright test, record a human walkthrough, or rehearse in code mode. Always pass `screenshot: false` on `screenplay_run` when you only need text diffs or returned elements, because inline images consume vision context without helping element lookup.
3. **Mark** where the video starts, then capture fast in one pass: `capture.pacing: "fast"` is the default (synthetic Bezier cursor moves, fast typing, quiet-detect waits; independent `s.chapters([...])` run in parallel). Over MCP, call `screenplay_record { fromSession: true, file: "demo.ts", draft: true }` (or `render: false`) to export with `verify: false` and record on the warm session browser without a redundant replay. Over CLI, export then record.
4. **Review and edit in post** without re-recording: inspect with `screenplay_preview_sheet` (`npx screenplay preview-sheet <take>`, ~60 to 150 ms, zero video encoding), apply zooms, overlays, and timing edits (`cut`, `freeze`, `speed`) with `screenplay_edits`, inspect exact pixels with `screenplay_frame`, and export final files with `screenplay_render`.
5. **Fix** with the tree in "After the review": edit in post first, run `screenplay heal` for drifted selectors, run `screenplay dev` while iterating, edit the scenario only for new page behavior, or rehearse again for new targets.

## Pick the authoring path

Walk this tree before starting a browser session. Never hand-type selectors when an existing test or live DOM can prove them.

```
How do you already have the flow?
├── An existing Playwright test → wrap its page with `withScreenplay(page)` or
│   `import { demo } from "screenplay-video/demo"` (zero-cost no-op unless
│   `SCREENPLAY_RECORD=1`), or run `ScreenplayReporter` from `screenplay-video/reporter`.
├── A Playwright `trace.zip` → `npx screenplay import-trace trace.zip -o demo.ts`.
│   Drops failed retries and places `startRecording()` after login setup.
├── A Maestro mobile `.yaml` flow → `npx screenplay import-maestro flow.yaml -o mobile.ts`.
├── A human wants to click through the app once → `npx screenplay capture-human <url> -o demo.ts`.
│   Coalesces typing, skips password values, strips detours, and writes verified TypeScript.
└── An agent is discovering and scripting the flow → rehearse with `screenplay_run`
    (MCP) or `npx screenplay run` (CLI), then export.
```

## Install and set up

Once per project. Every step is safe to repeat.

1. If `package.json` (in the project or in a `videos/` folder) already lists `screenplay-video`, skip to step 4.
2. Run `node -v`. It must be 22.19 or later. If it is older or missing, tell the user and stop, because nothing else runs without it.
3. Install the package next to where the scenarios will live, because an exported scenario runs `import … from "screenplay-video"`.
   - A JavaScript or TypeScript project: add it as a dev dependency with the package manager the lockfile shows (`npm i -D screenplay-video`, `pnpm add -D`, `yarn add -D`, `bun add -d`).
   - Anything else, or when the app's dependencies must stay untouched, give the videos their own folder and run every screenplay command from it:
     ```bash
     mkdir -p videos && cd videos && npm init -y && npm pkg set type=module && npm i -D screenplay-video
     ```
4. For desktop apps, run `npx screenplay setup --app <app>`. For web apps, run `npx screenplay setup`. It downloads Chromium once per machine, checks ffmpeg and the Skia renderer, and starts a headless browser. It ends with `Ready.` or with `✗` lines; `references/troubleshooting.md` ("Setup and doctor") fixes each. On Linux, a missing system library is the usual `✗`: run `npx screenplay setup --with-deps`, which needs sudo, and without sudo give the user that command.
5. Register the MCP server if the agent you run in supports MCP:
   ```bash
   claude mcp add screenplay -- npx -y screenplay-video mcp     # Claude Code
   codex mcp add screenplay -- npx -y screenplay-video mcp      # Codex
   ```
   Other clients take `{"command": "npx", "args": ["-y", "screenplay-video", "mcp"]}`. MCP servers load when a session starts, so the tools appear in the next session. Don't wait for them: use the CLI for the rest of this one, and tell the user a restart gives them the MCP tools.

To update: `npm i -D screenplay-video@latest`, then stop the session (below).

Check `npx screenplay --version` before planning. Use `npx screenplay --help` to confirm subcommands (`capture-human`, `dev`, `heal`, `compare`, `export-tour`, `lint`, `render-batch`, `promote-edits`) before relying on them.

## MCP or CLI

```
Is screenplay_run in your tool list?
├── Yes → rehearse with screenplay_run (always pass screenshot: false when reading data),
│   capture in one pass with screenplay_record { fromSession: true }, and edit/render in
│   post with screenplay_preview_sheet, screenplay_edits, screenplay_frame and
│   screenplay_render.
│   ├── Need images only on demand? → omit inline screenshots and read lazy MCP resources
│   │   at `screenplay://take/<id>/*` (manifest, steps.jpg, keyframes, warnings).
│   ├── Long encode or capture? → wait for streamed `notifications/progress` instead of
│   │   re-calling tools. Read structured failure frames and error codes before retrying.
│   └── Does your host write code that calls MCP tools itself?
│       └── Yes → register `screenplay mcp --tools all` instead. It adds one tool per
│                 step (screenplay_do, screenplay_look, screenplay_mark, screenplay_journal,
│                 screenplay_export), so the host doesn't wrap one code mode in another.
└── No → the CLI. `npx screenplay run script.ts` (or `run -` with the script on stdin)
          takes the same scripts, and `preview-sheet`, `frame` and `render` handle post.
```

MCP tool annotations mark read-only inspection tools (`screenplay_frame`, `screenplay_preview_sheet`, `screenplay_dry_run`) separately from mutating or destructive tools (`screenplay_stop`, `screenplay_edits` clear), and `scriptState` persists across MCP restarts until `screenplay_stop`. Every MCP call and its CLI command are in `references/code-mode-api.md` ("MCP and CLI").

## The session

For a web app, the first step starts one headless Chrome that every later step, the MCP server and the CLI all share. It runs until you stop it.

- **Stop it when you finish, and after every update** (`screenplay_stop` or `npx screenplay session stop`), because a session keeps running the code it started with.
- **Worktree-scoped ports prevent collisions automatically.** Each git worktree hashes to its own default session port, so parallel agents in separate worktrees never collide on port 9222. Set `SCREENPLAY_SESSION_PORT=<free-port>` only when two agents run inside the exact same checkout directory, and pass that same port to every command, `record` and `dry-run` included.
- **Start the session with the scenario whose config the take will use** (`screenplay_start {scenario: "demo.ts"}`, or `--scenario demo.ts` on the first command): a login, a `clean` page, a phone viewport. The session keeps the settings it started with, so a rehearsal without them waits for text and clicks a layout the take won't have.
- **Web takes can run in a tab of the session**, with its login and data. A record log line `Not using the session browser: <why>` means the scenario's browser settings differ from the session's, and the take runs in a fresh browser, logged out unless the scenario logs in itself (exported scenarios do). `--no-session` always uses a fresh browser.

## Plan before the first goto

Write the beats down: three to six, each something the viewer sees change ("open Builds, retry the failed build, show it passing, zoom on the status"). Rehearse only those, because the plan is what tells a step that belongs in the video from looking around.

Ask where the video goes before you plan its length and its viewport, because both are fixed once the take is recorded:

```
Where will it be watched?
├── Inline in a README, issue or pull request → 5 to 15 s, one or two beats. A GIF costs
│   about 0.5 MB a second and GitHub refuses images over 10 MB. Up to 60 s only when the
│   user accepts a WebP (screenplay-look, "Which file").
├── A phone feed (Shorts, Reels, TikTok, Stories) or a phone video → 20 to 60 s, and one
│   9:16 file serves every one of those feeds
│   ├── The app has a phone layout → record at a phone size, and start the session with
│   │   the same scenario so you rehearse the phone layout (below). Record or render it
│   │   with --preset phone: 1080x1920, the page on a phone's screen.
│   └── It doesn't → record the desktop page as usual; --preset vertical crops it.
├── A walkthrough or training video longer than 60 s → chapters (screenplay-scenarios,
│   "Chapters"). A failure then records one chapter again, not the whole video.
└── Anywhere else → 20 to 60 s. Make two videos rather than one longer one: each is
    easier to get right and to watch.
```

Several places → one take, and one file per place from the same render (screenplay-look, "Which file").

A phone take starts from a scenario that only sets the browser. Write it before the first goto, start the session with it, and the export inherits its config:

```ts
// phone.ts
import { defineScenario, viewports } from "screenplay-video";
export default defineScenario(
  { name: "settings-phone", viewport: viewports.phone /* , clean: true */ },
  async () => {},
);
```

```bash
npx screenplay session start --scenario phone.ts     # or screenplay_start {scenario: "phone.ts"}
```

- **Decide on `clean` before the first goto.** An app served by a dev server (next dev, vite, astro dev, nuxt dev), or one with a cookie banner or relative dates, gets `clean` in the scenario the session starts with (screenplay-scenarios, "A clean page"). If the first view shows one you didn't expect, add `clean`, stop the session and start it again, because a session keeps the settings it started with.
- **Start on a settled page.** Navigation and loading go before `mark start`, so the first frame isn't a spinner.
- **Create the data the video needs before rehearsing**, in setup steps or through the app's API, because the viewer waits through every form you fill on camera. Create it on camera only when creating it is the point.
- **Rehearsals change real data, so make every take start from the state the rehearsal started from.** Use names that can't collide with an earlier take ("acme-prod-2"), and restore what the path changes (a saved setting, a deleted row) in setup steps after `s.mark("setup")` or through the app's API. Otherwise the second run fails on "name already taken", or finds the setting already saved and shows nothing changing.
- **Type what the viewer should read**: realistic names and values, never "test123", because they end up on screen.

## Reading the page

A step that reaches a new page or opens a dialog replies with the **view**: every element on screen, numbered, grouped by region, with what its markup says it does.

```
main
  5 button "More" [collapsed] (opens menu)
  6 checkbox "Show passed" [on]
  10 button "Retry"
off screen: 22 more elements. Headings: 30 "Members", 41 "Billing"
```

Other steps reply with what changed: `+` new elements with their numbers, `-` removed ones, `~` state changes, and alerts, dialogs and page errors (`!`). That report is enough to choose the next step, so never look again after every step. Open the screenshot only when the text can't answer: icons, layout, a chart, how a state looks on camera. Never click anything to learn what it does, because a Delete button clicked to find out really deletes.

## Pick the target

```
Where does the target come from?
├── The latest view, and nothing has navigated since → its number: s.click(10)
├── It depends on what the page shows (the Failed row, each tab)
│   → let the script pick it: s.find / s.findAll, then pass the element
├── You know its label, but the page changed since the view → plain words:
│   s.click("create project")
├── Several elements share the name → its number, or
│   s.find("button", "Retry", { within: row }). The export tells them apart
│   by the text next to them (`near`).
├── It has no accessible name (canvas, code editor, terminal) → css=… or "x,y"
└── A control literally named with digits → "button:2", because "2" is a number
```

Numbers refer to the latest view only. The export never writes them: each becomes a role and name, or text.

## Selects and file uploads

```
What does the view say about the control?
├── combobox "Plan" [= "Free"] (3 options): a native <select>
│   → s.select(n, "Pro"). It is set directly, with a click shown, because a native
│     dropdown never shows in a headless capture.
├── (opens listbox), or a combobox with no option count: a list the app draws
│   → s.select(n, "Singapore"). It opens with a click and the option is clicked.
└── (file upload), or a button that says Upload or Attach
    → s.upload(n, "fixtures/acme-logo.png"), or a list of paths.
```

- **Never click a list open and then click its option as two steps.** `s.select` is one step that fails at once with the options the list has; two clicks fail the second with only the elements near its name.
- **Keep upload files in a folder next to the scenario, such as `fixtures/`, with names that look real** (`acme-logo.png`). The export writes a path relative to the scenario, so a file outside that folder breaks the take on another machine, and most apps show the file name on screen.

## Write scripts

A script is the body of an async function, in TypeScript or JavaScript, with `s`, `journal`, `state`, `console` and `sleep`. Each `await s.<verb>(…)` is one journaled step. The full interface is `references/code-mode-api.md`.

**One script per look.** Put in a script every step whose target you know from the latest view or from labels you have read. Send it, read the reply, then write the next one. A script can't see the page between its steps except through `s.find` and `s.look`, so a step you guess from memory is the one that fails. One script still replaces a model turn per step, which is where most rehearsal time goes.

```
How much goes in this script?
├── Every target is known → all of those steps
├── Only the first few are known → those, then look at the reply
└── The next target depends on data → s.find / s.findAll in the script
```

```ts
await s.mark("start");
for (const row of await s.findAll("row", /failed/i)) {
  const build = row.name.split(" ").slice(0, 2).join(" "); // "Build 102"
  await s.click(await s.find("button", "Retry", { within: row }));
  await s.waitFor(`${build} passed on retry`, { timeout: 60000 });
}
return (await s.findAll("row")).map((r) => r.name);
```

- **Return only what you will read, under 2,000 characters.** Map elements to names or ids. The reply is cut at about 24,000 characters, and the view comes back after every script anyway. Over MCP, pass `screenshot: false` to a script that only reads data.
- **Wait for the app with `s.waitFor("<text that appears>", { timeout })`, never with `s.wait(ms)` or `sleep`.** A guessed wait is too short on a slow day and dead air on a fast one; `waitFor` ends when the text shows, and the take replays it the same way. The default is 30000 ms; give a deploy what it really needs. `s.wait` is only for giving the viewer a beat.
- **Handle an element that may not be there with `s.find` and `if`:** `const b = await s.find("button", "Dismiss"); if (b) await s.click(b);`. A plain-words `s.click("Dismiss")` fails when nothing matches, and a step given `null` fails with "target must be string, number or object".
- **Use `try`/`catch` only around a step you will handle when it fails**, such as a `waitFor` that may time out. An uncaught failure stops the script there.
- **After a failure, send only the rest.** The reply names the failed line, and the steps before it stay journaled, so re-sending the whole script repeats them.
- **Keep cross-run data on `state`**: ids you created, names you found. Element numbers change from view to view. Over MCP `state` lasts until `screenplay_stop`; `npx screenplay run` starts each run with `{}`.
- A run gives up after 120000 ms (`timeout`, or `--timeout`), wherever it is, and the steps before stay journaled. A misspelt method such as `s.clik` runs nothing, and the reply names the method you meant.

This `s` is not a scenario file's `s`. It has no `s.page`, `s.ready`, `s.run` or `s.keep`, and no step options such as `wpm` or `scale`, so a script that uses one runs nothing. Those belong in the exported file (screenplay-scenarios).

## Wrap slow steps while you rehearse

A wait plays in real time in the video unless it is wrapped. Wrap it in the rehearsal, so the export writes the wrapper and the scenario needs no edit.

```
How long did the waitFor take? Its reply says "met after N s".
├── Under 4 s → no wrapper. A take warns at 4 s of nothing moving; below that it is pacing,
│   and the render already plays a spinner of 1 s or more 4x faster.
└── 4 s or more
    ├── The viewer watches it happen: a build log, a progress bar, stages ticking off
    │   → s.lapse(factor, async () => { … }), factor = seconds ÷ 2.5, at least 2:
    │     a 20 s build is 8, a 60 s one 24. That leaves 2 to 3 s on screen.
    └── Only the end matters: a spinner, a blank page loading
        → s.trim(async () => { … }), cut to 600 ms.
```

The why of each branch, and `s.keep` for a spinner that is the point, are in screenplay-scenarios ("How a wait plays").

```ts
await s.lapse(8, async () => {
  await s.click("redeploy");
  await s.waitFor("Deployed in", { timeout: 60000 });
});
```

- **Put the step that starts the wait and its `waitFor` in one wrapper**, so dropping the wrapper drops both and the journal never keeps a click whose wait is gone. Only the waits play faster.
- **Over the CLI: `npx screenplay do lapse 8` (or `do trim`), the steps, then `npx screenplay do end`.** Every step until `end` joins the group, so always send `end` before the next beat.
- **Never nest a wrapper, and never `mark` start or setup inside one.** Both are refused, because a scenario applies only the outer one and a mark inside would split the time-lapse between setup and the recording.
- `journal.drop(id)` of the wrapper drops it and every step inside; a drop of one step inside keeps the wrapper around the rest. A script that stops inside a wrapper closes it.

## Mark, tidy, export

0. **Redact real customer data in the first script that shows it, by CSS selector**: `await s.redact("css=.customer-name")`. A selector hides every match, rows that load later included, in the views and in the take; a redaction sent before `mark("start")` lands in the setup, so the take still hides it. Never redact by `text=Acme Corp` or by name, because the export writes the hidden name into a file that gets committed. The view lists roles and names, not classes: read the selector from the app's source, or ask the user. What to redact is screenplay-scenarios ("Private data").
1. **`s.mark("start")` where the video begins.** Everything before it is looking around and stays out. Put `s.mark("setup")` before it for preparation the export should replay unfilmed, such as opening a project.
2. **Leave detours alone.** Steps that bring the page back to an earlier state, like opening a menu and closing it, are dropped automatically.
3. **Check the journal, then export, from one script:**
   ```ts
   const off = (await journal.entries()).filter((e) => e.code.includes("Settings"));
   await journal.drop(off.map((e) => e.id));
   return journal.export("demo.ts"); // { file, setup, steps, verified, notes }; a failed replay throws
   ```
   `journal.keep(ids)` rescues a step wrongly taken for a detour, and `journal.setup(ids)` moves steps to the unrecorded setup.

The export inherits the config and login of the scenario the session started with (`from` overrides it). It writes a beat between steps (`s.wait(800)`, 600 after typing) and a pause before the end, so never add waits in the rehearsal for pacing. Into an existing file it replaces only the steps block (screenplay-scenarios, "The exported file"), and refuses a block edited by hand: export to a new file, or pass `force: true` (`--force`), which overwrites the whole file.

## Record and review the take

`screenplay_record { fromSession: true, file: "demo.ts", draft: true }` exports the active session with `verify: false` and records immediately on the warm session browser in 1 pass (no redundant verify replay). Or pass `{ file: "demo.ts" }` for an existing scenario, `{ render: false }` to capture raw frames + `steps.jpg` only for immediate post-editing, or `npx screenplay record demo.ts`. Recording writes `recordings/<name>-<time>/` with `output.mp4` (or `draft.mp4`), `steps.jpg` and keyframe sheet, and returns JSON with `warnings` when there are any. When the plan named a place, add its preset (screenplay-look, "Which file"): `--preset readme` or `screenplay_record {file, presets: ["readme"]}` also writes that file and its own keyframe sheet, listed under `outputs`.

Automatic zooms are off by default. Use `record --auto-zoom` to group clicks and typing into smooth pans. Manual zooms win. To tune the camera, set `zoom.auto` in the scenario or [render the take again](../screenplay-look/SKILL.md#follow-clicks-and-typing) (`screenplay_render { dir, config: { zoom: { auto: true } } }`).

Review every take in this order.

1. **`warnings`.** Each names what happened and what to change. Fix them unless the video meant it (a loading bar that is the point of the beat). `references/troubleshooting.md` gives the fix for each.
2. **`output-keyframes.jpg`** (or `screenplay_preview_sheet` / `npx screenplay preview-sheet <take>` in ~60–150ms when `render: false`), showing zooms, spotlights, callouts, captions, temporal edits and the cursor. Check that every planned beat is on it and that nothing the viewer must read is cut off, on each sheet, because a vertical cut can crop away what the 16:9 sheet shows.
3. **`steps.jpg`**, the page after each step, redacted as the video is. Check that each step landed, that nothing is loading or broken, and that no customer name or figure shows.

Fix look, framing, overlay, and timing issues in post first (`screenplay_edits`, `screenplay_preview_sheet`, `screenplay_frame`, `screenplay_render`). Only record again when the page behavior or capture viewport itself must change. A take is done when its warnings are gone or intended, every beat shows on the keyframe sheet, and nothing is cut off. Share the video, the GIF or the sheets, never the take folder (screenplay-scenarios, "Private data").

A take recorded in chapters reviews each chapter as a take, and a failed chapter is recorded again alone: follow screenplay-scenarios, "When a chapter fails".

## After the review

```
What needs to change?
├── A target broke after a UI copy or layout change
│   → run `npx screenplay heal demo.ts` (add `--take <dir>` if a previous take exists).
│     Inspect the proposed diff and confidence score, then run `npx screenplay heal demo.ts --apply`
│     so screenplay verifies a clean replay before writing. Never apply a repair on a login,
│     404, or error page; `heal` refuses those automatically.
├── You are iterating on a scenario and its local helpers
│   → run `npx screenplay dev demo.ts --draft`. Look-only changes re-render through
│     `.render-cache` without relaunching Chromium; step changes re-record from the
│     earliest changed checkpoint.
├── The path: a different click order, a missing or wrong step
│   → rehearse that part again and export (to a new file if you edited the steps block).
│     A rehearsed target is proven by the export's replay; a typed one is a guess.
├── What happens on the page while it records: timing, typing speed, a pause, a wait's
│   time-lapse or trim, an s.sound cue, what is redacted, the viewport or device
│   scale, 3D lifts, terminals, multi-actor stages, and overlays of takes still to record
│   → edit the scenario (screenplay-scenarios), then record again (or resume with
│     `record --from-step <name|n>` when checkpoints exist)
└── How the recorded take looks, its timing edits, or which file it becomes: background,
    window, device frame, tilt, logo, PiP video, cursor, keys, motion physics, kinetic
    captions, cards, progress bar, click and key sounds, music, voiceover, codec, size,
    aspect ratio, brand kit, localization, interactive tour, MDX guide, A/B compare, GIF,
    WebP, subtitles, auto-zoom, a size limit, loading speed, redaction box, timing edits
    (`cut`, `freeze`, `speed`), or a zoom, caption, spotlight or callout of this take
    → edit in post (screenplay-look). Never record again for these: the take keeps its raw
      frames and where each named element was. Check changes in ~60 to 150 ms with
      `screenplay_preview_sheet` (`npx screenplay preview-sheet <take>`), save edits with
      `screenplay_edits`, inspect pixels with `screenplay_frame` (`npx screenplay frame`),
      and export with `screenplay_render` (`npx screenplay render <take>`).
```

Open `npx screenplay preview <take>` for visual editing: on Apple Silicon it opens the native Metal Preview Studio; on Linux, Windows, and Intel Macs (or with `--web`) it opens the browser-based Web Studio on `127.0.0.1`. Run `npx screenplay promote-edits <take> demo.ts --apply` to merge saved look and timeline edits back into `defineScenario({ ... })`. See [Edit in the Metal preview](../screenplay-look/SKILL.md#edit-in-the-metal-preview).

## Desktop apps (Electron and native)

screenplay records both **Electron apps** (launched hidden with their own Chromium) and **native macOS / Windows apps** (attached in the background via `screenplay-native`, AX / UI Automation, and ScreenCaptureKit / Windows.Graphics.Capture) while the person at the computer keeps working.

```
Check the app with `npx screenplay doctor --app <path | bundleId | name>`:
├── Electron app with "inspectFuse": "on" or "none" → Electron hidden mode (below)
├── Electron app with "inspectFuse": "off" → can't keep its windows hidden over CDP.
│   Tell the user; try its web version, or pass driver: "native" if its window is already open.
└── Native macOS/Windows app → Native background mode (below)
```

### Electron apps (hidden)

1. **Start the session on the app**, with what it opens: `npx screenplay session start --app <path> --app-arg <folder> --app-arg <file>`, or `screenplay_start {app, appArgs}`. Each session and each take launches its own copy with an empty profile in a temp folder, so the user's own running copy is untouched and every take starts from the same state. For VS Code add `--app-arg "--extensions-dir={profile}/extensions"`, because it otherwise uses the user's extensions.
2. **Rehearse as on the web.** Look, click, type, press. The workbench has accessible names, so numbers and plain words work; a code editor has none, so click it by `css=.monaco-editor .view-lines` and type with no target.
3. **Native menus:** `s.rightClick(target)` (`do right-click`) opens the app's context menu, and its reply lists the items, because the menu is never on screen. `s.menu("Command Palette...")` picks from it; with no menu open, `s.menu("Go > Go to File...")` picks from the app's menu bar. Use `s.menu` for the app's own commands rather than their shortcuts, because a shortcut bound to a native menu item never reaches the app over CDP.
4. **Export and record as usual.** The scenario carries `app` in its config and starts with no `goto`; export replays it on a fresh copy of the app.

- **The copy starts signed out.** For a signed-in take, sign in once in a profile folder of its own and give it as `app.profile` (screenplay-scenarios, "Electron apps").
- **A take fails when the app shows a window or takes focus**, with the app and its Electron version: tell the user, and don't retry it, because the same app does the same thing.
- **The video draws the native menus** screenplay recorded, and an app-menu pick as a label, "Go › Go to File...".

### Native desktop apps (background mode)

1. **Make sure the app is already open** (it can stay covered behind other windows, just not minimized) and check permissions with `npx screenplay doctor --app <name | bundleId | path>`. On macOS, Accessibility and Screen Recording must be enabled for the host app `doctor` names (`permissionHost`).
2. **Start the session:** `npx screenplay session start --app TextEdit` (or `--app com.apple.TextEdit`, `--app /System/Applications/Calculator.app`, or `screenplay_start { app: "TextEdit" }`).
3. **Rehearse with background-safe verbs:** `click`, `type`, `setValue` (`do set-value`), `selectAll` (`do select-all`), `setRange` (`do set-range`), `increment`, `decrement`, `scroll`, `menu(["File", "Save"])`, plus camera/overlay verbs (`zoom`, `spotlight`, `callout`, `caption`, `redact`). Prefer `{ id }` (AXIdentifier / AutomationId) or `{ role, name }` targets.
4. **Respect background limits:** hover, pointer drag, right-click context menus, and raw shortcuts fail cleanly with `no_safe_route` instead of interrupting the user. Don't move or resize the target window mid-take. Raw canvas controls may have no accessible targets. On macOS, `app.cua: true` (`--cua`) permits extra menu routes that can activate the app.
5. **Export, verify and record.** Native export skips replay. Restore the window's starting state before `npx screenplay dry-run demo.ts` and again before recording. Native takes default to `frame.window: "native"` (keeping the real title bar with rounded corners, shadow and background) and write `layout.jsonl` for render-time edits.

## Logged-in apps

Put the login in a scenario's `explore.setup`, read credentials from environment variables, and start the session with that file (`screenplay_start {scenario: "login.ts"}`, or `--scenario login.ts` on the first command). The session logs in once, and every scenario exported from it logs in the same way before it records. The file, SSO and saved logins are in screenplay-scenarios ("Logged-in apps"). Never write a credential into a file, because scenario files get committed.

If the screenplay-scenarios or screenplay-look skill isn't installed, `npx screenplay guide` prints the whole workflow on one screen.

## References

- `references/code-mode-api.md`: the `s`, `journal` and `state` interface a script runs against, and every MCP call with its CLI command.
- `references/troubleshooting.md`: every take warning and its fix, failed steps, interrupted takes, failed chapters, setup, sessions and MCP hosts.
