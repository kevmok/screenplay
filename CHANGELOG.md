# Changelog

## Unreleased

### Recording and rendering

- A take renders to a GIF: `screenplay render <take> -o demo.gif`, or `output.format: "gif"`. It is 960 px on its longer side at 20 fps by default, with one palette for the whole take, so a flat UI colour stays the same colour from frame to frame, and ordered dithering, so a still gradient doesn't crawl. `output.gif` sets its `size`, `fps` (at most 50), `colors` and `loop`. A GIF has no sound, so a music bed or sound cues are left out with a note. A GIF is held to 10 MB, GitHub's image limit, unless `output.maxBytes` says otherwise. Its frames are drawn at its own size and frame rate, in RGB, so its colours never go through video's 4:2:0 YUV, and the frame's padding, corners and shadow shrink with it.
- A `.mp4`, `.webm` or `.gif` output file picks the format. `-o demo.webm` used to write H.264 into a WebM file, which ffmpeg refused.
- One render writes several files: `-o` repeats, and each `--preset` adds a file shaped for where it goes. Files that draw the same frames, such as an MP4 and a WebM of one look, are drawn once and the frames handed to each encoder; a file of another size or frame rate is drawn on its own. `render` and `record` print an `outputs` list when there is more than one file, and each file of another look gets its own keyframe sheet.
- Presets: `readme` (a GIF under GitHub's 10 MB image limit), `github` (a 1920x1080, 30 fps MP4 under 10 MB), `landscape` (16:9), `vertical` (9:16), `square` (1:1) and `portrait` (4:5). The three crops follow the action and use a large cursor. A preset sets only what it names, on top of the render's settings, for its own file, and is never saved as the take's look, so a plain render after `--preset vertical` is still 16:9. `record --preset` and `screenplay_record {presets}` write the take's own video and then one file per preset. The SDK exports `presets`.
- A scenario's `outputs: [{ preset, file }]` lists the files every take and every plain render write.
- `output.maxBytes` (`"10MB"`, `"800KB"` or bytes) keeps a file under a size limit. A video's bitrate is capped, with room left for its sound and the encoder's buffer, so the quality is the CRF's wherever it fits. A GIF over its limit is made again from its scratch copy, at a lower frame rate and size, down to 320 px and 8.3 fps; one still over keeps the smallest and adds a warning. A lossless video with a size limit is refused. `maxBytes: false` lifts every limit, including a GIF's 10 MB.
- Camera edits fix a take's zooms at render time, with no new recording. A render lists the take's `zooms`, each numbered, timed in seconds into the video, and with the page box it shows. A look's `camera` list removes one (`{ zoom: 2, remove: true }`), frames another box (`box`), changes its `scale`, moves it (`at`, `until`), or adds a zoom where the take had none. An edited automatic zoom holds still on its box. An edit that can't be made fails before a frame is drawn, naming the edit. `screenplay frame <take> --at <seconds>` writes the page as captured at that moment, with a grid in CSS pixels, the camera's view and the cursor, to read a box from.
- A take writes `layout.jsonl`: the role, name and box of every named element on screen, read after each step and each wait, as the recording starts, and only when something changed. A read takes about 1 ms on the demo app and about 5 ms on a page with a 2,000-row table, and runs after the step without holding up the next one. A take's log is a few KB; one that scrolls a long table is about 70 KB.
- A camera edit can name an element instead of a box: `{ "zoom": { "role": "group", "name": "Live deployment" }, "step": 3, "hold": 2 }` adds a zoom onto it, and `{ "zoom": 2, "box": { "role": "dialog", "name": "Promote" } }` moves zoom 2 onto one. The element is found where the layout log had it at that moment and framed as `s.zoom()` frames it. A name the log doesn't have fails the render, listing the closest names on screen then and the moment it is on screen. A take recorded before the log existed takes boxes, and a named edit says so.
- Captions and spotlights are edited at render time in the same `camera` list: `{ "caption": 1, "text": "…" }` rewords one, `{ "caption": "…", "step": 2 }` adds one, `{ "spotlight": 2, "box": { "role": "region", "name": "Previews" } }` lights another element and follows it as it moves, and `remove`, `at`, `until` and `hold` take one out or retime it. The render lists `captions` and `spotlights`, numbered like `zooms`. An edit starts at a step of the timeline with `step` (its number, a mark's name or words of the step), lasts `hold` seconds, and takes times as `"4.2s"` as well as numbers.
- The render's `timeline` numbers its steps (`{ "step": 2, "at": 4.32, "name": "click …" }`) and leaves out caption and spotlight steps, which have lists of their own. `screenplay frame` also lists the named elements on screen at that moment, draws the spotlight, and lists captions and spotlights.
- A caption's reading time is documented as it is: 900 ms plus 320 ms a word, from 1.8 to 8 s. The docs said about 300 ms a word.
- `s.select(target, option)` picks an option: a value or a label, `{ label }`, `{ value }` or `{ index }`. A native `<select>` is set directly, with the cursor moving to it and a click shown, since its dropdown never shows in a headless capture. A listbox, a combobox, or a button with `aria-haspopup="listbox"` is opened with a click and the option clicked, so the viewer sees the list. An option the select lacks fails the step at once, listing the ones it has.
- `s.upload(target, files)` sets the files of a file input. The target can be the input, or what shows for it: its label, a dropzone with the input inside, a control whose `aria-controls` names it, or a button that opens a file chooser. The cursor moves to what shows, and a click is shown. A relative path is read from the scenario file's folder.
- `s.dblclick()` double-clicks. It used to press twice as two single clicks, so the page never got a `dblclick`.

- `s.zoom()` holds still on its target. It used to pan toward the cursor by default, which could push half of a dialog out of frame, so a zoom needed `{ follow: false }`. `{ follow: true }` still pans, but only as far as keeps the target in frame, and so does a zoom in a take recorded with 0.3.0 when it is rendered again. `zoom.followCursor` now applies to automatic zooms.
- With `frame.fit: "fill"`, the crop holds on a zoom's target while the zoom is on, centred when the target is wider than the crop. It used to follow the cursor through the zoom, so a vertical cut of a zoom onto a group could show only the group's right edge.
- A caption's `hold`, and its reading time, count time in the video. A caption with `{ hold: 4200 }` inside `s.lapse(8, …)` used to vanish partway through the time-lapse, because the hold counted recorded time, which the lapse plays 8x faster. One before an `s.trim()` ended at the cut.
- A spotlight or zoom on a group of cards takes in the cards edge to edge: a box inside the target with a background, a shadow or a border all the way round counts as drawn. It used to frame only the cards' text and controls, so their edges stayed dimmed or cut off. A paragraph in a wide column, or a row with a divider, still frames only its text.
- A take's loading warning leaves out a progress bar that has finished, and steps the viewer never sees, before `startRecording()` or while paused. It used to warn about a bar at 100%, and about the `goto` and `ready` before the recording. Failed requests and page errors off camera are no longer listed either, and `steps.jpg` shows only the steps on camera. An HTML `<progress>` partway through counts as loading, as a `role=progressbar` does.

### For agents

- A scenario `config` number that is `NaN` or `Infinity` is refused by name, as in `zoom.maxScale must be a finite number, not Infinity.` It used to get through, then break the take later, because the manifest wrote it as `null` and failed to read back.
- A session started with a scenario that has no `explore.setup`, such as one that only sets the viewport, takes that scenario's browser settings, and takes record in its tab. It used to report "Login setup failed", so `record` launched a fresh browser, and a `--url` (or `screenplay_start {url}`) was never opened. A login that throws now says `explore.setup in <file> threw: …`, and the session still opens the URL.
- Element names in the view leave out hidden text, as Playwright's `getByRole` does. A project card read `link "A docs acme/docs …"`, with the letter of an `aria-hidden` avatar, so the card picked with `s.find` was journaled as `{ text }` instead of by role and name. It now reads `link "docs acme/docs …"`, and is journaled by role and name.
- Roles in the view are the ones `getByRole` matches. A search field was listed as `textbox`, so `do type 2` on it was journaled as a CSS selector. A search field is now a `searchbox` and a number field a `spinbutton`, and both are journaled by role and name.
- A checkbox or radio styled through its label, with the input itself transparent or a pixel wide, used to be missing from the view. It is now listed, as `radio "Astro" [off]`, and a click on it lands on the label, where the viewer sees it.
- With a dialog open, the view said "Only what is inside it is listed" and then listed elements behind the dialog whose centre fell inside the dialog's box. It now lists what is in the dialog or on top of it, such as a listbox the dialog opened, and says "What is behind it is left out (23 elements)".
- A take of only `caption`, `spotlight`, `zoom` and `wait` steps after `mark start` exports, starting on the page they were drawn over. It used to say "Nothing to export: no recorded steps" although `screenplay journal` listed them as `record`.
- A rehearsal script takes a scenario's own targets: `s.zoom({ role: "group", name: "Live deployment" })`, `s.click({ text: "Deploy" })` and `s.waitFor({ text: "Deployed in" })` act on them and journal them as written, and `s.caption(null)` clears the caption. They used to fail with "target.number is missing" and "text must be string". A RegExp name is refused with the form to use, since it cannot reach the session.
- Plain words act only on an element whose name has every word of them, apart from "the" and a word for its role ("the create button"). Otherwise the step fails and lists the closest elements. `do click "new project"`, sent before a New project button existed, used to click the link "Projects".
- A role target with no name, such as `s.zoom({ role: "list" })`, fails the step with a message saying to add the name or use a CSS selector. It used to crash with `Cannot read properties of undefined (reading 'trim')`.
- The `screenplay_start` description no longer says `screenplay_do` starts a session, since code mode does not list `screenplay_do`.
- A rehearsal has `dblclick`, `drag`, `select`, `upload`, `lapse` and `trim`, in a script and as `screenplay do` verbs. A time-lapse used to have to be added to the exported scenario by hand.
- `await s.lapse(8, async () => { … })` and `s.trim(async () => { … })` journal their steps as a group, and the export writes the same wrapper around them. `journal.drop` of the group drops its steps; a drop of one step inside keeps the wrapper around the rest. `screenplay journal` lists a group's steps indented under it, and `JournalEntry` has the group's id. Over the CLI, `screenplay do lapse 8` (or `do trim`) opens a group, and every step joins it until `screenplay do end`. Groups do not nest, and `mark start` or `mark setup` inside one is refused. A script that stops inside a group, failed or out of time, closes it.
- An upload's paths are journaled as absolute paths, read from where `screenplay run`, `screenplay do` or the MCP server runs, and the export writes them relative to the scenario file.
- The view shows a native select's option count, as `combobox "Plan" [= "Free"] (3 options)`, and marks what takes a file, as `button "Upload logo" (file upload)`. A file input hidden behind the label that draws it is listed at the label, by the label's name; it used to be listed without a name, or left out. Elements from `s.look` and `s.find` have `options` and `upload`.
- The demo app's project settings menu opens a General settings dialog with a region list and a logo upload, and [`examples/settings.ts`](examples/settings.ts) records it.

### Under the hood

- Releases are published from GitHub Actions with npm's trusted publishing, so each version on npm from this one on carries a provenance statement naming the commit and the workflow that built it. `npm audit signatures` checks it.

## 0.3.0

Requires Node 22.19 or later (0.2.0 ran on Node 20).

### Recording and rendering

- Frames are drawn natively with Skia ([`@napi-rs/canvas`](https://github.com/Brooooooklyn/canvas)) in worker threads and streamed to one ffmpeg encoder. The Chromium renderer and `output.renderer` are gone. `screenplay doctor` reports whether the native canvas loads.
- Capture runs at the device scale: a 1920x1080 viewport at 2x records 3840x2160, so a zoom has real pixels to show.
- With a session running, `record` and `dry-run` use a tab of the session's browser, with the same login and no browser to start. `--no-session` launches a fresh one.
- New steps: `s.spotlight(target)` and `s.spotlightOff()`, `s.caption(text)` and `s.sound(file)`, and the same verbs for `screenplay do`.
- A zoom fits what is drawn on screen. Typing that lands in no text field stops a rehearsal, and a recording lists it as a warning.
- Every take reviews itself. `record` writes `steps.jpg` with one labelled frame per step, plus a keyframe sheet of the video, and lists warnings in plain text: a zoom that could not fit, a loading spinner or a failed request on camera, a long stretch where nothing moves.
- Captions and title cards use Inter, which ships with the package, so they look the same on every machine.
- `output.lossless` encodes without loss, as x264 at `-qp 0` or lossless VP9, for a master you hand to an editor.

### For agents

- `screenplay mcp` is code first. It lists five tools: `screenplay_run`, `screenplay_dry_run`, `screenplay_record`, `screenplay_start` and `screenplay_stop`. Looking, acting, marking, the journal and the export all happen in a `screenplay_run` script, and `screenplay_run` with no code shows the page. The five tools' descriptions are shorter than the ten were.
- **A host that calls `screenplay_do`, `screenplay_look`, `screenplay_mark`, `screenplay_journal` or `screenplay_export` by name needs `screenplay mcp --tools all`.** That lists those five as well, unchanged, for hosts that run code mode themselves.
- `screenplay run`, or the `screenplay_run` MCP tool, runs several steps as one script, so a single call replaces a model turn per step.
- A script has `journal` next to `s`: `entries()`, `drop(ids)`, `keep(ids)`, `setup(ids)`, `clear()` and `export(file, { name, verify, from, force })`, which sends what `screenplay journal` and `screenplay session export` send. These calls are not steps and are not journaled.
- A script has `state`, plain data kept for the next run until `screenplay_stop`. `screenplay run` starts each run with an empty one.
- What a script returns comes back as JSON. The `screenplay_run` reply also comes as fields (`structuredContent`, declared by an `outputSchema`): each step with its journal id, line and changes, what was printed, the return value, the error and its line, and the final page. A reply is cut at about 24,000 characters, with a line that says so.
- A script that names a method `s` or `journal` does not have, such as `s.clik`, runs nothing, and the reply names the method it likely meant.
- A script runs in a thread of its own, so its timeout or Ctrl-C stops it wherever it is, even in a loop, and the MCP server keeps answering meanwhile. A step the script does not await is waited for, and fails the run at its line if it fails.
- `s.look()`, `s.find()` and `s.findAll()` return the page's elements as data, so a script can pick its own targets, such as the row whose status is Failed. A found element is journaled by role and name, never by number.
- A `do` step that runs out of time stops in the page, so it can no longer overlap the next command.
- A flag that takes a number refuses a value that is not one, naming the flag and the value: `--timeout abc` used to run with the default timeout, and `--nth 0` with the first match.
- The MCP server keeps stdout for the protocol. A scenario's `console.log` used to break the client's reply; it now appears in the `screenplay_dry_run` or `screenplay_record` reply.
- The MCP server reloads a scenario's helper files after an edit, where it used to run the old copy. A CommonJS `.ts` scenario that imports a `.ts` helper loads, in the CLI too.
- MCP tools accept `"2"` where they take a number and `42` where they take text.
- The session says when its session cookies did not save or restore, which means a lost login.
- The CLI starts in about 60ms, down from about 190ms.

### Under the hood

- Most of screenplay now runs on [Effect](https://effect.website) 4. Errors are typed, and browsers, tabs, ffmpeg and workers are released on every path. Ctrl-C (exit 130) and SIGTERM (exit 143) keep the take and close the browser, within a few seconds even when the browser or the session has stopped answering: the take is then saved from the frames on disk, whose file names now carry their times. A second Ctrl-C exits at once. An interrupted dry run writes `steps.json` and the contact sheet for the steps that ran. The scenario API is still Promise-based.
- The session daemon speaks Effect RPC on a loopback port. A session started by 0.2.0 is reported as older: run `screenplay session stop`, then start a new one.
- A `.ts` scenario now loads in a project whose package.json has no `"type": "module"`.
- `commander` is no longer a dependency.
