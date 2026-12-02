---
name: screenplay
description: Operate screenplay (the screenplay-video npm package) to record a web app as a polished screen recording. Covers install and setup, the MCP server or CLI, rehearsing the path in a live browser with code-mode scripts, exporting the rehearsal as a scenario, and recording and reviewing the take, including its warnings and failed steps. Use whenever a website or web app needs a demo video, GIF, walkthrough, feature clip or screen recording made, including a GIF for a README or pull request and cuts for social feeds, even if screenplay isn't named, and whenever a project has screenplay scenarios, a .screenplay folder or recordings/ takes. Hand-editing a scenario is the screenplay-scenarios skill. Restyling a finished take is the screenplay-look skill. Planning, scripting, voiceover and editing a video are outside both.
---

# screenplay

screenplay records web apps headlessly. You rehearse in a live browser, the rehearsal becomes a scenario file, and the scenario replays on its own clock while it records. Only the replay is filmed, never the rehearsal, so your thinking time never ends up on camera. Never record a live browser session with another tool for the same reason. The cursor, zoom, frame and overlays are drawn afterwards, so a take can be restyled without recording it again.

The loop, in this order:

1. **Plan** three to six beats.
2. **Rehearse** them in the live session, one script per look at the page.
3. **Mark** where the video starts.
4. **Export.** screenplay replays the kept steps in a fresh tab to prove them, then writes the scenario.
5. **Record and review** the take: its warnings, its keyframe sheet, its step sheet.
6. **Fix** by re-rehearsing, editing the scenario, or re-rendering. See "After the review".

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
4. Run `npx screenplay setup`. It downloads Chromium once per machine (about 650 MB), checks ffmpeg and the Skia renderer, and starts a headless browser. It ends with `Ready.` or with `✗` lines. On Linux, missing system libraries are the usual `✗`: run `npx screenplay setup --with-deps`, which needs sudo. If you can't use sudo, give the user that command. `npx screenplay doctor` reports the same checks without installing anything.
5. Register the MCP server if the agent you run in supports MCP:
   ```bash
   claude mcp add screenplay -- npx -y screenplay-video mcp     # Claude Code
   codex mcp add screenplay -- npx -y screenplay-video mcp      # Codex
   ```
   Other clients take `{"command": "npx", "args": ["-y", "screenplay-video", "mcp"]}`. MCP servers load when a session starts, so the tools appear in the next session. Don't wait for them: use the CLI for the rest of this one, and tell the user that a restart gives them the MCP tools.

To update: `npm i -D screenplay-video@latest`, then stop the session (below).

## MCP or CLI

```
Is screenplay_run in your tool list?
├── Yes → rehearse with screenplay_run. Its replies carry the screenshot inline,
│         and `state` lasts between scripts.
│   └── Does your host write code that calls MCP tools itself?
│       └── Yes → register `screenplay mcp --tools all` instead. It adds the
│                 one-call-per-step tools (screenplay_do, screenplay_look,
│                 screenplay_mark, screenplay_journal, screenplay_export), so
│                 the host doesn't wrap one code mode in another.
└── No → the CLI. `npx screenplay run` takes the same scripts. It prints the
          screenshot's path instead of the image, and each run starts with an
          empty `state`.
```

| Step | MCP | CLI |
|---|---|---|
| Show the page | `screenplay_run {}` (no code) | `npx screenplay look` (`--filter <text>`, `--all`) |
| Act, one step or many | `screenplay_run {code}` | `npx screenplay run script.ts`, or `run -` with the script on stdin |
| One step | in a script | `npx screenplay do <verb> <target> [text]` |
| Mark | `await s.mark("start")` in a script | `npx screenplay mark start` |
| Journal | `journal.entries()`, `drop`, `keep`, `setup`, `clear` in a script | `npx screenplay journal [drop\|keep\|setup\|clear] 3-5` |
| Export | `return journal.export("demo.ts")` in a script | `npx screenplay session export demo.ts` |
| Record | `screenplay_record {file}` | `npx screenplay record demo.ts` |
| Dry run | `screenplay_dry_run {file, fast, scale}` | `npx screenplay dry-run demo.ts` |
| Log in first | `screenplay_start {scenario}` | `--scenario login.ts` on the first command |
| Stop | `screenplay_stop` | `npx screenplay session stop` |

CLI scripts have `journal` too, so either path can tidy and export from a script.

## The session

The first step starts one headless Chrome that every later step, the MCP server and the CLI all share. It runs until you stop it.

- **Stop it when you finish, and after every update** (`screenplay_stop` or `npx screenplay session stop`). A session keeps running the code it started with. A session started by 0.2.0 is reported as "started by an older screenplay" and has to be stopped and started again.
- **One port, one session.** The default port is 9222. A second agent on the same machine sets `SCREENPLAY_SESSION_PORT=9322` (any free port) and gets its own browser, profile and journal. Set it on every command, `record` and `dry-run` included, and in the MCP server's environment: a command without it looks on 9222, doesn't find your session, and records in a fresh browser that isn't logged in.
- **Takes run in a tab of the session**, with its login and data. If the record log says `Not using the session browser: <why>`, the scenario's browser settings differ from the session's (scale, locale, timezone, colour scheme, Chromium args, its own profile or storage state). That take runs in a fresh browser, logged out unless the scenario logs in itself. Exported scenarios do log in themselves. `--no-session` always uses a fresh browser.
- Stopping keeps the profile's cookies, session cookies included, so the next session on that port is still logged in.

## Plan before the first goto

Write the beats down: three to six, each something the viewer sees change ("open Builds, retry the failed build, show it passing, zoom on the status"). Rehearse only those. The plan tells you which steps belong in the video and which are looking around.

- Ask where the video goes before you plan its length, because that decides how long it can be:
  ```
  Where will it be watched?
  ├── Inline in a README, issue or pull request → a GIF of 5 to 15 s, one or two beats.
  │   A GIF costs about 0.5 MB a second, and GitHub refuses images over 10 MB.
  ├── A phone feed (Shorts, Reels, TikTok) and the app has a mobile layout → plan a
  │   separate portrait take (screenplay-look, "Which vertical?"): it needs its own viewport.
  ├── A training video or walkthrough that must be longer than 60 s → chapters of 10
  │   to 60 s (screenplay-scenarios, "Chapters"). A failure then records one chapter
  │   again, not the whole video, and the render writes a YouTube chapter list.
  └── Anywhere else → 20 to 60 s. Make two videos rather than one longer one:
      each is easier to get right and to watch.
  ```
  Several places → one take, and one file per place from the same render (screenplay-look, "Which file").
- Start on a settled page. Navigation and loading go before `mark start`, so the first frame isn't a spinner.
- Create data the video needs before rehearsing, in setup steps or through the app's API. Create it on camera only when creating it is the point.
- Rehearsals change real data. Use names that can't collide with an earlier take ("acme-prod-2"), or reset the app between takes. A second run otherwise fails on "name already taken".
- Type what the viewer should read: realistic names and values, never "test123". They end up on screen.

## A clean page

Decide on `clean` before the first goto, because the session has to start with it: a rehearsal without it lists a cookie banner's buttons in the view, and waits for times the take won't show.

```
Does the page show any of: a framework dev badge (a dev server: next dev, vite, astro dev,
nuxt dev), a cookie banner, a text field focused on camera, a relative date ("3 minutes ago")
or a clock?
├── No → leave clean off. It changes nothing on such a page.
└── Yes → clean: true in the scenario's config, then pick the clock:
    Does the take create a record whose time the server stamps, and show that time?
    ├── Yes → clean: { clock: false }. A pinned clock is months from the server's, so the
    │   new record reads "in 6 months".
    └── No → Do the dates on screen come from seed data with fixed timestamps?
        ├── Yes → clean: { clock: "<the newest seed time plus 10 minutes>" }, written as
        │   "2026-03-14T09:30:00" on the page's clock. The newest record then reads
        │   "10 minutes ago" instead of however long ago the seed was made.
        └── No → clean: true. The clock starts at 2026-06-09 09:30 in every take.
```

- **Start the session with the scenario file** (`screenplay_start {scenario: "demo.ts"}`, or `--scenario demo.ts`), so the rehearsal gets the same `clean` as the take. A session started without it shows the banner and today's time, and a `wait-for "Updated 3 minutes ago"` that passed in it fails in the take.
- The clock starts at the pinned moment and runs on, so timers, animations and spinners work. Every `goto` in the session starts it again at that moment, as a take does.
- `clean` hides elements with `display: none`: the page's layout stays as it was, and the view never lists them.

## Reading the page

A step that reaches a new page or opens a dialog replies with the **view**: every element on screen, numbered, grouped by region, with what its markup says it does.

```
nav
  1 link "Builds" [current] → /builds.html#builds
main
  5 button "More" [collapsed] (opens menu)
  6 checkbox "Show passed" [on]
  9 row "Build 102 Failed Retry"
  10 button "Retry"
  16 button "Retry" (disabled)
off screen: 22 more elements. Headings: 30 "Members", 41 "Billing"
```

Other steps reply with what changed: `+` new elements with their numbers, `-` removed ones, `~` state changes, and alerts, dialogs and page errors (`!`). That report is enough to choose the next step, so never look again after every step. Open the screenshot only when the text can't answer: icons, layout, a chart, how a state looks on camera. screenplay never clicks anything to learn what it does, because a Delete button clicked to find out would really delete.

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

Numbers refer to the latest view only. The export never writes them: each becomes a role and name, or text, address.

## Selects and file uploads

```
What does the view say about the control?
├── combobox "Plan" [= "Free"] (3 options): a native <select>
│   → s.select(n, "Pro"). It is set directly, with the cursor moving there and a click
│     shown, because a native dropdown never shows in a headless capture.
├── (opens listbox), or a combobox with no option count: a list the app draws
│   → s.select(n, "Singapore"). It opens with a click and the option is clicked, so the
│     viewer sees the list.
└── (file upload), or a button that says Upload or Attach
    → s.upload(n, "fixtures/logo.png"), or a list of paths for several files.
```

- **Never click a list open and then click its option as two steps.** `s.select` is one step, and one line in the scenario, that fails at once with the options the list has. Two clicks are two lines, and a missing option fails the second with only the elements near its name. The option is a value or a label, or `{ label }`, `{ value }`, `{ index }` (from 0).
- **Keep upload files in a folder next to the scenario, such as `fixtures/`.** A relative path in a script is read from where `screenplay run` or the MCP server runs; the export writes it relative to the scenario file, and the take reads it from the scenario's folder. A file outside that folder breaks the take on another machine.
- **Upload a file whose name looks real** (`acme-logo.png`, never `test.png`), because most apps show the file name on screen.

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
  const build = row.name.split(" ").slice(0, 2).join(" ");      // "Build 102"
  await s.click(await s.find("button", "Retry", { within: row }));
  await s.waitFor(`${build} passed on retry`, { timeout: 60000 });
}
return (await s.findAll("row")).map((r) => r.name);
```

- **Return only what you will read, under 2,000 characters.** Map elements to names or ids. The reply is cut at about 24,000 characters, every character costs context, and the view comes back after every script anyway. Over MCP, pass `screenshot: false` to a script that only reads data.
- **Wait for the app with `s.waitFor("<text that appears>", { timeout })`, never with `s.wait(ms)` or `sleep`.** A guessed wait is too short on a slow day and dead air on a fast one. `waitFor` ends when the text shows, and the recording replays it the same way. The default timeout is 30000 ms; give a deploy or provisioning step what it really needs. `s.wait` exists only to give the viewer a beat.
- **Handle an element that may not be there with `s.find` and `if`:** `const b = await s.find("button", "Dismiss"); if (b) await s.click(b);`. `find` reads the page once and returns `null` when nothing matches. A plain-words `s.click("Dismiss")` fails at once when nothing on the page has every word of it, and a step given `null` fails with "target must be string, number or object".
- **Use `try`/`catch` only around a step that may fail and that you will handle**, such as a `waitFor` that may time out. An uncaught failure stops the script there.
- **After a failure, send only the rest.** The reply names the failed line, and the steps before it stay in the journal, so re-sending the whole script would repeat them.
- **Keep cross-run data on `state`:** ids you created, names you found. Element numbers change from view to view, and `state` does not. Over MCP it lasts until `screenplay_stop`. `npx screenplay run` starts each run with `{}`.
- A run gives up after 120000 ms (raise it with `timeout`, or `--timeout` on the CLI). It stops wherever the script is, even in a loop, and the steps before it stay journaled. A misspelt method such as `s.clik` runs nothing, and the reply names the method you meant.

This `s` is not a scenario file's `s`. It has no `s.page`, `s.ready` or `s.run`, and no step options such as `wpm` or `scale`, so a script that uses one runs nothing. Those belong in the exported file.

## Wrap slow steps while you rehearse

A wait plays in real time in the video unless it is wrapped. Wrap it in the rehearsal, so the export writes the wrapper and the scenario needs no edit afterwards.

```
How long did the waitFor take? Its reply says "met after N s".
├── Under 4 s → no wrapper. A take warns at 4 s of nothing moving; below that it is pacing.
│   A spinner in it of 1 s or more plays 4x faster in the video on its own.
└── 4 s or more
    ├── The viewer watches it happen: a build log, a progress bar, stages ticking off
    │   → s.lapse(factor, async () => { … }), factor = seconds ÷ 2.5, at least 2:
    │     a 20 s build is 8, a 60 s one 24. That leaves 2 to 3 s on screen, enough to
    │     see the progress and too short to read as frozen.
    └── Only the end matters: a spinner, a blank page loading
        → s.trim(async () => { … }). It is cut to 600 ms (idleTrim.keep), because a
          spinner shows nothing worth watching.
```

```ts
await s.lapse(8, async () => {
  await s.click("redeploy");
  await s.waitFor("Deployed in", { timeout: 60000 });
});
```

- **Put the step that starts the wait and its `waitFor` in one wrapper.** Dropping the wrapper drops both, so the journal never keeps a click whose wait is gone. Only the waits play faster; the click plays at normal speed either way.
- **Over the CLI, `npx screenplay do lapse 8` (or `do trim`), the steps, then `npx screenplay do end`.** Every step until `end` joins the group, so always send `end` before the next beat.
- **Never nest a wrapper, and never `mark` start or setup inside one.** Both are refused: a scenario applies only the outer one, and a mark inside would split the time-lapse between setup and the recording.
- **`journal.drop(id)` of the wrapper drops it and every step inside; a drop of one step inside keeps the wrapper around the rest.** A wrapper with no kept step is left out of the export. A script that stops inside one, by a failure or its timeout, closes it, so the next script's steps are outside it.

## Mark, tidy, export

0. **Redact any real customer data in the first script that shows it**: `await s.redact("css=.customer-name")`, or `"text=Acme Corp"`. Always, because a video gets copied where no one can take it back. A selector hides every match, rows that load later included, in the views from then on and in the take; a redaction sent before `mark("start")` runs in the setup, so the take still hides the data. Rules for what to redact are in the screenplay-scenarios skill.
1. **`s.mark("start")` where the video begins.** Everything before it is looking around and stays out. Put `s.mark("setup")` before it for preparation the export should replay unfilmed, such as opening a project or clearing a form.
2. **Leave detours alone.** Steps that bring the page back to an earlier state, like opening a menu and closing it, are dropped automatically.
3. **Check the journal, then export, from one script:**
   ```ts
   const off = (await journal.entries()).filter((e) => e.code.includes("Settings"));
   await journal.drop(off.map((e) => e.id));
   return journal.export("demo.ts");   // { file, setup, steps, verified, notes }; a failed replay throws
   ```
   `journal.keep(ids)` rescues a step wrongly taken for a detour, and `journal.setup(ids)` moves steps to the unrecorded setup.

What the export writes:

- a beat between steps (`s.wait(800)`, 600 after typing) and a pause before the end, so don't add waits in the rehearsal only for pacing.
- in an existing file, only the block between `// screenplay:steps-begin` and `// screenplay:steps-end`, so your config and helpers are kept. If that block was edited by hand since the last export, the export refuses: export to a new file, or pass `force: true` (`--force`), which overwrites the whole file.

## Record and review the take

`screenplay_record {file}` or `npx screenplay record demo.ts` writes `recordings/<name>-<time>/` with `output.mp4`, `steps.jpg` and `output-keyframes.jpg`, and returns JSON with `warnings` when there are any. Rendering takes seconds, so a take is the cheapest full check. When the plan named a place, add its preset: `--preset readme` (CLI) or `screenplay_record {file, presets: ["readme"]}` also writes `readme.gif` and its own keyframe sheet, which the JSON lists under `outputs`.

Review every take in this order:

1. **`warnings`.** Each one names what happened and what to change. Fix them unless the video meant it (a loading bar that is the point of the beat). `references/troubleshooting.md` gives the fix for each.
2. **`output-keyframes.jpg`**, about one frame a second of the finished video, and the sheet of every other file in `outputs`. It is the only sheet that shows zooms, spotlights, callouts, captions and the cursor. Check that every planned beat is on it and that nothing the viewer must read is cut off, on each sheet, because a vertical cut can crop away what the 16:9 sheet shows.
3. **`steps.jpg`**, the page after each step, with redactions drawn. Check that each step landed, that nothing on the page is loading or broken, and that no customer name or figure shows.

Fix everything the three show in one pass, then record again, because each take costs a full run. A take is done when its warnings are gone or intended, every beat shows on the keyframe sheet, and nothing is cut off.

**A take recorded in chapters** (the scenario calls `s.chapter()`) reviews each chapter as a take: its warnings start with the chapter, and its `steps.jpg` is in `<take>/chapters/<nn>-<name>/`, tiles numbered chapter.step. The JSON's `chapters` lists each chapter's start in the video. Fix a chapter by recording only it: `--chapter N` (`screenplay_record {file, chapter: [N]}`) records it into the newest take and keeps the others, so never record every chapter again to fix one.

**When a chapter fails,** the record keeps every chapter recorded and ends with the command that records the rest. Fix what the error names, then run that command. "did not reach its start state" means the chapter's setup failed, not a step on camera. The screenplay-scenarios skill ("When a chapter fails") and `references/troubleshooting.md` cover each message.

## After the review

```
What needs to change?
├── The path: a different click order, a missing or wrong step
│   → rehearse that part again and export (to a new file if you edited the steps block)
├── Timing, typing speed, a sound, a pause
│   → edit the scenario (the screenplay-scenarios skill), then record again
└── The look, the file, or a zoom, caption or spotlight: background, window, cursor,
    title cards, music, a voiceover, size, aspect ratio, a GIF, a file-size limit; a zoom, caption or
    spotlight in the wrong place, at the wrong moment, with the wrong words, one too many
    or one missing
    → `npx screenplay render <take>` (the screenplay-look skill). For a zoom, caption or
      spotlight: `npx screenplay frame <take> --at <s>` to look, an edit in `camera`
      naming the element as `frame` lists it, then render again.
      Never record again for these: the take keeps its raw frames and where each named
      element was, and a render takes seconds.
      Try each change as a `--draft` first, then render the chosen look in full
      (screenplay-look, "Draft, then render").
```

## Logged-in apps

Put the login in a scenario's `explore.setup`, read credentials from environment variables, and start the session with that file: `screenplay_start {scenario: "login.ts"}`, or `--scenario login.ts` on the first CLI command. The session logs in once, and every scenario exported from it imports the file and logs in the same way before it records.

```ts
import { defineScenario, withExplore } from "screenplay-video";

export default withExplore(defineScenario({ name: "login" }, async () => {}), {
  pages: [],
  setup: async (page) => {          // a Playwright Page
    await page.goto("http://localhost:3000/login");
    await page.fill('input[name="email"]', process.env.DEMO_EMAIL!);
    await page.fill('input[name="password"]', process.env.DEMO_PASSWORD!);
    await page.click('button[type="submit"]');
    await page.waitForURL(/dashboard/);
  },
});
```

Never write credentials into the file. A login saved with `npx screenplay login` (a state file), and app state such as a theme the app stores itself, are covered in the screenplay-scenarios skill.

If the screenplay-scenarios or screenplay-look skill isn't installed, `npx screenplay guide` prints the whole workflow on one screen.

## References

- `references/code-mode-api.md`: the full `s`, `journal` and `state` interface a script runs against.
- `references/troubleshooting.md`: every take warning and its fix, failed steps, interrupted takes, setup and MCP host problems.
