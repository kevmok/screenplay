# Record

Record each take in the shot plan with screenplay, the scripted recorder. Its own skills, installed beside this one, hold its commands and API: [screenplay](../../screenplay/SKILL.md) to rehearse, record, and review a take, [screenplay-scenarios](../../screenplay-scenarios/SKILL.md) to edit a scenario file, and [screenplay-look](../../screenplay-look/SKILL.md) to render a take again. Read the one the task needs. This file holds the conventions for demo videos, and it wins where the two differ.

## Setup

- screenplay is installed once, in the videos workspace, by [setup.md](setup.md). Run screenplay commands from the video's `record/` folder, so takes land in `record/recordings/`. The CLI covers every step. Never register screenplay's MCP server: it changes the user's agent config, so that is theirs to do.
- Write one scenario per take, named `NN-<take>.ts`, modeled on [the example scenario](../examples/record/01-readme.ts), one take of a public page. Import `config`, `secrets`, and the default export from `../../../_shared/base.js`. `config` sets the capture size, the house look from `_shared/look.json`, and the saved sign-in, when there is one.

## Write the scenario

- **Rehearse only short, predictable parts.** Start a live session, headless: `npx screenplay session start --scenario ../../../_shared/base.ts --profile .screenplay/profile`. Its setup loads the saved sign-in, and [Session files](#session-files) explains `--profile`. Add `--headed` for a visible browser only when the user asks to watch and is at the screen, never in an autonomous run. Rehearse, then export. Write long AI waits by hand instead: `waitFor` the text or button that marks the end state, with a timeout of many minutes. Text targets match substrings, so use `exact: true` or an anchored regular expression for status text that similar text could match early. Rehearsing a 20-minute build live makes screenplay's CLI time out.
- **Prepare the screen before `startRecording()`.** Collapse sidebars, close popups, wait for a settled page with `s.ready()`, and park the cursor away from controls with `s.move`, so no tooltip shows. `page.mouse.move` leaves screenplay's drawn cursor where it was.
- **Speed up long waits with `s.lapse(n, …)`.** Pick `n` so the wait lasts 3 to 5 seconds on screen, longer than the screenplay skill's 2 to 3, because the edit marks it with a "Sped up" badge and the narration may speak over it. To change `n` later, edit that idle event's `edit` value in the take's `manifest.json` and re-render. There's no need to record again.
- **Check answers that vary.** When the product's answer changes from run to run, read it inside the scenario. When it doesn't give the script what it needs, throw an error whose message starts with `BAD_ANSWER`, so the take stops before it renders a long failure. Record it in a loop, each run in a fresh chat: `for i in 1 2 3; do npx screenplay record NN-take.ts && break; done`.
- **Redact private data you already know will show,** such as a column of customer names, in the scenario by CSS selector, by screenplay-scenarios' [Private data](../../screenplay-scenarios/SKILL.md#private-data). A redaction is drawn in every frame under the camera, so a zoom never uncovers it, where an edit's blur box must follow each camera position. Review's privacy pass still checks every take.
- **Enter secrets off camera.** Open the form, call `pauseRecording()`, fill the fields from `secrets("<name>")`, then call `resumeRecording()`.
- **Handle known glitches in the scenario,** such as retrying a save that can fail, and note them for the edit to cut.
- **Zoom for reading, and hold the zoom through the click.** Zoom when the viewer needs to read something, and zoom out after the click it leads to. Two to four zooms a minute is plenty.

## Session files

A live session keeps its files in three places. By default, on port 9222:

| What                                        | Where                                                                                                  | On another port                  |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------- |
| Session file and journal                    | `.screenplay/session.json` in the folder screenplay runs in, which the workspace's `.gitignore` covers | `.screenplay/session-<port>/`    |
| Browser profile, with the session's cookies | `/tmp/screenplay-session`, outside the workspace, shared by every session on the port                  | `/tmp/screenplay-session-<port>` |
| View screenshots                            | `screenplay-view-9222/` in the OS temp folder                                                          | `screenplay-view-<port>/`        |

`--profile .screenplay/profile` on `session start` keeps the profile inside the video's `record/.screenplay/`, out of Git, and apart from other videos' sessions. `session stop` keeps its cookies, so a later session on that profile starts signed in; delete the folder to start fresh.

The view screenshots follow `TMPDIR`, which the session reads once, at `session start`; screenplay has no option of its own for them. To keep them in the workspace, such as for an agent that can read only the workspace, start the session with `TMPDIR` inside `.screenplay/`, which Git ignores:

```sh
mkdir -p .screenplay/tmp
TMPDIR="$PWD/.screenplay/tmp" npx screenplay session start --scenario ../../../_shared/base.ts --profile .screenplay/profile
```

The views then land in `.screenplay/tmp/screenplay-view-<port>/`, and `session stop` deletes them.

## Two sessions at once

Parallel `record` runs need nothing extra, because each one launches its own browser. Each live session running at once, such as each subagent's, needs its own port: prefix every screenplay command for it with `SCREENPLAY_SESSION_PORT=<port>`, such as 9322. That session gets its own session file, journal, default profile, and view folder. Two sessions in the same `record/` folder also need their own `--profile`, such as `.screenplay/profile-9322`, since a browser profile takes one session at a time.

## Record

1. Record with `npx screenplay record NN-take.ts` (screenplay defaults to `capture.pacing: "fast"`, and independent sections in one scenario can run concurrently with `s.chapters([...])`), and review it by the screenplay skill's [Record and review the take](../../screenplay/SKILL.md#record-and-review-the-take): its warnings, its keyframe sheet (or `npx screenplay preview-sheet <take>` for ~60ms visual QA), and `steps.jpg`. Dry-run first only where screenplay-scenarios' [Check the edit](../../screenplay-scenarios/SKILL.md#check-the-edit) says to, because a take reviews itself and a dry run paces the page as long as a take does.
2. Show the user the take as soon as it renders, with its path. Keep recording the other takes while they watch.
3. Log it in `record/takes.md`: scenario, inputs, surface, result, what differs from the script, and each output file.
4. When prep's side-effects answer says to protect what a take creates, protect what the usable take created, by the app note, so no later cleanup deletes what the video shows.

Done when every take the shot plan needs is logged as usable, what it created is protected where prep said so, and the user has seen it.

## Re-render with the house look

A re-render changes the look, zooms, overlays, or timing (`cut`, `freeze`, `speed`) without recording again. Check look and edit changes in ~60ms first with `npx screenplay preview-sheet recordings/<take> -c "$(cat ../../../_shared/look.json)"`, then render with the house look. screenplay saves it in the take's `manifest.json`, so later re-renders keep it:

```bash
npx screenplay render recordings/<take> -o recordings/<take>/output-v2.mp4 -c "$(cat ../../../_shared/look.json)"
```

The house look turns off screenplay's speed-up of loading spinners (`"loading": false`), because the edit speeds up each wait itself and badges it "Sped up", and a spinner sped up in the take would carry no badge. Fix a zoom, caption, spotlight, callout, or pacing segment (`cut`, `freeze`, `speed`) in the wrong place with an edit in the look's `edits`, by screenplay-look's [Fix a zoom, caption, spotlight or callout](../../screenplay-look/SKILL.md#fix-a-zoom-caption-spotlight-or-callout), and pass every edit the take keeps in each render, because `edits` replaces the saved list.

Before hand-editing `manifest.json`, copy it to `manifest.vN.json`. Log each new output and what changed in `takes.md`.

## When a take fails

- **Product failure,** such as an error or a bad answer: retry up to three times, each in a new session or chat. Then stop and show the user what you saw, with screenshots. The user decides whether anything in the product changes.
- **Sign-in failure,** a sign-in page instead of the app: run `npm run signin -- --only "<site name>"` for the take's site, and try again. In an autonomous run, it's a stop; see [autonomous-run.md](autonomous-run.md#4-stop-rules).
- **Scenario failure,** such as a missing target or a timeout: read the error and the last screenshot, and the fix for it in the screenplay skill's [troubleshooting reference](../../screenplay/references/troubleshooting.md). Fix the scenario and record again; `npx screenplay dry-run --fast NN-take.ts` first checks that changed targets resolve.

## Update screenplay

The workspace installs screenplay from npm, as the package `screenplay-video`. Its command is `screenplay`.

- Update it with `npm i -D screenplay-video@latest` in the workspace.
- After an update, run `npx screenplay session stop`, so a running session picks up the new version.
