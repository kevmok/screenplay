---
name: screenplay-scenarios
description: Write or edit screenplay scenario files, defineScenario TypeScript modules, and defineTemplate data templates. Use for changing steps, targets, pacing, waits, checkpoints (--from-step), 3D lifted UI layers (s.lift), PTY terminal and code/diff surfaces (s.terminal, s.code), multi-window/multiplayer stages (s.actor, s.layout), live multi-app director (s.director, s.surface), hidden Electron, native desktop, or iOS/Android mobile simulators and multi-touch gestures, auto-PII redaction, synthetic data (s.substitute), HAR network replay, localization (t()), chapters, or SDK recording. Rehearsing and exporting is the screenplay skill. Restyling, preview studios, motion craft, tours, compare, and exports are the screenplay-look skill.
---

# screenplay scenarios

A scenario is a TypeScript module that screenplay replays to record a take. This skill covers everything that happens on the page while it records. Every method, option and config key is in `references/scenario-api.md`.

Before you edit, sort the change. A new target, or a new order of targets, is a rehearsal (the screenplay skill), because the export's replay proves a rehearsed target and a typed one is a guess. A change to how a recorded take looks, or to its zooms, captions and spotlights, is a render (screenplay-look), because the take keeps its raw frames and a render takes seconds. Everything else that happens on the page while it records is an edit here, including a restructure that keeps every target in its order (chapters, wrappers, waits, overlays). Write a scenario from scratch only when you already know every target as a role and name, as for CI or a page you control.

## The exported file

```ts
import { defineScenario, withExplore } from "screenplay-video";
import base from "./login.js"; // only when the session logged in with a scenario

export default withExplore(
  defineScenario({ ...base.config, name: "create" }, async (s) => {
    await s.run(base.explore!.setup!, "setup"); // the same login, unrecorded
    await s.goto("http://localhost:3000/projects");
    await s.ready();

    await s.startRecording();
    await s.wait(800);
    // screenplay:steps-begin 83bd61e970 (replaced by `screenplay session export`; …)
    await s.type({ role: "textbox", name: "Project name" }, "acme-prod");
    await s.wait(600);
    await s.click({ role: "button", name: "Create project" });
    await s.wait(800);
    await s.waitFor({ text: "Created acme-prod", exact: false }, { timeout: 30000 });
    // screenplay:steps-end
    await s.wait(1200);
    await s.stopRecording();
  }),
  base.explore ?? { pages: [] },
);
```

- **Edit outside the steps block when the path may be re-exported.** A re-export replaces only the block between `// screenplay:steps-begin` and `// screenplay:steps-end`, and refuses a block edited by hand since the last export. Config, steps before `startRecording()` and steps after `steps-end` are kept. Setup steps have their own `// screenplay:setup-begin` and `// screenplay:setup-end` pair.
- **Edit inside the block when the path is final.** A later export then needs a new file name, or `--force`, which overwrites the whole file.
- **Anything before `startRecording()` stays out of the video.** A scenario with no `startRecording()` records the whole run. `pauseRecording()` and `resumeRecording()` cut a stretch out. Text typed while recording is paused or stopped is logged as `•`, so a password typed off camera stays out of `manifest.json` and the sheets. So is text typed while anything is redacted, into any field, and the key overlay leaves it out: type a value the video should show before `s.redact()` or after `s.unredact()`.

## Targets

```
What are you pointing at?
├── A control with a name → { role: "button", name: "Create project" }
├── A name with a live count or badge → a RegExp: { role: "link", name: /^Issues(?![\w.])/ }
├── One of several with the same name → near: the text next to it, such as the row's id.
│   Use nth only when no text sets them apart, because nth breaks when the order changes.
├── Status or alert text → { text: "Deployed" }. It also matches a longer text that
│   contains it ("Not deployed yet"), so add exact: true or an anchored RegExp.
├── An element with no accessible name → a CSS selector string: ".monaco-editor"
└── A canvas or video → a point { x: "50%", y: 200 }, or a rect for a zoom
```

- **A role target always needs `name`**, because a role alone doesn't say which element: `{ role: "list" }` fails the step. Use a selector for an element without a name.
- **Never add a wait before a step only to let the page render.** A named target waits up to `browser.timeout` (15000 ms) to appear.
- **Dismiss an element that shows only sometimes, such as a cookie banner, before `startRecording()` with a check**, because a plain step always runs and fails the take when the element is missing. Prefer `clean` (below) for a banner it knows.

```ts
await s.run(async (page) => {
  const banner = page.getByRole("button", { name: "Dismiss" });
  if (await banner.isVisible()) await banner.click();
}, "dismiss banner");
```

## Pacing

- **Fast capture is the default (`capture.pacing: "fast"`).** Virtual-timeline fast capture executes pure overlays (`zoom`, `spotlight`, `callout`, `caption`) in ~0ms, synthesizes Bezier cursor travel, compresses typing 4–5x and stretches it back to `motion.wpm` on the virtual timeline, and uses quiet-detect waits so recording runs dramatically faster while preserving smooth output timing. Set `capture: { pacing: "realtime" }` only when you specifically need real-time capture wall clocks.
- **Timing tweaks in post:** You can also cut dead air, freeze a frame for longer reading, or speed up/slow down spans at render time using temporal `edits` (`cut`, `freeze`, `speed`) via `screenplay_edits` / `screenplay render` without re-recording (screenplay-look, "Fix a zoom, caption, spotlight or callout").
- **Between steps:** leave the export's `s.wait(800)`, and `s.wait(600)` after typing. Raise one to 1500 ms after a step whose result the viewer must read (a status, a new row), because at 800 ms the result is on screen for under a second before the cursor moves on. Never hold a still page past 2000 ms without something moving, because the take warns at 4 s of nothing moving and viewers read it as frozen.
- **After navigation:** `s.ready()`, never a fixed wait. It waits for the network to go quiet and the element count to settle, which a single-page app needs after `load`.
- **Typing:** `motion.wpm` is 220. Slow text the viewer must read with `{ wpm: 120 }`, because at 220 it is gone before it is read. Type long filler text with `{ instant: true }`, because watching it type out is dead time.
- **Waiting for the app:** `waitFor` the text that appears when it is done, and always pass a `timeout` above the slowest real run. Without one a scenario waits `browser.timeout` (15000 ms), half a rehearsal's 30000, so a wait that passed in the rehearsal can fail the take.

## How a wait plays

A wait plays in real time unless it is wrapped. The render also speeds up every loading indicator (a spinner, a skeleton, `aria-busy`, an unfinished progress bar) on screen for 1 s or more, 4x by default (screenplay-look, "Loading spinners"), so never wrap a wait only to hide its spinner.

```
How long does the wait take, and does the viewer need to see it?
├── Under 4 s → leave it bare. 4 s is where a take warns that nothing moves; below that
│   it is pacing.
├── 4 s or more, and the viewer watches progress: a build log, a progress bar, stages
│   → s.lapse(factor, async () => { … }), factor = seconds ÷ 2.5, at least 2: a 20 s
│     build is 8, a 60 s one 24. 2 to 3 s on screen shows the progress without reading
│     as frozen.
├── 4 s or more, and only the end matters: a spinner, a blank page loading
│   → s.trim(async () => { … }): cut to idleTrim.keep (600 ms), because a spinner shows
│     nothing worth watching.
└── The loading itself is the point (a progress demo) → s.keep(async () => { … }):
    real time, spinner and all, with no speed-up.
```

- **Put the step that starts the wait inside the wrapper with its `waitFor`.** Only the waits play faster, so the click still plays at normal speed, and moving the pair keeps them together.
- **A wrapper wins over the loading speed-up where they overlap**, so nothing is sped up twice.
- **A camera move is never broken**: a cut never lands inside a zoom, and a time-lapse slows to normal speed for one.
- A rehearsal writes `s.lapse` and `s.trim` itself (screenplay skill, "Wrap slow steps while you rehearse"). Add a wrapper by hand only to a wait the rehearsal left bare.

## Camera and overlays

All of these are drawn after capture, and the page is never touched. Pick one per beat:

```
What should the viewer notice?
├── A modal, card, or popover that needs depth and foreground focus
│   → s.lift(target, { elevation, backdropBlur, dim, scale, specular }); s.wait(1500); s.unlift()
├── Something small they must read: a status, an id, a value
│   → s.zoom(target); s.wait(1500); s.zoomOut()
├── A large region a zoom would crop: a panel, a table, a form
│   → s.spotlight(target) … s.spotlightOff()
├── One element they must find and know the name of: where to click, what a figure is
│   → s.callout(target, "Your balance"); s.wait(1400) … s.calloutOff()
├── What the beat means, wherever it happens → s.caption("Deploys in seconds")
├── Something to hear said, not read → s.say("…"), for a voiceover
├── A series of controls the viewer needs to follow → enable auto-zoom for that stretch
└── A moment to hear → s.sound("chime.wav")
```

- **Use `s.lift(target)` for floating UI components (modals, cards, popovers), never full-screen panels.** Lifting isolates the element onto a masked transparent plate with background blur, Z-elevation shadow, 3D tilt parallax, and diagonal light sweep on both Skia and Blood Metal. Active redactions are baked into the isolated plate before writing to disk. Always call `s.unlift()` before navigating away so the plate exits cleanly. Retune elevation, blur, dim, or specular in post with `{ lift: true, at, until, elevation, backdropBlur, dim, specular }`.

A spotlight says where, so it suits a region. A callout says where and what, so it suits one control or value. A caption says what without where, so it suits the beat. Never put a callout and a caption up at once with the same words, because the viewer reads them twice.

- **For one detail**, use `s.zoom(target)`, hold for 1500 ms and call `s.zoomOut()` before the cursor travels far. Aim at the value itself. A full-width row may be too large to magnify.
- **Auto-zoom is off by default.** Set `zoom: { auto: true }` or use `--auto-zoom` on `record` or `render`. The camera fits logged controls, groups nearby clicks and typing and pans between targets. Manual zooms win. To follow just part of a scenario, call `s.autoZoom(true)` before it and `s.autoZoom(false)` after it, without `await`.
- **For typing alone**, set `zoom: { auto: { onClicks: false, onTyping: true, scale: 1.6, padding: 24, dwell: 1.4, minGap: 0.8 } }`. Padding is in CSS pixels. The hold and the gap before a new zoom are in seconds. Omit `--auto-zoom` to keep these options.
- **Spotlight what stays on the page.** A spotlight follows its element until `spotlightOff()`; if the page removes the element, the spotlight ends and the take warns. A second `spotlight()` glides to the new target.
- **A caption is one line of eight words or fewer.** It stays until the next caption, `{ hold: ms }`, or its reading time (900 ms plus 320 ms a word, 1800 to 8000 ms), counted in the video, so a lapse or trim under it doesn't cut it short. It doesn't wait: on a page where nothing else happens, follow it with `s.wait(900 + 320 * words)`, at least 1800, so the video doesn't move on under it. `s.caption(null)` clears it.
- **A callout label is two to five words**, because it sits at the element at 28 px and a longer one wraps over the page. Hold it with `s.wait(1400)`. Keep at most two on at once, because each label needs a free side of its element. `{ style: "box" }` draws round an element smaller than its label. Leave `side` off, because the render puts the label where it covers the least of the page and keeps it there; give one only when a recorded take shows the label over something, and then with an edit (screenplay-look). `calloutOff(target)` ends one, `calloutOff()` every one.
- **`s.say("…")` is a line for the voiceover, with no caption.** It is spoken only when the look turns `voiceover` on (screenplay-look, "Voiceover"); otherwise it changes nothing. Write numbers and product names the way they sound ("version two point one"), because a TTS reads "v2.1" badly. Never `say` a caption's words: captions are spoken too, so the viewer would hear them twice.
- **Give a spoken line its time.** Neither a caption nor `s.say()` waits, and a line that needs longer than the steps after it leave holds the video still until it ends. To have it spoken over action, follow it with `s.wait()` of about 400 ms a word (150 words a minute), or put the steps it describes before the next line.
- **For a cue**, use `s.sound("chime.wav")` with a path relative to the working directory. For synthesized effects, set `audio.clicks` or `audio.keys` to `true` or `{ style, volume }`. Click styles are `"subtle"` and `"crisp"`. Key styles are `"soft"` and `"mechanical"`. Both effects are off by default.
- `s.mark("name")` labels a beat in the dry-run sheet and `manifest.json`, and changes nothing in the video.

## Private data

This is the one place the redaction rules live; the screenplay and screenplay-look skills point here.

```
Is any real person's or customer's data on screen: a name, an email, an address,
an account number, a balance, a P&L figure? A staging copy of production data counts.
├── No (seeded demo data you made up) → nothing to do
└── Yes → redact it, always, before the first take, because a video gets copied
    where no one can take it back.
    ├── For the whole take → the config: redact: [".customer-name", ".amount"]
    ├── Only until the video reveals it → s.redact(target) … s.unredact(target)
    └── On a take already recorded → redact.boxes at render time (screenplay-look,
        "Hide private data"), or add the target here and record again
```

- **Redact by CSS selector.** A selector is matched on every frame, so an element that appears is hidden from its first frame, and it names no customer. Use `{ text }` only for text that is not itself private (a label beside the value), because the scenario file holds the target and gets committed. Use `{ role, name }` last: it is found again only after each step and page load, so a row that loads between two steps shows until the next step.
- **Read the selector from the app's source, or ask the user**, because the view lists roles and names, not classes.
- **Redact the column, not the value**: `.amount`, not `{ text: "$12,400" }`, because a selector covers every row, the ones that load later included.
- **Use `redact: { style: "solid" }` for figures whose size is private** (balances, P&L), because a blur keeps the width of the digits. The default blur suits names and emails.
- **Check `steps.jpg` after every take** for a name or figure left showing; each tile is redacted as the video is.
- **Turn on `redact: { auto: "fail" }` (or `"blur"` / `"warn"`) for CI and customer-facing demos** so stray emails, JWTs, Stripe keys, API keys, phone numbers, SSNs, credit cards, and IPs never slip through. Every take writes `redactions.report.json`.
- **Replace live data before first paint with `s.substitute([...])` and `clean: { seed: "..." }`** when you want crisp, believable names, emails, avatars, and balances instead of blur boxes. Call `s.substitute()` before `s.goto()`, because replacement runs on DOM paint and cannot fix pixels already captured.
- **Record offline API fixtures with `network: { mode: "record", har: "fixtures/demo.har" }`**, then switch to `mode: "replay"` so recordings never flake or leak credentials. Recording scrubs Authorization headers, cookies, and bearer tokens automatically.
- **Never share a raw take folder without sanitizing it.** `frames/` holds raw captures and `layout.jsonl` holds unredacted element names. Run `npx screenplay sanitize-take <dir>` (or pass `--sanitize-take` to `record`/`render`) to permanently paint opaque masks into raw frames and scrub layout names, or share only the rendered outputs.

## Terminals, code diffs, multi-actor stages, and live director

Walk this tree when the story spans more than one browser tab:

```
What surfaces does the demo show?
├── One CLI, TUI, or shell command → set `terminal: { cols, rows, shell, theme, secrets }`
│   and drive `s.terminal.type()`, `.run()`, `.key()`, `.waitFor(/regex/)`, `.waitForExit()`,
│   or replay an asciicast with `s.terminal.playCast("demo.cast")`.
├── A syntax-highlighted file or unified git diff → call `s.code({ file, diff, lang, reveal })`.
├── Two or more browser users/windows in one video (chat, collab, admin + user)
│   → create isolated contexts with `const bob = await s.actor("bob", { color, storageState })`,
│     arrange them with `await s.layout("split" | "main-pip" | "grid" | "single", ["alice", "bob"])`,
│     and highlight the speaker with `await s.focus("bob")`.
└── Live workflow across terminal + code + browser + native app on one shared clock
    → enable `s.director.enable({ mode: "auto", causalLinks: true })`, open named surfaces
      with `s.surface("cli", { kind: "terminal" })`, `s.surface("web", { kind: "browser" })`,
      and emit triggers with `s.emit({ kind, from, to, label })`.
```

- **Always declare terminal secrets in `terminal.secrets` (`env`, `literals`, `patterns`).** Screenplay masks secrets on the VT cell grid before pixels ever reach Chromium or disk, so tokens never enter raw frames or keystroke overlays.
- **Never capture Terminal.app or Windows Terminal through OS native capture.** Focus stealing, custom fonts, and accessibility gaps break takes; the built-in PTY surface is deterministic and secret-safe.

## Mobile simulators and multi-touch gestures

```
What mobile target are you recording?
├── A responsive web app → keep Chromium with `viewport: viewports.phone` (390x844 at 3x)
│   and `frame: { device: "phone" }`. Use CDP multi-touch steps (`s.tap`, `s.longPress`,
│   `s.swipe`, `s.fling`, `s.pinch`, `s.rotate`, `s.shake`) whenever the app handles
│   real touch or pinch/zoom gestures.
└── A native iOS or Android app → set `mobile: { platform: "ios" | "android", device, app, bundleId }`.
    iOS uses `xcrun simctl` / `idb` and sets a clean 9:41 / 100% status bar automatically;
    Android uses `adb` / `uiautomator` and enables SystemUI demo mode automatically.
```

- **Compile existing Maestro flows instead of rewriting them:** run `npx screenplay import-maestro flow.yaml --platform ios -o mobile.ts`.
- **Use App Store / Play Store presets frameless (`frame: { device: false }`)** because Apple rejects App Previews wrapped in device bezels. See screenplay-look ("Store presets and ProRes").

## Checkpoints, localization, and templates

- **Checkpoints (`s.checkpoint("name", { restore? })`):** Place a checkpoint after expensive setup or before a delicate beat so `npx screenplay record demo.ts --from-step <name|n>` restores URL, cookies, storage, and prefix cache without re-running earlier steps. Always supply a `restore` hook when the app keeps state only in JS memory, because browser storage alone cannot rebuild in-memory SPA state.
- **Localization (`t("key")` + `i18n`):** Wrap scenario captions, callouts, and `s.say()` lines in `t("key")` and point `i18n.catalog` at a JSON catalog. Record once in `defaultLocale` (`record --locale en`), then render every other language without re-recording (`render <take> --locales all`; screenplay-look).
- **Data-bound templates (`defineTemplate`):** When one flow needs 5 to 1,000 personalized outputs (customer name, logo, locale, captions), export `defineTemplate({ params, captureKey, capture, render })` instead of copying scenario files. Rows sharing a `captureKey` record once and fan out in parallel via `npx screenplay render-batch template.ts --data rows.jsonl`.

## A clean page

`clean` takes off what a viewer shouldn't see and what changes between takes. Decide it before the rehearsal, because the session has to start with it.

```
What does the page show?
├── A framework dev badge (next dev, vite, astro dev, nuxt dev), a cookie banner, a text
│   field focused on camera, or a relative date or clock
│   → clean: true. Without it the badge and the banner are in every frame, the caret blinks
│     so two takes never match, and "3 minutes ago" reads differently in each take. Then the clock:
│   ├── The take creates a record whose time the server stamps, and shows it
│   │   → clean: { clock: false }. A pinned clock is months from the server's, so the new
│   │     record reads "in 6 months".
│   ├── The dates on screen come from seed data with fixed timestamps
│   │   → clean: { clock: "<the newest seed time plus 10 minutes>" }, as "2026-03-14T09:30:00"
│   │     on the page's clock, so the newest record reads "10 minutes ago".
│   └── Neither → clean: true. The clock starts at 2026-06-09 09:30 in every take and runs on.
└── None of these → leave clean out. It changes nothing on such a page.
```

- **After changing `clean`, stop the session and start it again with the scenario** (`--scenario demo.ts`), because a session keeps the `clean` it started with, and its rehearsal would wait for text the take won't show.
- **Never keep a take that warns `clean hid a … error overlay`.** The page behind it is broken: fix the error the dev server reports, then record again.

## Phone and tablet takes

```
Is the app's phone or tablet layout what the viewer should see?
├── Phone → viewport: viewports.phone (390x844 at 3x, isMobile, hasTouch),
│   output: { width: 1080, height: 1920 }, frame: { device: "phone" }
├── Tablet → viewport: viewports.tablet (820x1180 at 2x), frame: { device: "tablet" },
│   output 1080x1920 upright, or a 1180x820 viewport and 1920x1080 on its side
└── No, the desktop layout → keep a desktop viewport. A 9:16 cut of it is a fill crop
    (screenplay-look, "Window, device or crop"), never a device frame
```

```ts
import { defineScenario, viewports } from "screenplay-video";

export default defineScenario(
  {
    name: "phone",
    viewport: viewports.phone,
    output: { width: 1080, height: 1920 },
    frame: { device: "phone" },
    zoom: { auto: false },
  },
  async (s) => {
    /* … */
  },
);
```

- **390x844 is below every phone breakpoint** (most apps switch at 640 or 768), so the app shows the layout its users see. Capture at 3x, because the phone's screen in a 1080x1920 video is about 2 output px per CSS px, and a 1.5x zoom needs 3.
- **The page needs `<meta name="viewport" content="width=device-width, initial-scale=1">`.** Without it a mobile page lays out 980 px wide and shrinks to fit: desktop-sized text on the first dry-run tile means the tag is missing.
- **Zoom with `{ scale: 1.5 }` and `zoom: { auto: false }`.** Most phone targets are the page's full width, which a fitted zoom can't frame, so it falls back to `zoom.autoScale` and the take warns.
- **Taps are clicks.** `s.click()` sends the mouse events a phone browser sends after a tap. A control that listens only for `touchstart` needs `s.run(page => page.tap(selector))`.
- **Leave the 800 ms between steps.** The drawn cursor is a touch that shows only while a tap is down, so the wait reads as a pause between taps.
- **Scroll to the next beat with `s.scrollTo(target, { block: "start" })`**, because a phone page is three or four screens long and a tap leaves it scrolled to where it landed.
- A 3x take runs in a fresh browser when the session started at 2x, because a tab keeps its browser's device scale. Start the session with the phone scenario so the rehearsal and the take match.

## Chapters

A chapter is a part of the scenario recorded as a take of its own, so a failure records that part again instead of the whole video. One render stitches the chapters.

```
Does a step fail one run in five or more (a third-party service, a slow build)?
├── Yes → give it a chapter of its own, with a setup (below), at any length, so a failure
│   records that chapter alone
└── No → how long is the video?
    ├── Under 60 s → one take, no chapters. A re-record costs under a minute, and a cut
    │   inside a short video reads as a glitch.
    └── 60 s or longer → chapters of 10 to 60 s, one per section of the story. 10 s is the
        shortest chapter YouTube lists, and past 60 s a chapter costs as much to redo as a
        whole short take.
```

```ts
await s.goto(PROJECTS);                     // outside every chapter: runs before every take, off camera
await s.ready();

await s.chapter("Find the project", async () => { … });       // chapter 1 starts from the code above
await s.chapter("Run the build", {
  setup: async () => {                      // off camera, before every take of this chapter
    await s.goto("about:blank");            // leave the page, so the app starts from its first state
    await s.goto(BUILDS);
    await s.ready();
  },
}, async () => { … });
await s.chapter("Check the deployment", async () => { … });   // no setup: continues from chapter 2
```

- **A chapter's body is on camera from its first line.** Never call `startRecording()` in a scenario with chapters: inside a body it does nothing, and outside one it fails the take.
- **Give every chapter after the first a setup when navigation alone reaches its start.** A chapter with a setup records alone in seconds; one without replays every chapter before it, back to the last with a setup.
- **Leave the setup out only when the chapter needs what the chapter before made on camera** (the project it created, the deploy it started). It then continues from that chapter, so a failure in either records both. Never add a setup that doesn't rebuild that state, because the chapter would start elsewhere and the cut would jump.
- **A setup reaches the same state whether the chapters before it ran or not.** Go to `about:blank` before the URL, because a goto that only changes the hash keeps the app's state, and reset server data through the app's API. A chapter recorded alone sits next to chapters from a full run, and two start states show as a jump at the cut.
- **Wait in a chapter for text only this run makes** (the new build's id, "Build 104 passed"), never for text an earlier take may have left on the page, because a chapter recorded again starts on a page where "Build passed" may already show.
- **End a setup with `s.ready()` or a `waitFor` of what the body's first step needs**, so a wrong start fails as "did not reach its start state" instead of on camera.
- **Outside the chapters, put only what every take needs**: the login and the first goto. It runs off camera before every take, so anything else there slows every chapter recorded again.
- **End every chapter zoomed out, with the spotlight off**, because the next chapter starts on the full frame.
- **Give each chapter a unique name, and keep it.** A chapter is recorded again by name or number, and a renamed chapter is a new one.
- **Parallel independent chapters with `s.chapters([...])`:** When multiple chapters each have their own `setup` and do not depend on each other's mutations, run them concurrently in parallel tabs:
  ```ts
  await s.chapters([
    {
      name: "Dashboard overview",
      setup: async (ch) => {
        await ch.goto(DASHBOARD);
        await ch.ready();
      },
      body: async (ch) => {
        /* … */
      },
    },
    {
      name: "Billing settings",
      setup: async (ch) => {
        await ch.goto(BILLING);
        await ch.ready();
      },
      body: async (ch) => {
        /* … */
      },
    },
  ]);
  ```
  Each chapter in `s.chapters([...])` gets its own tab, screencast, and clock, then stitches seamlessly into the same `take.json` order.
- `chapters: { transition: "fade", progressBar: { position: "top", labels: true } }` joins chapters with a crossfade and labels the active segment. `progressBar: true` draws an unlabelled bar at the bottom. Review the stitched file after changing transitions.

### When a chapter fails

The record keeps every chapter recorded, goes on with the next chapter that has a setup, and ends with the command that records the rest into the same take.

```
What does the error say?
├── Chapter N "…" failed: <step> → fix that step, then run the printed command.
├── Chapter N "…" did not reach its start state → the setup failed. Fix it, then run the
│   printed command.
├── Chapter N "…" was not recorded: it continues from chapter M → nothing in N failed.
│   The printed command records M and N together.
└── Stopped by SIGINT → run the printed `--from N`.
```

- **Run the printed command; never record every chapter again**, because a plain `record` starts a new take and records them all. `--chapter 3` (repeatable, a number or a name) records into the newest take of the scenario, `-o <take>` names another, and `--from 3` records chapter 3 and every one after. Over MCP: `screenplay_record {file, chapter: [3]}` or `{file, from: 3}`.
- **Review each chapter as a take**: its `steps.jpg` is in `<take>/chapters/<nn>-<name>/`, tiles numbered chapter.step (`2.3`), and its warnings start with the chapter. Every other chapter error is in the screenplay skill's `references/troubleshooting.md` ("A chapter failed").

## Electron apps

When `app.path` names an Electron app, screenplay records its window. Each take launches its own copy, its windows kept off screen, with a fresh profile, so it never touches the user's own copy.

```ts
export default defineScenario(
  {
    name: "palette",
    app: {
      path: {
        mac: "/Applications/Visual Studio Code.app",
        windows: "C:\\Program Files\\Microsoft VS Code\\Code.exe",
      },
      args: [
        "--extensions-dir={profile}/extensions",
        "--skip-welcome",
        "--disable-workspace-trust",
        "./demo-project",
      ],
      window: "workbench",
    },
    viewport: { width: 1280, height: 800, deviceScaleFactor: 2 },
  },
  async (s) => {
    await s.waitFor(".monaco-editor .view-lines");
    await s.ready();
    await s.startRecording();
    await s.click(".monaco-editor .view-lines", { button: "right" });
    await s.menu("Command Palette...");
    await s.press("Escape");
    await s.menu("Go > Go to File...");
    await s.stopRecording();
  },
);
```

- **Start with `waitFor` and `ready`, never `goto`**, because the app opens its own window; a `goto` would take the window away from the app's UI.
- **Give `window` when the app opens several windows**, a part of the title or URL of the one to record, because the default is the first window, which may be a splash.
- **Pick the app's commands with `s.menu`, not their shortcuts**, because a shortcut bound to a native menu item never reaches the app over CDP. A shortcut the page handles itself, such as VS Code's Cmd+Shift+P, works.
- **Any input step while a context menu is open closes it**, as a click elsewhere would, and `s.press("Escape")` closes it without reaching the page. A `s.move` leaves it open.
- **For a signed-in take, ask the user to sign in once in a demo profile, and pass its folder as `app.profile`.** They open the app themselves with `--user-data-dir=<folder>` (VS Code: `code --user-data-dir <folder>`), sign in and quit; you can't, because that window shows. Every take copies the folder and deletes the copy, so it starts signed in and the folder stays as it was. Never point `app.profile` at the user's own profile, because the video would show their account and data.
- **`capture.mode: "deterministic"` is refused for an app**, and `browser.executablePath`, `headless`, `userDataDir`, `storageState` and `args` do nothing, because the app runs its own Chromium.

## Native desktop apps

On macOS and Windows, open the target window first and leave it in place. It can stay covered. Run `npx screenplay doctor --app <name>` to check accessibility and capture permissions. On macOS grant Accessibility and Screen Recording to the host it names.

Set `app: { driver: "native", name: "TextEdit" }` or use the app identifier for the target platform. Keep the default `frame.window: "native"` for the real title bar. Use `{ id }` or `{ role, name }` from the accessibility tree. Prefer `s.setRange(target, 75)` over a drag and `s.menu(["File", "Save"])` over raw shortcuts. A native take uses the existing window and data. Restore the starting state before another run.

## Logged-in apps

```
How does the app log in?
├── A form the scenario can fill → withExplore(…, { pages: [], setup }) with credentials
│   from environment variables. The session and every exported scenario run it.
└── SSO, 2FA or a captcha → save a real login with `npx screenplay login` and point
    browser.storageState at the file
```

```ts
export default withExplore(
  defineScenario({ name: "login" }, async () => {}),
  {
    pages: [],
    setup: async (page) => {
      // a Playwright Page
      await page.goto("http://localhost:3000/login");
      await page.fill('input[name="email"]', process.env.DEMO_EMAIL!);
      await page.fill('input[name="password"]', process.env.DEMO_PASSWORD!);
      await page.click('button[type="submit"]');
      await page.waitForURL(/dashboard/);
      await page.evaluate(() => localStorage.setItem("theme", "dark")); // state the app keeps itself
    },
  },
);
```

- **Never write a credential into a scenario file**, because scenario files get committed.
- **`npx screenplay login --url <app> -o state.json` needs a display**, so run it on a laptop. An agent can't press Enter, so add `--wait-for-url <regex>` to save once a tab reaches a logged-in URL, and `--timeout <seconds>` to give up. Then set `browser: { storageState: "state.json" }`.
- **Set a theme the app stores itself in `setup`**, as above, because `browser.colorScheme: "dark"` sets only `prefers-color-scheme`.

## Set the look for future takes

Set [look options](references/scenario-api.md#config) in the scenario config, outside the exported steps. For example, `frame: { background: "aurora", tilt: true, logo: { path: "mark.png", position: "top-left" }, pip: "webcam.mp4" }` keeps the logo clear of the bottom-right webcam. Both files resolve from the scenario folder. Check the PiP sound against the edited video. Set `volume: 0` on the clip to mute it.

`output.codec` defaults to `"h264"`. Use `--codec hevc` for H.265 MP4. `output.encoder` or `--encoder auto|videotoolbox|x264` chooses hardware or software encoding. On a Mac with Apple silicon, `npx screenplay preview <take>` lets you try frame, zoom and caption edits. **Save Look** changes that take. Copy settings into the scenario to apply them to future takes.

## Check the edit

```
Which run?
├── Default → record it. The take reviews itself, and rendering takes seconds.
├── The take creates data that is slow to reset → dry-run first. It paces the page
│   exactly like a recording without capturing, so a pass means the take will pass.
└── Only targets changed → dry-run --fast checks that they resolve. Never treat it as
    proof: it skips waits and types instantly, so a timing problem passes.
```

`npx screenplay record demo.ts` (or `screenplay_record {file}`) records and reviews the take, as the screenplay skill's "Record and review the take" describes. `npx screenplay dry-run demo.ts` (or `screenplay_dry_run {file}`) writes `dry-run/contact-sheet.jpg`, one screenshot per step, redacted. Zooms, spotlights, callouts and captions show only on a recorded take's keyframe sheet, so check overlays there. Set the session's `SCREENPLAY_SESSION_PORT` on the command too, or it won't find the session.

## Reference

`references/scenario-api.md`: every session method and its options, target forms, how waits play, the full config with defaults, the `record` and `dry-run` flags, and recording from code (`recordScenario`, `renderRecording`, `dryRunScenario`).
