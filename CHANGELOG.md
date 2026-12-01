# Changelog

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

- `screenplay run`, or the `screenplay_run` MCP tool, runs several steps as one script, so a single call replaces a model turn per step.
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
