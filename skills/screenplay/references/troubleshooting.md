# Troubleshooting screenplay

Read the section that matches what you see. Each fix says why, so you can apply it to a case this file doesn't list.

## Contents

- [Take warnings](#take-warnings)
- [A step failed](#a-step-failed)
- [Interrupted takes](#interrupted-takes)
- [A chapter failed](#a-chapter-failed)
- [Setup and doctor](#setup-and-doctor)
- [Rendering and preview](#rendering-and-preview)
- [Sessions](#sessions)
- [MCP hosts](#mcp-hosts)

## Take warnings

`record` lists these in `warnings` (and as `!` lines in its log). A take with warnings still renders. These are their texts; where 0.3.0 says something else, the row says so:

| Warning starts with                                                                                                  | What happened                                                                                                                                                                                                                                                                                    | Fix                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `… is not a text field: after clicking it, … has focus, so the typing goes nowhere`                                  | `type` aimed at something that isn't an input: a heading, a card, a label                                                                                                                                                                                                                        | Aim at the input itself. For an editor or terminal that reads keys directly, click it, then `type(null, text)`                                                                                                          |
| `… is WxHpx, too big to zoom onto whole; zoomed x1.6 on its centre`                                                  | The zoom target is about the size of the viewport, so fitting it would barely move the camera                                                                                                                                                                                                    | Zoom onto the smaller thing inside it the viewer should read (a status, a value), or pass `{ scale: 2 }` in the scenario                                                                                                |
| `zoom x1.0… barely moves the camera`                                                                                 | The same, with a scale you gave or a target that already fills the frame                                                                                                                                                                                                                         | As above                                                                                                                                                                                                                |
| `step N (…): a loading indicator (…) was on screen for N.Ns. The video plays it 4x faster`                           | A spinner, skeleton or unfinished progress bar was on camera after that step, for 1 s or more, so the render speeds it up                                                                                                                                                                        | Nothing, in most takes. When the loading is the point of the beat, wrap that wait in `s.keep(() => …)`, or render with `--config '{"loading":false}'`                                                                   |
| `step N (…): a loading indicator (…) was on screen. If the video should not show it, wait-for what appears after it` | A spinner, skeleton or unfinished progress bar was on camera after that step, and plays in real time: under 1 s, inside a wait the scenario edited, or with `loading: false`. 0.3.0 also says this about a progress bar at 100%, and about steps before `startRecording()`, which are off camera | Add `waitFor` for the text that appears after it, so the video moves on when the app does. Leave it if the loading is part of the story. Ignore the 0.3.0 ones about a finished bar or an off-camera step               |
| `M:SS HTTP 4xx/5xx GET /path`                                                                                        | A request failed while recording, at that time in the video                                                                                                                                                                                                                                      | Check the frame at that time on the keyframe sheet. Fix the app or the data when an error shows on screen. A background request the viewer never sees can stay                                                          |
| `M:SS page error: …`                                                                                                 | The page threw while recording                                                                                                                                                                                                                                                                   | The same: fix it if it shows on screen                                                                                                                                                                                  |
| `M:SS: N.Ns with nothing moving`                                                                                     | Four seconds or more of a frozen frame                                                                                                                                                                                                                                                           | Shorten the `wait`, wrap a slow wait in `s.trim(() => …)` or `s.lapse(8, () => …)`, or give the viewer something to read: a zoom, a caption                                                                             |
| `the spotlit element went away, so the spotlight ended with it`                                                      | The page removed the spotlit element                                                                                                                                                                                                                                                             | End the spotlight before the step that removes it, or spotlight its container                                                                                                                                           |
| `clean hid a … error overlay after …` (or `… issue badge`)                                                           | `clean` is on and the framework's dev server put up its error overlay, or counted an error on its badge. The overlay is hidden, but the page behind it is the half-rendered state the error left                                                                                                 | Never keep the take. Read the error in the dev server's terminal or the browser console, fix it in the app, then record again. Never turn `devTools` off to show the overlay instead: a video of an error is not a demo |
| `easing … is not linear, smooth, …; used smooth`                                                                     | A misspelt easing name                                                                                                                                                                                                                                                                           | Use `linear`, `smooth`, `snappy`, `spring`, `easeOut`, `easeIn`, or four bezier numbers                                                                                                                                 |

A record log line `Not using the session browser: <why>. Launching a fresh one.` is not a warning but explains a logged-out take: see [Sessions](#sessions).

## A step failed

The error shows the closest matches and what the page says: its headings, alerts and text. Read it before retrying: the same step sent again fails the same way.

```
Does the error say "This looks like a login page"?
├── Yes → the browser isn't authenticated. Start the session with a login scenario
│         (screenplay_start {scenario} or --scenario on the first command).
└── Does it say "This looks like an error page"?
    ├── Yes → the URL or an id in it is wrong, not the element's name.
    └── "Nothing on the page matches …"
        ├── A closest element is the one you meant → use its name or number. Every word
        │   of plain words has to be in the element's name, except "the" or "a" and a
        │   word for its role ("button"). 0.3.0 clicked the best partial match instead.
        ├── The element is off screen or on a long page → look --filter <text>
        │   (s.look({ filter })), then scrollTo it.
        ├── The page changed since the view you read → look again; numbers are stale.
        └── It has no accessible name → css=… or "x,y".
```

- **`… matched N elements`.** The error lists what sets each apart. Use the view number, `s.find(role, name, { within: row })`, or in a scenario `near: "<that text>"`, which keeps working when the order changes. `nth` is the last resort for the same reason.
- **`… is not a text field …` during a rehearsal** stops the step, so it never reaches the scenario. Aim at the input.
- **Code editors (Monaco) and terminals (xterm)** take input through a hidden text box the view doesn't list. Click the editor, then `s.type(null, "text")` to type into whatever has focus.
- **Key sequences** (`g` then `i`) can miss a shortcut's timing window in a rehearsal, because each step waits on a round trip. The exported scenario runs them back to back. Check with a dry run before you decide the app is broken.
- **`target must be string, number or object`** in a script: a step got `null`, usually from an `s.find` that matched nothing. Check the find's result before passing it on.
- **`s.page`, `s.ready` or `s.run` "which s does not have"**: those exist only in scenario files. A rehearsal script has the methods in `code-mode-api.md`.
- **A role target with no name** (`{ role: "list" }`) fails the step. 0.3.0 reports it as `Cannot read properties of undefined (reading 'trim')`; later versions say it "has no name". Add the name the view shows, or use `css=…` or a selector string for an element without one.
- **Nothing hangs.** Every command gives up with a non-zero exit and says why, so never wrap screenplay in a long shell timeout of your own. Named targets wait up to `browser.timeout` (15000 ms) to appear. `look`, `find` and `explore` give up after 60, 60 and 120 s on a page that never settles; `SCREENPLAY_BUDGET=<seconds>` raises that for a really slow app.
- **A flag given a non-number** (`--timeout abc`) is refused with the flag and the value. Pass digits.

## Interrupted takes

- **Ctrl-C** (exit 130) or SIGTERM (exit 143) during `record` keeps the take and closes the browser within a few seconds, even when the browser or session has stopped answering. The log says how many frames were kept and the `screenplay render <dir>` that renders them as a partial video.
- **A second Ctrl-C** exits at once. The take is then saved from the frames already on disk, and any still being written are left out.
- **An interrupted dry run** writes `steps.json` and the contact sheet for the steps that ran.
- **A step that fails mid-take** keeps the frames captured before it, and the error ends with the same `render` line.
- **Ctrl-C on a take that ran in a session tab** closes only that tab. The session keeps running.
- **A take recorded in chapters, stopped** keeps every chapter recorded to its end. The one it stopped in is listed as failed, and the log ends with the `record … --from N -o <take>` that records it and the rest.

## A chapter failed

The record keeps the chapters recorded and ends with the command that records the rest into the same take. What to do for the four common errors is the screenplay-scenarios skill's "When a chapter fails"; this table has every message.

| The error says                                                                                         | What happened                                                                   | Fix                                                                                                                          |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `Chapter N "…" failed: <step>`                                                                         | A step in the chapter's body failed, as a step in a single take does            | Fix the step (see "A step failed"), then run the printed `--chapter N` command                                               |
| `Chapter N "…" did not reach its start state: its setup failed`                                        | The chapter's `setup` threw: the app was not where the chapter starts           | Fix the setup. Leave the page first (`goto("about:blank")`), because a goto that changes only the hash keeps the app's state |
| `Chapter N "…" was not recorded: it has no setup, so it starts where chapter M "…" ends, which failed` | Chapter N continues from M, so it can't run until M does                        | Nothing in N to fix. The printed command records M and N together                                                            |
| `… which this run did not play. Record it with --chapter M too, or give it a setup`                    | `--chapter N` asked for a chapter that has no setup since the take was recorded | Add `--chapter M`, or give N a setup that reaches its start on its own                                                       |
| `--chapter "…": <take> has no such chapter`                                                            | The name or number is not in the take's `take.json`                             | Use a number or name from the list the error gives                                                                           |
| `<take> has no chapters recorded yet`                                                                  | `--chapter` or `--from` needs a take recorded in chapters                       | Record every chapter first, without `--chapter`                                                                              |
| `chapter N "…" is left out of the video` (a render warning)                                            | That chapter failed or was never recorded                                       | Run the command in the warning, then render                                                                                  |
| `No chapters.txt: …`                                                                                   | YouTube shows a chapter list only with 3 chapters or more, each 10 s or longer  | Merge a short chapter into its neighbour, or lengthen it. The video is fine either way                                       |

## Setup and doctor

`npx screenplay setup` prints one line per check. `npx screenplay doctor` returns JSON. For desktop apps, add `--app <app>` and check the native helper or Electron fuse and the host's permissions.

| Check                                | Fix                                                                                                                                                                                                                                                            |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| node                                 | Install Node 22.19 or later. 0.3.0 does not run on Node 20                                                                                                                                                                                                     |
| chromium                             | Run `npx screenplay setup` again (it downloads Chromium), or point `--chromium <path>` (or `SCREENPLAY_CHROMIUM_PATH`) at a Chrome you have                                                                                                                    |
| ffmpeg                               | ffmpeg ships with the package. If it is still missing, set `FFMPEG_PATH` to an ffmpeg binary                                                                                                                                                                   |
| native renderer                      | Reinstall screenplay with optional dependencies so `@napi-rs/canvas` can load its platform binary                                                                                                                                                              |
| `gpu` (doctor only)                  | Check `available`, `path`, `defaultRenderer` and `reason`. The optional `@screenplay-video/native-darwin-arm64` package supplies `screenplay-gpu` on Macs with Apple silicon                                                                                   |
| headless launch on Linux             | System libraries are missing: `npx screenplay setup --with-deps` (needs sudo). Without sudo, give the user that command                                                                                                                                        |
| `deterministicCapture` (doctor only) | Chromium's reason it can't draw frames on demand here. On macOS that is always so: record with the default screencast, or record the take on Linux. On Linux, unset `--chromium` and `SCREENPLAY_CHROMIUM_PATH`, since only Playwright's headless shell has it |

For frame drops in a software screencast, try `--dpr 1.5`. On Linux, `capture.mode: "deterministic"` keeps every frame at the cost of a longer recording.

## Rendering and preview

- **No zoom on a click.** `zoom.auto` defaults to `false`. Try `render <take> --draft --auto-zoom`. Manual zooms take precedence. For a custom `zoom.auto` object, omit the flag and check `onClicks` and `onTyping`. Unknown config keys are dropped.
- **Unexpected renderer.** Set `SCREENPLAY_RENDERER=blood` for the fallback reason or `blood-only` to require Metal. Lossless MP4 uses Skia. WebM, animated WebP, GIF with `loop: false` or custom `colors`, and CSS Color 4 can all use Metal. If `SCREENPLAY_GPU_BINARY` points to an old build, unset it.
- **VideoToolbox unavailable.** MP4 with `output.maxBytes` or `lossless` needs a software encoder. `--encoder x264` selects libx264 for H.264 or libx265 for `--codec hevc`. This setting is independent of the compositor.
- **Preview opens a demo.** Pass a single take folder containing `manifest.json`. On a machine without `screenplay-gpu`, use `npx screenplay render <take> --draft`. A preview trim affects playback and **Export MP4** only. If **Save Look** reports overlapping zooms, adjust their start or duration.
- **Missing or silent webcam.** Check `frame.pip.path` and `startAt`. The latter skips into the clip in seconds. The clip runs behind cards and disappears at its end. Use MP4 or WebM for sound and check `volume`. GIF and WebP also omit `audio.clicks` and `audio.keys`.
- **Logo covers PiP.** Both default to `"bottom-right"`. Set `frame.logo` to `{ path: "mark.png", position: "top-left" }`. Check the keyframe sheet for caption or progress bar overlap.

## Sessions

- **"This session was started by an older screenplay. Run `screenplay session stop` and start it again."** A session keeps the code it started with, so stop it after every update. A 0.2.0 session always needs this.
- **A take is logged out, or `record` says `Not using the session browser: <why>`.** Either the command ran on another port (set the same `SCREENPLAY_SESSION_PORT` on every command), or the scenario's browser settings differ from the session's: the reason names which (scale, locale, timezone, colour scheme, Chromium, args, its own profile or storage state). Make them match, or let the scenario log in itself through `explore.setup`, as exported scenarios do.
- **"the session's login failed (…)"** The login scenario's `explore.setup` threw; later versions say `explore.setup in <file> threw: …`. Fix it and start the session again with it. 0.3.0 also says this about a scenario with no `explore.setup` (`… has no explore.setup to run`), such as one that only sets the viewport, and leaves the session on `about:blank` even with `--url`. The take still records, in a fresh browser. Later versions start the session with that scenario's settings.
- **The session says its session cookies did not save or restore.** The next session will be logged out. Log in again through the login scenario, or save a state file with `npx screenplay login`.
- **`npx screenplay session status`** prints the port, profile, page and whether it is ready.

## MCP hosts

- **The tools don't appear** after `claude mcp add` or `codex mcp add`. MCP servers load when a session starts, so they appear in the next session. Use the CLI until then.
- **The host calls `screenplay_do`, `screenplay_look`, `screenplay_mark`, `screenplay_journal` or `screenplay_export` and gets "unknown tool".** Since 0.3.0 those are listed only with `screenplay mcp --tools all`. Register it with that flag.
- **A scenario's `console.log`** shows in the `screenplay_dry_run` and `screenplay_record` replies, not on the server's stdout, which carries the protocol.
- **An edited helper file** (the login a scenario imports) is reloaded on the next dry run or record. Restarting the server is not needed.
- **A tool given `"2"` where it takes a number**, or `42` where it takes text, accepts it.
