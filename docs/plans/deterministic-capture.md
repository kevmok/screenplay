# Deterministic capture

Status: researched and built on 2026-12-01. `capture.mode: "deterministic"` records on Linux. macOS refuses it, because Chromium does.

## Why

A take's frames come from the DevTools screencast. Chromium paints on its own clock, the screencast encodes what it painted, and the compositor rebuilds a constant frame rate from the timestamps. When the page paints faster than the screencast encodes, frames are lost. Measured on the heavy page below, at 1920x1080 and 2x (3840x2160 frames), 10 seconds each, median of three:

- On this Mac (M5 Pro, Metal), Chromium paints the heavy pages at 60 fps, but the screencast misses 25 to 31% of the page's frames (147 of 597 on the canvas page, 187 of 599 on the WebGL one) and sends some out of order.
- In a Linux container without a GPU, little is lost in capture (7 of 262 page frames on the canvas page, none on the WebGL one), but the page itself paints at 5.5 fps (WebGL) or 26 fps (canvas). The video shows that.

Deterministic capture has Chromium draw exactly one frame per output tick of page time, however long the frame takes to draw.

## What Chromium offers

`HeadlessExperimental.beginFrame` draws one frame of a tab and can return its screenshot. It works only on a tab created with begin-frame control: `Target.createTarget({ enableBeginFrameControl: true })`. Such a tab draws nothing on its own, and requestAnimationFrame runs only when a frame is begun.

### Which builds have it

Checked with the browsers Playwright installed here (`~/Library/Caches/ms-playwright`, revision 1255, Chromium 159.0.8154.6), and with the same revision in the `mcr.microsoft.com/playwright:v1.65.1-noble` image (Linux, arm64, no GPU):

| Build                                         | How Playwright launches it            | Begin-frame control                                                              |
| --------------------------------------------- | ------------------------------------- | -------------------------------------------------------------------------------- |
| Headless shell, Linux                         | `headless: true`                      | Works                                                                            |
| Headless shell, macOS                         | `headless: true`                      | `Target.createTarget` refuses: "BeginFrameControl is not supported on MacOS yet" |
| New headless (full Chromium), Linux and macOS | `headless: true, channel: "chromium"` | The tab is created, but `'HeadlessExperimental.beginFrame' wasn't found`         |
| Headed, Linux (under Xvfb)                    | `headless: false`                     | `'HeadlessExperimental.beginFrame' wasn't found`                                 |
| Windows                                       |                                       | Not tested. The protocol says "headless shell only, not supported on MacOS yet"  |

Playwright 1.65.2 (the lockfile's version of `^1.63.0`) launches the headless shell for `headless: true`: `getExecutableName` returns `"chromium-headless-shell"` unless a channel is given. `chromium.executablePath()` still names the full Chromium, which is what `setup` and `doctor` print. A `browser.executablePath` or `SCREENPLAY_CHROMIUM_PATH` pointing at Chrome or Chromium has no begin-frame control.

### Flags

- `Target.createTarget` with `enableBeginFrameControl` needs no flag.
- `HeadlessExperimental.beginFrame` needs `--run-all-compositor-stages-before-draw`. Without it: "Command is only supported with --run-all-compositor-stages-before-draw".
- `--deterministic-mode`, the headless shell's switch for deterministic rendering, turns that on with begin-frame control: with it alone, `beginFrame` works. Screenplay launches with it.
- The flags are browser-wide. They are given at launch, so a browser already running (the session daemon's) can't take them.

## Keeping Playwright in charge of the page

Playwright creates its own tabs, without begin-frame control. The tab is created over CDP instead, in Playwright's browser context: take the context's id from a page's `Target.getTargetInfo`, send `Target.createTarget({ url: "about:blank", browserContextId, enableBeginFrameControl: true })`, and Playwright adopts the new target as a page of the context (`context.waitForEvent("page")`). The context's viewport, device scale and init scripts apply to it as to any page. A persistent context works the same way, from its first page's CDP session, and Playwright 1.65 gives it a `Browser` too.

Spike (`scripts/capture-bench.mjs` holds the measuring part): on the adopted tab, with a loop beginning frames at 60 fps, `goto`, `click`, `keyboard.type`, `getByText().waitFor()`, `evaluate` and even `page.screenshot` all work. Two things follow from the tab drawing only when asked:

- Frames must keep coming for as long as Playwright drives the tab. Playwright's actionability checks wait for animation frames, which never come otherwise.
- Each `mouse.move` resolves on the next frame, because Chromium dispatches pointer moves with the frame: 20 moves took 329 ms at 60 fps. The take's cursor log then has one point a frame, 16.7 ms apart, which the compositor joins with straight lines as before.

Two begin frames can't be in flight at once: the second fails with "Another frame is pending".

## Getting the frames out

Per-frame cost of `beginFrame` at 3840x2160 in the Linux container, median of 30 frames, median of three runs (load average 6 to 17). The moving page is `heavy.html?mode=2d&n=1500`; the still page has only a small CSS spinner:

| Returned with the frame                | Moving canvas page | Still page     |
| -------------------------------------- | ------------------ | -------------- |
| Nothing                                | 7.2 ms             | 0.6 ms         |
| JPEG, quality 92 (screenplay's frames) | 46.2 ms, 554 KB    | 35.0 ms, 61 KB |
| JPEG 92, `optimizeForSpeed`            | 43.2 ms            | 32.0 ms        |
| JPEG, quality 80                       | 41.8 ms            | 31.2 ms        |
| PNG                                    | 112.6 ms           | 47.4 ms        |
| PNG, `optimizeForSpeed`                | 50.5 ms            | 30.5 ms        |
| WebP, quality 92                       | 260.6 ms           | 192.4 ms       |

So a begin frame with its screenshot holds at most 22 fps on a moving 4K page and 29 fps on a still one. The screenshot is the cost: Chromium reads back and encodes it on the call's path, one frame at a time. The screencast encodes on other threads. A begin frame without a screenshot, with the screencast on, comes back as one screencast frame for each frame that changed (120 of 120 in each run). With at most two frames waiting, the next frame is drawn while the last is encoded: 25 ms a frame (40 fps) on the moving page, median of three, against 46 ms with screenshots. With one frame at a time it was 43.6 ms a frame, and 185 ms in an earlier run under more load: an image comes back sooner when the next frame is drawn.

The screencast skips a frame when more than two of its frames are unanswered, so a capture through it draws the next frame only once all but the last have come back and been answered.

**The capture uses the screenshot in the begin frame's reply anyway, because the screencast can't say which frame an image belongs to.** Its `metadata.timestamp` is usually the begin frame's time: on the heavy canvas page, frames took 26 to 31 ms each on the wall clock and their timestamps were 16.7 ms apart, and it sends no image before the first begin frame. The first build placed each image by that timestamp. It is not always so. In a take of the WebGL page at 30 frames a second of page time, an image came back for every frame, in order (image k showed page frame k, for all 178), but the first 118 were stamped about 133 ms apart, the wall-clock time each frame took, and the rest 33.3 ms apart, in page time. Placed by timestamp, 118 frames landed at the wrong moments and most fell outside the recording. The one 60 fps take in nine that looked like Chromium skipping the page's frames was the same: the frames it kept were consecutive page frames, 133 ms apart. Taking each image as the oldest frame still without one would have placed these right, but one extra or missing image would misplace every frame after it, silently, and one test run did get an image for a frame Chromium said had not changed. A screenshot in the reply can't be misplaced. It costs 1.8 times the recording time of the screencast on the moving canvas page (14.0 s against 7.8 s for 5 s of page time, at load average 6).

## The clock

With begin frames the page draws only when asked. Two ways to drive it:

1. **Real-time begin frames.** Begin a frame on a wall-clock timer at the output rate. The take's clock stays the wall clock. A frame that takes longer than its tick pushes the next one to the next tick.
2. **Virtual time.** `Emulation.setVirtualTimePolicy` pauses the page's clock. For each frame, grant 1/60 s of it (`policy: "advance", budget: 16.67`), wait for `Emulation.virtualTimeBudgetExpired`, then begin the frame at that time (`frameTimeTicks = virtualTimeTicksBase + page time`). Timers, `Date.now()`, `performance.now()`, CSS animations and video advance only between frames.

Measured (table below): real-time begin frames drew 4.6 fps on the WebGL page and 12.7 fps on the canvas page, fewer than the screencast's 5.5 and 26. With `--run-all-compositor-stages-before-draw`, Chromium runs the main thread, raster and draw one after another for each frame, where it otherwise overlaps them. Real-time begin frames lose nothing in capture, but the page draws fewer frames. So real-time begin frames fail the goal on exactly the machines it is for, and virtual time is the one that meets it: 600 frames for 10 s of page time on both pages, every one of them.

**Decision: virtual time, with `policy: "advance"`, never faster than the wall clock.** A frame is drawn no sooner than its time on the wall clock, so a light page records in real time. While frames take longer, page time falls behind and stays behind: it never hurries to catch up, because a page clock that runs faster than the wall clock makes requests look slow to the page, and an app's own request timeouts would fire early.

### How the take's events line up

The take's clock is page time. `now()` reads it, and the Session's runtime gets an Effect `Clock` whose `sleep` waits for the frames to reach its end.

| What                                                                                        | On page time?                                                                               |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Cursor travel, click holds, typing cadence, `wait`, the pause in a scroll                   | Yes: they are `Effect.sleep`s, and the Session already runs them on the Clock               |
| `waitFor` a role or text target, `ready()`, the retries that resolve a target               | Yes: their deadlines read `Clock.currentTimeMillis`, so a 60 s timeout is 60 s of page time |
| Event timestamps, idle trims, `lapse`, `trim`, `caption`, `sound`, recording start and stop | Yes: they are stamped with `now()`                                                          |
| `waitFor` a CSS selector, `waitForURL`, `goto`, Playwright's own action timeouts            | No: Playwright times these on the wall clock. On a slow page they end sooner in page time   |
| Network requests                                                                            | Take their wall-clock time, which is less page time while frames are slow                   |
| The step sheet, page problems, the loading check                                            | Stamped with `now()`, so they line up with the frames                                       |

### What breaks, and what doesn't

Measured in the spike (`advance` policy, light page, so page time kept up with the wall clock):

- **requestAnimationFrame pages** work best: every callback gets a timestamp exactly 16.7 ms after the last.
- **Timers**: a 500 ms `setTimeout` measured 500 ms of page time, before and after a cross-site navigation (a new renderer process). Virtual time survives the navigation.
- **Video**: a muted `<video>` advanced 2.0 s over 2,000 ms of page time while only 1,029 ms passed on the wall clock (in the `pauseIfNetworkFetchesPending` run, where page time was catching up after a request). Media follows page time.
- **Network**: a request the server answered after 1,000 ms took 1,100 ms of page time under `advance`, and 10 ms under `pauseIfNetworkFetchesPending`. On a slow page, requests take less page time than they took, by the slowdown. A 20 s deploy on a real server shows as 10 s in a take that ran at half speed. The demo app's build is client-side timers, so it takes its 20 s of page time.
- **Long waits on the network** that a scenario bounds with a CSS-selector `waitFor` keep a wall-clock timeout. Role and text targets, which exported scenarios use, wait in page time.
- **WebSockets and server-sent events** arrive on the wall clock, like requests.
- **Web workers** were not tested. Virtual time belongs to the page's main-thread scheduler, so a worker's own timers likely keep the wall clock.
- **The session daemon's tab** can't switch to begin-frame control: the flag is given when the tab is created, and `--deterministic-mode` when the browser starts. A deterministic take launches its own browser and says so, like a 3x take in a 2x session. It logs in only if the scenario does, as exported scenarios do.
- **Playwright's `page.clock`**, which `clean` installs to start the page's clock at a fixed moment, fakes `Date`, the timers and requestAnimationFrame in the page's JavaScript, the same things virtual time fakes inside Blink. The two must not both run. A deterministic take applies `clean` without its clock and starts virtual time at `clean`'s moment instead (`initialVirtualTime`).
- **Page clocks read by Node.** The loading watcher and the redaction tracker convert the page's `Date.now()` stamps to the take's clock by measuring the page's clock against this process's. In a deterministic take both measure against the take's Clock, which is page time, so a page whose clock runs at page speed, or starts at `clean`'s moment, lines up.

## Measurements

The spike harness (`scripts/capture-bench.mjs`) captures `test/fixtures/heavy.html` for 10 s at 1920x1080 and 2x, and reads the page frame number from 16 black or white squares each frame draws. Linux is the `mcr.microsoft.com/playwright:v1.65.1-noble` container (18 cores, no GPU) on this Mac; macOS is the M5 Pro with Metal. The machine was shared with up to seven other workers: load averages 9 to 29. Median of three runs.

WebGL page (a fragment shader at 24 iterations a pixel, every frame):

| Where | Capture                                                          | Page frames drawn | Frames kept | Page frames missed | Out of order | Frame gap p50 / p95 / max | Wall time for 10 s                |
| ----- | ---------------------------------------------------------------- | ----------------- | ----------- | ------------------ | ------------ | ------------------------- | --------------------------------- |
| Linux | screencast                                                       | 55 (5.5 fps)      | 55          | 0                  | 1, 0, 0      | 33 / 117 / 350 ms         | 10 s                              |
| Linux | real-time begin frames, screenshots                              | 46 (4.6 fps)      | 46          | 0                  | 0            | 217 / 250 / 467 ms        | 10 s                              |
| Linux | virtual time, images through the screencast (dropped: see above) | 600 (60 fps)      | 600         | 0                  | 0            | 16.7 / 16.7 / 16.7 ms     | 127 s                             |
| Linux | **deterministic**: virtual time, each frame's own screenshot     | 600 (60 fps)      | 600         | 0                  | 0            | 16.7 / 16.7 / 16.7 ms     | 111 s (5.4 fps on the wall clock) |
| macOS | screencast                                                       | 599 (60 fps)      | 402         | 187                | 1, 2, 1      | 16.7 / 50 / 100 ms        | 10 s                              |

2D canvas page (6,000 particles, every frame):

| Where | Capture                                                          | Page frames drawn | Frames kept | Page frames missed | Out of order | Frame gap p50 / p95 / max | Wall time for 10 s              |
| ----- | ---------------------------------------------------------------- | ----------------- | ----------- | ------------------ | ------------ | ------------------------- | ------------------------------- |
| Linux | screencast                                                       | 262 (26 fps)      | 254         | 7                  | 0, 0, 4      | 33 / 83 / 233 ms          | 10 s                            |
| Linux | real-time begin frames, screenshots                              | 127 (12.7 fps)    | 127         | 0                  | 0            | 83 / 100 / 150 ms         | 10 s                            |
| Linux | virtual time, images through the screencast (dropped: see above) | 600 (60 fps)      | 600         | 0                  | 0            | 16.7 / 16.7 / 16.7 ms     | 22 s                            |
| Linux | **deterministic**: virtual time, each frame's own screenshot     | 600 (60 fps)      | 600         | 0                  | 0            | 16.7 / 16.7 / 16.7 ms     | 43 s (14 fps on the wall clock) |
| macOS | screencast                                                       | 597 (60 fps)      | 445         | 147                | 21, 6, 0     | 16.7 / 67 / 167 ms        | 10 s                            |

The deterministic rows were measured again, three runs each at load average 4 to 13, once frames came from the begin frame's reply. "Frames kept" counts distinct page frames; the screencast also sends frames where only the CSS animation moved. "Out of order" is a frame whose page number is lower than the one before it, by timestamp: the screencast's timestamps don't always follow what it painted.

Real takes through `screenplay record`, median of three (load average 10 to 28 for the screencast takes, 4 to 14 for the deterministic ones, which were recorded again once frames came from the begin frame's reply). The hero take is `examples/hero.ts` (1280x720 at 2x, 2560x1440 frames, about 27 s recorded, with the 20 s build as a time-lapse); the heavy take is `test/fixtures/heavy-take.ts` (the WebGL page at 1920x1080 and 2x, about 5.4 s recorded). "Gaps" counts consecutive frames more than one frame (17 ms) apart while the take ran: the page stood still for none of them on the hero take, whose build animates throughout.

| Take  | Where | Capture                                        | Frames recorded               | Gaps over one frame | Longest gap | Page frames missed           | Wall time                               |
| ----- | ----- | ---------------------------------------------- | ----------------------------- | ------------------- | ----------- | ---------------------------- | --------------------------------------- |
| hero  | Linux | screencast                                     | 1,516                         | 91                  | 133 ms      | (no counter)                 | real time                               |
| hero  | Linux | **deterministic**                              | 1,636                         | 0                   | 17 ms       | (no counter)                 | 40.8 s for 28.4 s of page time (42 fps) |
| hero  | macOS | screencast                                     | 1,614                         | 5                   | 350 ms      | (no counter)                 | real time                               |
| heavy | Linux | screencast                                     | 134 (42 distinct page frames) | 128                 | 100 ms      | 0 of 42: the page drew 6 fps | real time                               |
| heavy | Linux | **deterministic**                              | 328                           | 0                   | 17 ms       | 0 of 328                     | 65.4 s for 5.9 s of page time (5 fps)   |
| heavy | Linux | **deterministic**, `capture.fps: 30` (one run) | 164                           | 0 (33 ms apart)     | 34 ms       | 0 of 164                     | 49.6 s for 5.9 s of page time (4 fps)   |
| heavy | macOS | screencast                                     | 279                           | 47                  | 83 ms       | 50 of 329                    | real time                               |

Before the switch to screenshots, one of nine deterministic takes of the heavy page, and the one take at 30 fps, misplaced most of their frames by the screencast's timestamps, as "Getting the frames out" says. None of the takes since has: every frame of every deterministic take above sits one frame from the next, and the heavy takes show every page frame in order.

### Frames without an image

Chromium says a begin frame's screenshot "can fail, for example, during renderer initialization". The capture counts frames that changed and brought back no image; the frame before stays on screen in their place. More than 1 in 100 of a take's frames (and at least three) adds a warning to the take, which tells the agent to record again and, if it repeats, to use the screencast. One or two held for a frame don't show.

## Design

- `capture.mode`: `"screencast"` (default) or `"deterministic"`. `capture.fps`: frames a second of page time, default 60. Both are capture settings, so they are saved in the manifest's config like the rest, and a take recorded before them reads as a screencast take.
- A deterministic take launches its own headless shell with `--deterministic-mode`, creates its tab over CDP (`beginFrameTab`) and closes the others. It never uses the session browser. On macOS, or with `browser.headless: false`, it fails before launching anything and says why. A Chromium without begin-frame control fails at the first frame with Chromium's own reason.
- `deterministic()` in `src/runner/capture.ts` is a `TakeCapture` like the screencast, so the manifest, the frames and the compositor stay as they are. It shares the screencast's frame writer. A pump fiber, scoped to the take, runs the page's clock for a frame, begins the frame with its screenshot in the reply, and waits for the wall clock to catch up when it is ahead. Frame files are named on the frame grid, floored to the millisecond, so the compositor shows each frame at its own tick.
- It also gives the take a `Clock`. The record path passes it to the `Session`, whose runtime provides it, so the steps' sleeps and deadlines run on page time. The loading watcher and the Session's redaction tracking read the page's clock against it too. When the frames stop, the clock runs on at the wall clock's pace, so a scenario still running after Ctrl-C ends as it does today.
- An interrupted take saves its frames the way a screencast take does: the take's finalizer stops the capture, which stops the pump and drains the writer.
- The record log says what the capture held: "Deterministic capture: 354 frames for 5.9s of page time, drawn in 65.3s (5 fps on the wall clock)." Frames that brought back no image are counted on that line, and past 1 in 100 they become a take warning.
- `screenplay doctor` reports `deterministicCapture`: `"works"`, or Chromium's reason. It asks Chromium by drawing a frame, rather than deciding from the platform.

## Rejected

- **Real-time begin frames.** Measured above: fewer page frames than the screencast on a machine without a GPU, which is the machine the mode is for.
- **The screencast for the images.** Twice as fast at 4K (25 against 46 ms a frame on the moving page), because it encodes while the next frame is drawn. Its timestamps sometimes follow the wall clock, and matching images to frames by order breaks for good on one extra or missing image (see above). Speed is the wrong thing to trade for a mode whose point is that no frame is misplaced.
- **`pauseIfNetworkFetchesPending`.** Fully deterministic, but a request takes no page time at all: a spinner shown while a request runs never appears in the video.
- **A JavaScript clock shim** (overriding `Date`, timers and requestAnimationFrame in the page, as timesnap does, or Playwright's `page.clock`). It can't reach CSS animations on the compositor, video, or what Chromium paints on its own schedule, and the clean-page work owns `page.clock`.
- **The session daemon creating begin-frame tabs.** Its browser would need `--deterministic-mode` from the start, which changes how every rehearsal tab draws: frames only when asked, and the daemon would have to drive them. Not worth it for a mode that launches in about a second.
- **Falling back to the screencast on macOS.** A take asked to be deterministic that silently isn't would mislead. It fails with the reason, and `doctor` says the same.

## Left open

- macOS. Virtual time without begin frames, advancing one frame and waiting for the screencast to deliver it, might work there and on headed browsers. Not tried.
- Windows is untested.
- Getting the screencast's speed back: a way to tell which begin frame a screencast image belongs to, other than its timestamp.
- Recording time on a heavy page: 13x the take's length for the WebGL page at 4K. `capture.fps: 30` halves it when the video is 30 fps.
- Page-time timeouts for Playwright's own waits (`waitForURL`, CSS-selector `waitFor`, `goto`).
