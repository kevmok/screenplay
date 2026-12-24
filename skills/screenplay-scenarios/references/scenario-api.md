# screenplay scenario API

Every method, target form and config key a scenario file can use, checked against `src/runner/session.ts`, `src/resolver.ts` and `src/config.ts`. A rehearsal script's `s` is a smaller interface; this file is about scenario files.

## Contents

- [Scenario file](#scenario-file)
- [Targets](#targets)
- [Session methods](#session-methods)
- [How waits appear in the video](#how-waits-appear-in-the-video)
- [Config](#config)
- [record and dry-run flags](#record-and-dry-run-flags)
- [Recording from code](#recording-from-code)

## Scenario file

```ts
import { defineScenario } from "screenplay-video";

export default defineScenario(
  {
    name: "create-project", // the recordings/<name>-<time> folder
    viewport: { width: 1920, height: 1080, deviceScaleFactor: 2 },
    output: { width: 1920, height: 1080, fps: 60 },
  },
  async (s) => {
    await s.goto("http://localhost:3000/projects"); // before startRecording(): not in the video
    await s.ready();

    await s.startRecording();
    await s.wait(800);
    await s.type({ role: "textbox", name: "Project name" }, "acme-prod");
    await s.click({ role: "button", name: "Create project" });
    await s.waitFor({ role: "status", name: /ready/i }, { timeout: 120000 });
    await s.zoom({ role: "status", name: /ready/i });
    await s.wait(1500);
    await s.zoomOut();
    await s.stopRecording();
  },
);
```

`defineScenario(run)` without a config uses every default. A login lives in `withExplore(scenario, { pages: [], setup: async (page) => { … } })`, where `setup` gets a Playwright `Page`. `explore.baseUrl` and the `pages` list serve the older `screenplay explore` command and can stay empty.

## Targets

| Form        | Example                                                          | Use for                                                              |
| ----------- | ---------------------------------------------------------------- | -------------------------------------------------------------------- |
| native ID   | `{ id: "apply" }`                                                | AXIdentifier on macOS or AutomationId on Windows                     |
| role + name | `{ role: "button", name: "New project" }`                        | Almost everything. Survives markup changes. `name` is required       |
| RegExp name | `{ role: "link", name: /^Issues(?![\w.])/ }`                     | Names with live counts or badges, or a whole group                   |
| `near`      | `{ role: "button", name: "Delete", near: "walter@example.com" }` | One of several identical controls, by the text next to it            |
| `nth`       | `{ role: "button", name: "Delete", nth: 2 }`                     | One of several, by position (1-based). Breaks when the order changes |
| `within`    | `{ role: "button", name: "Save", within: "#settings" }`          | Scoping the search to a container (a selector or a Locator)          |
| `exact`     | `{ role: "tab", name: "All", exact: true }`                      | A string name matched whole and case-sensitive                       |
| text        | `{ text: "Deployed" }`, `{ text: /saved/i }`                     | Status and alert text. Takes `nth`, `exact`, `within`, `near`        |
| selector    | `".monaco-editor"`, `'[data-testid="row"] >> nth=0'`             | Elements with no accessible name                                     |
| Locator     | `s.page.getByTestId("chart")`                                    | Anything Playwright can find                                         |
| point       | `{ x: "50%", y: 200 }`                                           | Canvas and video                                                     |
| rect        | `{ x, y, width, height }`                                        | Zooming, spotlighting or redacting an area                           |

A named target waits up to `browser.timeout` for the element to appear. If a name matches several elements, the error lists what sets each apart and suggests `near`. A string text target prefers an element with exactly that text, and otherwise matches any element containing it, ignoring case: `{ text: "Deployed" }` also matches "Not deployed yet". For exact status text, add `exact: true` or use an anchored RegExp such as `/^Deployed$/`.

## Session methods

Await actions and waits. `s.autoZoom(on)` is synchronous. Web and Electron sessions expose a Playwright page. Native sessions operate on accessible controls in an open window.

| Method                                                                            | Options and notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `goto(url, { waitUntil, edit })`                                                  | `waitUntil`: `load` (default), `domcontentloaded`, `networkidle`, `commit`. Follow it with `ready()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `ready({ timeout, settle, edit })`                                                | Waits for the network to go quiet and the count of interactive elements to settle. `readyForInteraction` is the same                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `wait(ms)`                                                                        | A pause that stays in the video. Skipped by `dry-run --fast`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `waitFor(target, { state, timeout, edit })`                                       | `state`: `visible` (default), `attached`, `hidden`, `detached`. Use `hidden` to wait for something to go. `timeout` defaults to `browser.timeout` (15000 ms), not the rehearsal's 30000                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `waitForURL(urlOrRegExp, { timeout, edit })`                                      |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `waitForNetworkIdle({ timeout, edit })`                                           |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `click(target, { button, hold, clickCount, offset, settle, duration, easing })`   | Scrolls the target into view first when needed. `settle` (150) is the pause after. `offset` is px, or a fraction -0.5..0.5 of the element's size                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `menu(labels, { duration, easing })`                                              | Desktop only. In native background mode, pass a full path such as `["File", "Save"]`. In Electron, use `"File > Save"` for a menu bar item or a label in the context menu opened by `click(target, { button: "right" })`. The video draws native Electron context menus and shows menu bar picks as labels. Electron ignores case, `&` and a trailing `…`. A missing or disabled item fails the step                                                                                                                                                                                                                |
| `dblclick(target, opts)`                                                          | As `click`. The second press is a double-click to the page                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `move(target, { duration, easing, offset })`, `hover(…)`                          | Eased cursor travel on a slight curve. Hover states show                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `drag(from, to, opts)`                                                            | Presses on `from`, moves to `to` and releases there. `opts` as `move`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `select(target, option, opts)`                                                    | `option`: a value or a label, `{ label }`, `{ value }` or `{ index }` (from 0). A native `<select>` is set directly, with the cursor moving to it and a click shown, because its dropdown never shows in a headless capture. A listbox, a combobox, or a button with `aria-haspopup="listbox"` is opened with a click and the option clicked. An option it lacks fails at once, listing the ones it has                                                                                                                                                                                                             |
| `upload(target, files, opts)`                                                     | `files`: a path or a list. `target`: the file input, or what shows for it: its label, a dropzone with the input inside, a control whose `aria-controls` names it, or a button that opens a file chooser. The cursor moves to what shows and a click is shown. A relative path is read from the scenario file's folder                                                                                                                                                                                                                                                                                               |
| `type(target, text, { wpm, jitter, mistakes, instant, click, settle, showKeys })` | `target: null` types into whatever has focus (editors, terminals). `click` (true with a target) clicks first. `mistakes: 0.03` adds corrected typos. `settle` (200) is the pause after                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `setValue(target, value, opts)`                                                   | Replace a value directly. Takes a string, number or boolean                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `selectAll(target, { settle, showKeys })`                                         | Select the field's text                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `setRange(target, value, opts)`                                                   | Set a slider to a numeric value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `increment(target, opts)`, `decrement(target, opts)`                              | Change a slider or stepper by one step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `press(key, { settle, showKeys })`                                                | `"Enter"`, `"Control+K"`, `"Meta+Shift+P"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `scroll({ dy, dx, duration, easing, within })`                                    | Scrolls the page, or the container given by `within`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `scrollTo(target, { block, margin, duration, easing })`                           | `block`: `start`, `center` (default), `end`. `margin` (40) px from that edge                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `zoom(target, { scale, duration, easing, margin, follow, wait })`                 | Without `scale`, fits what the target draws. The camera holds still on the target; `follow: true` pans after the cursor, as far as keeps the target in frame. `wait` (true) waits for the move to finish. Camera only                                                                                                                                                                                                                                                                                                                                                                                               |
| `zoomOut({ duration, easing, wait })`                                             |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `autoZoom(on)`                                                                    | Enable or disable automatic zooms from this point, even when the initial `zoom.auto` is false. Call without `await`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `spotlight(target, { wait })`                                                     | Dims everything but the target until `spotlightOff()`, and follows it when the page moves. `wait` (300) ms after. A second `spotlight()` glides to the new target                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `spotlightOff()`                                                                  |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `callout(target, text, { style, side, wait })`                                    | A label pointing at the target until `calloutOff()`, following it as the page moves. `style`: `arrow` (the look's default) or `box`. `side`: `top`, `bottom`, `left` or `right`, kept when it fits; without one, the render puts the label where it covers the least of the page (the named elements in the take's layout log, and how busy the frame is under it), keeps it there while it fits, and keeps it off other labels, the caption and the key pill. `wait` (300) ms after. Several can be on at once. A look's `edits` change or add callouts after the take, and `callouts: false` renders without them |
| `calloutOff(target?)`                                                             | Ends the callout on `target`, or every callout                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `redact(target, { style, amount })`                                               | Hides the target in every video, GIF and sheet from now on, following it frame by frame. A selector or `{ text }` covers every match, including ones that appear later; a `{ role, name }` every element with that role and name. A selector is CSS, with or without `css=`, or `text=…`; `xpath=`, `role=` or a `>>` chain fails the step. A rect hides that box of the viewport. `style` and `amount` override the look's `redact`                                                                                                                                                                                |
| `unredact(target?)`                                                               | Shows `target` again from now on, or everything `redact()` hid. The config's `redact` targets stay hidden                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `caption(text, { hold })`                                                         | Text over the video until the next caption, `hold` ms, or its reading time: 900 ms plus 320 ms a word, from 1800 to 8000 ms. Both count time in the video, so a lapse or trim under the caption doesn't cut it short. `caption(null)` clears it. Does not wait                                                                                                                                                                                                                                                                                                                                                      |
| `say(text)`                                                                       | A line the look's `voiceover` speaks from this moment, with no caption on screen. Silent with the voiceover off. Does not wait; at render time the video holds still if the line needs longer than the steps after it leave                                                                                                                                                                                                                                                                                                                                                                                         |
| `sound(file, { volume })`                                                         | Plays an audio file from this moment. A relative path is read from the folder screenplay runs in                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `keep(fn)`, `lapse(n, fn)`, `trim(fn)`, `hold(edit, fn)`                          | How the waits inside `fn` play in the video. `hold` takes `"keep"`, `"trim"` or a speed-up number                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `startRecording()`, `stopRecording()`, `pauseRecording()`, `resumeRecording()`    | The video's boundaries. Without `startRecording()`, the whole run is recorded. In a scenario with chapters, `startRecording()` does nothing inside a chapter and fails outside one                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `chapter(name, { setup }, body)`, `chapter(name, body)`                           | A part recorded as a take of its own, into `<take>/chapters/<nn>-<name>/`. `body` is on camera from its first line. `setup` runs off camera before it, every time it is recorded; without one, the chapter starts where the one before it ended. Names are unique. A failure in the setup or the body fails the chapter, and the run goes on with the next chapter that has a setup. Chapters don't nest. A dry run plays each in line and puts a `chapter` tile on its sheet                                                                                                                                       |
| `chapters([{ name, setup?, body }, …])`                                           | Records a batch of independent chapters concurrently in parallel tabs (each with its own screencast and clock), saving them in order into the same chaptered take (`take.json`). Use for chapters that don't depend on one another's state                                                                                                                                                                                                                                                                                                                                                                          |
| `mark(name)`                                                                      | A labelled beat in the dry-run sheet and `manifest.json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `run(page => …, label)`                                                           | Raw Playwright. Its time counts as idle setup time                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `find(roleTarget)`, `findAll(role, name, { within })`                             | Every match, as `{ nth, role, name, x, y, width, height }`, for surveying a group                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `inventory()`                                                                     | A fresh element inventory of the current page                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `page`                                                                            | The Playwright `Page`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `viewport`, `cursorPosition`, `isRecording`                                       | Read-only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

Easings: `linear`, `smooth`, `snappy`, `spring`, `easeOut`, `easeIn`, or a cubic bezier `[x1, y1, x2, y2]`.

## How waits appear in the video

By default a wait plays in full, in real time, because a slow step such as a deploy is part of the story.

```ts
await s.waitFor({ text: "Deployed" }, { timeout: 300000 }); // shown in full
await s.lapse(8, () => s.waitFor({ text: "Deployed" })); // 8x time-lapse
await s.trim(() => s.waitFor({ text: "Deployed" })); // cut down to idleTrim.keep (600 ms)
await s.waitFor({ text: "Deployed" }, { edit: "trim" }); // the same, as an option
```

A loading indicator on screen for 1 s or more plays 4x faster, easing in and out, inside a plain wait or between steps; the config's `loading` key sets how (below). A wait given an edit of its own (`lapse`, `trim`, `keep`, `hold`, `edit:`) keeps it where it overlaps one, so `s.keep(() => s.waitFor(…))` shows a spinner in real time.

A wait that times out or throws is edited the same way as one that passes. When `fn` contains no wait of its own, such as `s.wait(ms)` or a loop that polls `s.page`, all of `fn` counts as the wait. A cut never lands inside a zoom: the wait plays through the camera move, and only the dead time around it is dropped. A time-lapse also slows to normal speed for a zoom.

## Config

Set config in the scenario's first argument, with `--config '{…}'` or with CLI flags. Every key is optional. Nested objects merge. You can also set the [look keys](../../screenplay-look/references/look-config.md) when rendering an existing take.

```ts
{
  app:      { driver: "auto" /* or "electron", "native" */, bundleId, name, exe, pid, cua: false,
              path /* .app bundle or .exe, or { mac, windows } */, args /* {profile}: the take's profile */,
              env, profile /* a starting profile folder, copied per launch */,
              window /* part of the title or URL */, timeout: 30000 },  // desktop only, see below
  viewport: { width: 1920, height: 1080, deviceScaleFactor: 2,          // capture: 2x records 3840x2160 frames
              isMobile: false, hasTouch: false },                       // viewports.phone, viewports.tablet: see Mobile takes
  output:   { width: 1920, height: 1080, fps: 60, format: "mp4" /* or "webm", "gif", "webp" */, crf: 18,
              codec: "h264" /* or "hevc" */, encoder: "auto" /* or "videotoolbox", "x264" */,
              lossless: false, gif: { size: 960, fps: 20, colors: 256, loop: true, encoder: "ffmpeg" /* or "gifski" */ },
              webp: { size: 960, fps: 20, quality: 85, lossless: false, loop: true },
              subtitles /* "vtt", "srt" or both */,
              maxBytes /* "10MB", "800KB", bytes, or false; GIF and WebP default to "10MB" */,
              workers: /* CPU count - 2, at most 6 */ undefined,
              motionBlur: { enabled: true, samples: 16, shutter: 0.35 } },
  frame:    { padding: 96, background: "linear-gradient(135deg, #1e1b4b 0%, #4c1d95 50%, #be185d 100%)",
              borderRadius: 16, shadow: { blur: 60, offsetY: 24, color: "rgba(0,0,0,0.45)" } /* or false */,
              tilt: false /* true or { maxDeg, perspective } */,
              logo /* path or { path, position, height, opacity, margin } */,
              pip /* path or { path, position, size, shape, margin, border, borderColor, shadow, startAt, volume } */,
              window: false /* "native" on native takes | "macos" | "minimal" | { style, dark, url } */, fit: "contain" /* or "fill" */,
              device: false /* "phone" | "tablet" | { kind, color, statusBar, time, camera, homeIndicator } */ },
  cursor:   { enabled: true, size: "default" /* small 24 | default 36 | large 48 | xl 64, or px */,
              style: "auto" /* touch on a hasTouch take, else arrow; or "arrow" | "dot" | "touch" */, clickRipple: true, clickScale: true, color: "#ffffff" },
  zoom:     { auto: false, autoScale: 1.55, autoHold: 1400, autoLead: 600, duration: 700, easing: "smooth",
              maxScale: 3, margin: 0.12, followCursor: true },
  motion:   { cursorSpeed: "normal" /* slow | normal | fast, or px per ms */, minMoveDuration: 350,
              maxMoveDuration: 1600, easing: "smooth", clickHold: 90, wpm: 220, typingJitter: 0.35,
              scrollDuration: 600 },
  idleTrim: { enabled: true, threshold: 1500, keep: 600, protectCamera: true },
  loading:  { speed: 4, minDuration: 1000, ramp: 250 } /* or false */,
  browser:  { headless: true, timeout: 15000, sameTabLinks: true,
              storageState /* "state.json" or the state object */, userDataDir, executablePath, args,
              locale, timezoneId, colorScheme /* "light" | "dark" */ },
  capture:  { format: "jpeg" /* or "png" */, quality: 92,
              mode: "screencast" /* or "deterministic": Linux only, a frame per 1/fps s of page time */, fps: 60,
              pacing: "fast" /* default virtual-timeline fast capture, or "realtime" */ },
  keys:     { mode: "shortcuts" /* shortcuts | all | manual | off */, hold: 1200, gap: 900,
              platform: "mac" /* or "windows" */, position: "bottom", offset: 0.1, fontSize: 34 },
  captions: { fontSize: 36, position: "bottom" /* or "top" */, offset: 0.06, maxWidth: 0.72 },
  cards:    { intro: { title, subtitle, duration: 2400 } /* or false */, outro: { title } },
  audio:    { music /* "bed.mp3" */, musicVolume: 0.35, fadeIn: 600, fadeOut: 1800,
              clicks: false, keys: false /* each also takes true or { style, volume } */ },
  dryRun:   { scale: 0.5, contactSheet: true, columns: 3 },
  explore:  { index: ".screenplay/inventory.json", max: 250, scroll: true },
  outputs:  [{ preset /* readme | webp | github | landscape | vertical | square | portrait | phone */, file }],
  redact:   [/* ".customer-name", { text: "Acme Corp" }, { role: "cell", name: /@/ } */],
            // or { targets: [...], style: "blur" /* | "pixelate" | "solid" */, amount: 12, boxes: [...] }
  callouts: { style: "arrow" /* or "box" */, color: "#ffb020" /* default theme.accent */, fontSize: 28 }, // or false: none drawn
  theme:    { font /* "brand/Acme.woff2", from this file's folder; default Inter */, accent: "#ffb020",
              surface /* default dark glass */, text: "#ffffff", radius /* px at 1080p; default round ends */ },
  edits:    [], // render-time changes to zooms, captions, spotlights, callouts, plus timing edits (cut, freeze, speed)
  chapters: { progressBar: false, transition: "cut" /* or "card", "fade" */, duration /* ms: a card 2400, a fade 500 */ },
  clean:    false /* or true, or { devTools, cookieBanners, caret, clock: true | "2026-03-14T09:30:00" | false } */,
  voiceover: false, // or true, or { voice, rate /* wpm */, command /* "piper … --output_file {out}" */, volume: 1, captions: true }
}
```

Notes on the keys a scenario author changes most:

- `app.driver: "auto"` selects hidden Electron for an Electron path. For a running native window on macOS or Windows, specify `path`, `name`, `bundleId` (macOS), `exe` (Windows) or `pid`. `path` and `name` accept a string or `{ mac, windows }`. `window` matches part of the title. `args`, `env`, `profile` and `timeout` apply to Electron. `cua` opts into extra macOS menu routes that can activate the app.
- `zoom.auto` defaults to `false`. `true` uses `autoScale`, `autoLead` and `autoHold`. An object enables and tunes it, for example `{ scale: 1.55, dwell: 1.4, minGap: 0.8, padding: 32, onClicks: true, onTyping: true }`. `dwell` and `minGap` are seconds, `autoLead` and `autoHold` milliseconds. Padding defaults to the smaller of 32 CSS px and 4% of viewport width. Nearby actions share one zoom through the hold plus `minGap`. The camera fits logged controls and pans between them. Manual zooms take precedence.
- `frame.background` takes CSS colours and gradients including `oklch()`, `oklab()` and `color-mix()`, `{ image, fit }`, or `midnight`, `sunset`, `ocean`, `emerald`, `graphite`, `aurora`, `paper`, `slate`, `cobalt` or `amber`.
- `frame.tilt: true` follows zooms and pans with up to 5 degrees of rotation and 1400 output px of perspective. Device frames stay flat.
- `frame.logo` and `frame.pip` paths in scenario files resolve from the scenario's folder. Both default to the bottom right. PiP plays a circle or squircle from the first output frame. `startAt` skips seconds of the clip, including its audio. MP4 and WebM mix that audio unless `volume` is 0.
- `chapters.progressBar` takes `true` or `{ position, height, color, trackColor, labels }`. It draws one segment per chapter at the bottom or top. `labels: true` shows the active chapter.
- `audio.clicks` synthesizes `"subtle"` or `"crisp"` clicks. `audio.keys` synthesizes `"soft"` or `"mechanical"` keystrokes. `true` selects the first style in each pair. No audio files are needed.
- `output.codec` selects H.264 or HEVC for MP4. `output.encoder: "auto"` uses VideoToolbox where available. `"x264"` selects software libx264 or libx265 according to the codec. A byte cap forces software encoding.
- On Macs with Apple silicon, Metal composites MP4, VP9 WebM, animated WebP and GIF, including `gif.loop: false` and custom `gif.colors`. The GPU renderer retries oversized animations in process. Lossless MP4, unsupported settings and platforms without the GPU binary use Skia.
- `zoom.maxScale` caps every zoom, fitted or given.
- `motion.wpm` and `typingJitter` are the defaults a `type` step's `wpm` and `jitter` override.
- `idleTrim` governs only waits wrapped in `trim()` or given `edit: "trim"`. Waits play in full otherwise.
- `loading` plays the take's loading spans faster: those of `minDuration` ms or more at `speed`, rising to it and falling back over `ramp` ms of video. `false` plays them in real time.
- `browser.timeout` is how long a named target waits to appear, and the default navigation timeout.
- `browser.sameTabLinks` rewrites `target=_blank` links so navigation stays in the recorded tab.
- `keys.mode`: `shortcuts` shows chords and special keys from `press()`; `all` also shows typed text; `manual` shows only steps given `showKeys: true`. While anything is redacted, none shows typed text or a key that types a character, such as `"KeyS"` or `"Shift+Digit1"`.
- `outputs` lists the files `record` and a plain `render` write, one entry each: `[{}, { preset: "readme", file: "docs/media/demo.gif" }]`, where `{}` is the default `output.<format>`. It is not a look key, so a render never saves it. The presets are in the screenplay-look skill.
- `redact` hides its targets for the whole take, as `s.redact()` would from the first step. Its targets add up across layers: a `--config` with `redact: { style: "solid" }` keeps the scenario's targets. `amount` is the blur radius or block size in CSS px, never less than a third of the hidden box's height.
- `viewport.isMobile` honours the page's `<meta name="viewport">`, as a phone browser does; `viewport.hasTouch` gives the page a touch screen and a coarse pointer, and makes the drawn cursor a touch. `import { viewports } from "screenplay-video"` has `phone` (390x844 at 3x) and `tablet` (820x1180 at 2x), both mobile and touch.
- `clean: true` hides framework dev badges and overlays and consent banners, keeps the caret on without blinking, and starts the page's clock at 2026-06-09 09:30, from which it runs on. An object turns on every part it doesn't set to `false`; `clock` takes a date and time on the page's clock (`browser.timezoneId`, or the machine's). A dev error overlay is hidden and also warned about. The session started with the scenario gets the same `clean`.
- Unknown keys are dropped, and a wrong type fails with the key's path.

## record and dry-run flags

Both take:

- `--config '{"frame":{"padding":64}}'`, `-c`
- `--viewport 1920x1080`, `--dpr 2`. `--viewport phone` or `--viewport tablet` sets the size, scale, `isMobile` and `hasTouch` of `viewports.phone` or `viewports.tablet`; a later `--dpr` still wins
- `--width 1920 --height 1080`, `--fps 60`
- `--state state.json`, `--profile <dir>`, `--chromium <path>`, `--headed`
- `--out <dir>`, `-o`: the take folder, instead of `recordings/<name>-<time>`. Never a video file: `render -o` takes the file
- `--no-session`: a fresh browser instead of a tab of the running session

`record` also takes `--no-render` (capture only; `screenplay render <dir>` renders it later), `--no-contact-sheet` (no keyframe sheet), and `--preset name[=file]`, repeatable, which writes the take's own files and then one per preset. Its JSON result has `outDir`, `video`, `steps`, `keyframes`, `durationMs`, `outputs` when it wrote more than one file, and `warnings` when there are any.

`record` and `render` accept `--auto-zoom`, `--codec h264|hevc` and `--encoder auto|videotoolbox|x264`. Flags override config, so omit `--auto-zoom` when passing an options object. `record --draft` makes a single draft MP4 and takes no presets.

For a single take on macOS with Apple silicon, `npx screenplay preview <take>` opens the [Metal editor](../../screenplay-look/references/look-config.md#metal-preview). **Save Look** saves frame settings and zoom and caption edits. The trim range applies only to playback and **Export MP4**.

In a scenario with chapters, `record --chapter <name|n>`, repeatable, records only those chapters and keeps the take's others, and `--from <name|n>` records that chapter and every one after it. Both record into the newest take of the scenario under `recordings/` that has a `take.json`, or the take `-o` names, and refuse a folder without one. A chapter without a setup gets the chapters before it replayed off camera, back to the last one with a setup. The JSON result then has `chapters` instead of `steps`: each chapter's `chapter`, `name` and `at` (seconds into the video), with `steps` and `frames` for the ones recorded this time, and `youtube`, the chapter list written to `chapters.txt` or why none was.

`dry-run` also takes `--scale 0.35` (a cheaper contact sheet), `--columns n`, `--no-contact-sheet`, and `--fast`, which skips pacing: quicker, but not the run the recording will be.

A number flag given a non-number is refused, with the flag and the value. `--state` and `browser.storageState` load before any setup runs. A relative path is read from the folder screenplay runs in. With `--profile`, the file replaces the profile's cookies and the storage of each site in the file.

## Recording from code

```ts
import { recordScenario, renderRecording, dryRunScenario } from "screenplay-video";
import scenario from "./demo.js";

const dry = await dryRunScenario(scenario, { outDir: "out/demo-dry" }); // { steps, contactSheet, error, warnings }
const rec = await recordScenario(scenario, { outDir: "out/demo" }); // { outDir, warnings, stepSheet, manifest }
const out = await renderRecording({
  recordingDir: rec.outDir,
  config: { frame: { background: "#0b0b0f" } },
});
```

- `recordScenario` and `dryRunScenario` take `{ outDir, config, log, session }` (`session: false` launches a fresh browser), and a dry run takes `fast`.
- `recordScenario` also takes `chapters: { only: [3, "Roll back"], from: 3 }`, which records those chapters into the take in `outDir` and keeps the rest, and then returns `chapters`, one entry per chapter recorded with its `stepSheet` and `warnings`. A failed step rejects it, but the take up to it is saved.
- `renderRecording` takes `{ recordingDir, outFile, outputs, config, resetLook, draft, contactSheet, log, onProgress }`, where `outputs` is `[{ preset?, file? }]`, one entry per file. It returns `{ outFile, contactSheet, durationMs, frames, outputs, warnings }`, with `outputs` listing each file's `file`, `format`, `width`, `height`, `fps` and `bytes`.
- The CLI loads TypeScript scenarios itself. For SDK scripts that import TypeScript, use a compatible Node version or a loader such as `tsx`.
