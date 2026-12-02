---
name: screenplay-scenarios
description: Write and edit screenplay scenario files, the defineScenario TypeScript modules that screenplay-video records. Covers targets, pacing, waits and typing speed, mobile takes at a phone or tablet size with touch, zoom and auto zoom, spotlight, callouts, captions, narration for a local voiceover (s.say), redacting private data, sound cues, time-lapse and trim, marks, chapters (a long video recorded in parts, one part recorded again when it fails), logins (withExplore, storage state, screenplay login), checking an edit with a dry run, the recordScenario, renderRecording and dryRunScenario SDK, and every config key. Use when changing an exported scenario's timing, camera or overlays, adding a caption, spotlight, callout or pause, hiding customer data, splitting a long scenario into chapters or recording a failed chapter again, writing a scenario from scratch, recording from code, or looking up a scenario method or option. Rehearsing and exporting in a live browser is the screenplay skill. Restyling a finished take is the screenplay-look skill.
---

# screenplay scenarios

A scenario is a TypeScript module that screenplay replays to record a take. Every method, option and config key is in `references/scenario-api.md`.

## Edit, re-rehearse, or re-render

```
What has to change?
├── Which elements, or their order → rehearse that part again and export.
│   A rehearsed target is proven by the export's replay, and a typed one is a guess.
├── Timing, typing speed, sound, a pause, a time-lapse, a callout, what is redacted,
│   or the zooms, captions and spotlights of takes still to record
│   → edit the file (this skill), then record again
└── Only background, window, cursor, size, aspect ratio, a GIF, cards or music,
    or a zoom, caption or spotlight on a finished take
    → `npx screenplay render <take>` with other config or edits (the
      screenplay-look skill). Never edit and re-record for these: the take keeps its raw frames.
```

Write a scenario from scratch only when you already know every target as a role and name, as in a scenario for CI or a page you control. Otherwise rehearse it, because the export checks each step against the real page.

## The exported file

```ts
import { defineScenario, withExplore } from "screenplay-video";
import base from "./login.js";                      // only when the session logged in with a scenario

export default withExplore(
  defineScenario({ ...base.config, name: "create" }, async (s) => {
    await s.run(base.explore!.setup!, "setup");     // the same login, unrecorded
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

- **Edit outside the steps block when the path may be re-exported.** A re-export replaces only the block between `// screenplay:steps-begin` and `// screenplay:steps-end`, and refuses to touch a block edited by hand since the last export. Config, steps before `startRecording()` and steps after `steps-end` are kept. Setup steps have their own `// screenplay:setup-begin` and `// screenplay:setup-end` pair, before `startRecording()`.
- **Edit inside the block when the path is final.** Then a later export needs a new file name, or `--force`, which overwrites the whole file.
- **Anything before `startRecording()` stays out of the video.** A scenario with no `startRecording()` records the whole run. `pauseRecording()` and `resumeRecording()` cut a stretch out. Text typed while recording is paused or stopped still reaches the page but is logged as `•`, so a password typed off camera stays out of `manifest.json` and the sheets.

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

An element that shows only sometimes, such as a cookie banner, gets dismissed before `startRecording()` with a check, never with a plain step. An exported step always runs and fails the take when the element is missing:

```ts
await s.run(async (page) => {
  const banner = page.getByRole("button", { name: "Dismiss" });
  if (await banner.isVisible()) await banner.click();
}, "dismiss banner");
```

A role target always needs `name`, because a role alone doesn't say which element: `{ role: "list" }` fails the step. Use a selector for an element without a name. A named target waits up to `browser.timeout` (15000 ms) to appear, so never add a wait before a step only to let the page render.

## Pacing

- **Between steps:** the export puts `s.wait(800)` between steps and `s.wait(600)` after typing. Leave those. Raise one to 1500 ms after a step whose result the viewer must read (a status, a new row, a value), because at 800 ms the result is on screen for under a second before the cursor moves on. Never hold a still page past 2000 ms without something moving, because the take warns at 4 s of nothing moving and viewers read it as frozen.
- **After navigation:** `s.ready()`, never a fixed wait. It waits for the network to go quiet and the element count to settle, which a single-page app needs after `load`.
- **Typing:** `motion.wpm` is 220 by default. Slow text the viewer must read with `{ wpm: 120 }`. Type long filler text with `{ instant: true }`. `{ mistakes: 0.03 }` adds typos that are corrected at once.
- **Waiting for the app:** `waitFor` the text that appears when it is done, and always pass a `timeout` above the slowest real run. Without one a scenario waits `browser.timeout` (15000 ms), half a rehearsal's 30000, so a wait that passed in the rehearsal can fail the take. Then choose how the wait plays:

```
Is the wait part of the story?
├── Yes, and under 4 s → leave it: waits play in real time by default. A loading
│   spinner in it of 1 s or more plays 4x faster on its own (below)
├── Yes, and 4 s or longer (a deploy, a build) → s.lapse(8, () => s.waitFor(…)):
│   an 8x time-lapse. 4 s is where a take warns that nothing moves.
├── Yes, and the spinner itself is the point (a progress demo) → s.keep(() => s.waitFor(…)):
│   real time, spinner and all
└── No, it's dead time → s.trim(() => s.waitFor(…)): cut to idleTrim.keep (600 ms)
```

A cut never lands inside a zoom, and a time-lapse slows to normal speed for one, so a camera move is never broken.

The take logs every moment a loading indicator was on screen (a spinner, a skeleton, `aria-busy`, a progress bar still short of its maximum), and the render plays each span of 1 s or more 4x faster, easing into and out of the pace. That speeds up a bare wait's spinner, and one that shows between two steps. A wrapper wins where it overlaps a span: `s.lapse`, `s.trim` and `s.keep` keep their own edit, so a wait is never sped up twice. So wrap a wait only for the cases in the tree; never wrap one only to hide its spinner. The look's `loading` key tunes or turns off the speed-up at render time (the screenplay-look skill). A rehearsal writes these wrappers itself (the screenplay skill, "Wrap slow steps"), so add one by hand only to a wait the rehearsal left bare.

## Camera and overlays

All of these are drawn after capture, and the page is never touched. Pick one per beat:

```
What should the viewer notice?
├── Something small they must read: a status, an id, a value
│   → s.zoom(target); s.wait(1500); s.zoomOut()
├── A large region a zoom would crop: a panel, a table, a form
│   → s.spotlight(target) … s.spotlightOff()
├── One element they must find and know the name of: where to click, what a figure is
│   → s.callout(target, "Your balance"); s.wait(1400) … s.calloutOff()
├── What the beat means, wherever it happens → s.caption("Deploys in seconds")
├── Something to hear said, not read → s.say("…"), for a voiceover (below)
├── A click or typing they already follow → nothing: auto zoom follows clicks and typing
└── A moment to hear → s.sound("chime.wav")
```

Spotlight, callout or caption: a spotlight says where by dimming everything else, so it suits a region; a callout says where and what, with a label at the element, so it suits one control or value; a caption says what without saying where, so it suits the beat as a whole. Never put a callout and a caption up at once with the same words, because the viewer reads the same thing twice.

- **Zoom two to four times a minute.** Constant camera motion is harder to watch than a still frame. Hold each zoom 1500 ms, then `zoomOut()` before the cursor travels far. A zoom fits what is drawn, so zoom onto the text itself, not its full-width row. The take warns when the target is too big to fit. `s.autoZoom(false)` before three or more clicks less than 2 s apart, and `s.autoZoom(true)` after, because the automatic zoom holds each click for 1.5 s and closer clicks keep the camera moving.
- **A spotlight** dims everything else and stays on through the following steps, following its element when the page scrolls, until `spotlightOff()`. A second `spotlight()` glides to the new target. Spotlight what stays on the page: if the page removes the element, the spotlight ends and the take warns.
- **A caption** is one line of eight words or fewer. It stays until the next caption, for `{ hold: ms }`, or for its reading time: 900 ms plus 320 ms a word, at least 1800 ms and at most 8000 (eight words is 3460 ms). `s.caption(null)` clears it. Those times count in the video, so a caption over `s.lapse()` or `s.trim()` stays up as long as it says. It doesn't wait: the next steps play under it. On a page where nothing else happens, follow it with `s.wait(900 + 320 * words)`, and at least `s.wait(1800)`, so the video doesn't move on under it.
- **A callout** label is two to five words, because it sits at the element at 28 px and a longer one wraps over the page. Hold it with `s.wait(1400)` before the next step, as the export does. Keep at most two on at once: each label needs a free side of its element, and a third covers the page it explains. It follows its element as the page scrolls and goes when the element leaves the screen. `{ style: "box" }` draws round the element instead of pointing, for an element smaller than its label. `calloutOff(target)` ends one, `calloutOff()` every one.
- **`s.say("…")`** is a line for the voiceover to speak from that moment, with no caption on screen. A render speaks it, and every caption, only with the look's `voiceover` on (the screenplay-look skill); otherwise it is silent and changes nothing. Write it as you would say it, numbers and product names spelled the way they sound, because a TTS reads "v2.1" as "v two point one". A caption is spoken too, so never say a caption's words again with `s.say()`: the viewer hears them twice.
- **Timing a spoken line:** neither a caption nor `s.say()` waits, and screenplay never cuts a line short. A line that needs longer than the steps after it leave holds the video still on the frame before the next action until it ends. To have it spoken over action instead, give it the time: follow it with `s.wait()` of about 400 ms a word (150 words a minute), or put the steps it describes before the next line. A line is also held off until the line before it ends, so a run of captions with no waits plays as a still frame and speech.
- **A sound** plays from that moment. A relative path is read from the folder screenplay runs in, not the scenario's folder. `{ volume: 0.5 }` mixes it lower. A music bed for the whole video is a look setting: see the screenplay-look skill.
- **`s.mark("name")`** labels a beat in the dry-run sheet and in `manifest.json`. It changes nothing in the video and is left off a take's `steps.jpg`.

## Private data

```
Is any real person's or customer's data on screen: a name, an email, an address,
an account number, a balance, a P&L figure? A staging copy of production data counts.
├── No (seeded demo data you made up) → nothing to do
└── Yes → redact it. Always, before the first take.
    ├── For the whole take → the config: redact: [".customer-name", { text: "Acme Corp" }]
    ├── Only until the video reveals it → s.redact(target) … s.unredact(target)
    └── On a take already recorded → redact.boxes at render time (the screenplay-look skill)
```

- **Redact by CSS selector or `{ text }`, and use `{ role, name }` only when neither fits.** A selector or text is matched on every frame, so an element that appears is hidden from its first frame. A role target is found again only after each step and page load, so a row that loads between two steps shows until the next step.
- **Redact the column, not the value**: `.amount`, not `{ text: "$12,400" }`. A selector covers every row, the ones that load later included, while a text covers only the value you saw in rehearsal.
- **Use `redact: { style: "solid" }` for figures whose size is private** (balances, P&L), because a blur keeps the width of the digits, which shows the order of magnitude. The default blur suits names and emails.
- **Check `steps.jpg` after every take** for a name or figure left showing; each tile is redacted as the video is. Add its selector to `redact` and record again.
- **Never share the take folder**: `frames/` holds the raw capture and `layout.jsonl` the names of the elements on screen, both unredacted. Share the video, the GIF or the sheets, which are redacted.

## Mobile takes

```
Is the app's phone or tablet layout what the viewer should see?
├── Phone → viewport: viewports.phone (390x844 at 3x, isMobile, hasTouch),
│   output: { width: 1080, height: 1920 }, frame: { device: "phone" }
├── Tablet → viewport: viewports.tablet (820x1180 at 2x), frame: { device: "tablet" },
│   output 1080x1920 for the upright page, or a 1180x820 viewport and 1920x1080 for one on its side
└── No, the desktop layout → keep a desktop viewport. A 9:16 cut of it is a fill crop
    (the screenplay-look skill), never a device frame
```

```ts
import { defineScenario, viewports } from "screenplay-video";

export default defineScenario(
  { name: "phone", viewport: viewports.phone, output: { width: 1080, height: 1920 }, frame: { device: "phone" }, zoom: { auto: false } },
  async (s) => { /* … */ },
);
```

- **390x844 because it is a common phone size in CSS px**, below the phone breakpoint of every app that has one (most switch at 640 or 768), so the app shows the layout its users see. Capture at 3x, because the phone's screen in a 1080x1920 video is about 2 output px per CSS px, and a 1.5x zoom needs 3.
- **The page needs `<meta name="viewport" content="width=device-width, initial-scale=1">`.** With `isMobile` on, a page without it lays out 980 px wide and shrinks to fit. Check the first frame of the dry-run sheet: text the size of a desktop page's means the tag is missing.
- **Taps are clicks.** `s.click()` sends the mouse events a phone browser sends after a tap, so `click` and pointer handlers run. A page that listens only for `touchstart` gets nothing: drive that control with `s.run(page => page.tap(selector))`.
- **The drawn cursor is a touch**, shown only while a tap is down and fading after it, because a phone has no pointer. The cursor's travel between taps is invisible, so the `s.wait(800)` between steps reads as a pause between taps. Leave it at 800 ms.
- **Zoom with `{ scale: 1.5 }` and `zoom: { auto: false }`.** Most targets on a phone page are the full width of the page, which a zoom can't fit, so a zoom without a scale lands at `zoom.autoScale` and the take warns. The zoom happens on the phone's screen; the phone stays still.
- **Scroll to the next beat with `s.scrollTo(target, { block: "start" })`** before a wait whose progress shows above the fold. A phone page is a column three or four screens long, and a tap leaves the page scrolled to where it landed.
- A phone take at 3x runs in a fresh browser when the session started at 2x, because a session tab keeps its browser's device scale. Its size, mobile layout and touch are set per tab.

## Chapters

A chapter is a part of the scenario recorded as a take of its own, so a failure records that part again instead of the whole video. One render stitches the chapters.

```
Does a step fail one run in five or more (a third-party service, a slow build)?
├── Yes → give it a chapter of its own, at any length, so a failure records that
│   chapter alone
└── No → how long is the video?
    ├── Under 60 s → one take, no chapters. A re-record costs under a minute, and a
    │   cut inside a short video reads as a glitch.
    └── 60 s or longer → chapters of 10 to 60 s, one per section of the story. A
        failure then costs one chapter. 10 s is the shortest chapter YouTube lists,
        and past 60 s a chapter costs as much to redo as a whole short take.
```

```ts
await s.goto(PROJECTS);                     // outside every chapter: runs before every take, off camera
await s.ready();

await s.chapter("Find the project", async () => { … });       // chapter 1 starts from the code above
await s.chapter("Promote a preview", {
  setup: async () => {                      // off camera, before every take of this chapter
    await s.goto("about:blank");            // leave the page, so the app starts from its first state
    await s.goto(DASHBOARD);
    await s.ready();
  },
}, async () => { … });
await s.chapter("Check the deployment", async () => { … });   // no setup: continues from chapter 2
```

- **A chapter's body is on camera from its first line.** Never call `startRecording()` in a scenario with chapters: inside a body it does nothing, and outside one it fails the take, because only chapters record. `pauseRecording()` and `resumeRecording()` still cut a stretch out.
- **Give every chapter after the first a setup when navigation alone reaches its start.** A chapter with a setup records alone in seconds. One without replays every chapter before it, back to the last one with a setup, at recording pace, before it records.
- **Leave the setup out only when the chapter needs what the chapter before made on camera**: the project it created, the deploy it started. That chapter continues from the one before, so a failure in either records both.
- **A setup reaches the same state whether the chapters before it ran or not.** Go to `about:blank` before the URL, because a goto that only changes the hash keeps the app's state. Reset data an earlier chapter changed on the server through the app's API. The video shows a chapter recorded alone next to chapters from a full run, and two start states show as a jump at the cut.
- **End a setup with `s.ready()` or a `waitFor` of what the body's first step needs.** A wrong start state then fails as "did not reach its start state", naming the setup, instead of failing the first step on camera.
- **Outside the chapters, put only what every take needs**: the login and the first goto. It runs before every take and is never filmed.
- **End every chapter zoomed out, with the spotlight off.** The next chapter starts on the full frame, so a chapter that ends zoomed in jumps at the cut.
- **Give each chapter a unique name, and keep it.** A chapter is recorded again by its name or number. A renamed chapter is a new one: the take drops the old recording and lists the new one as not recorded.

```
Which transition (chapters.transition)?
├── A walkthrough or training video with named sections → "card": a title card with
│   the next chapter's name, 2400 ms
├── One continuous flow, split only so a failure costs less → "cut", the default
└── Chapters that start on another page → "fade": a 500 ms crossfade, softer than a
    cut between unlike pages
```

The transition is a look key, so `screenplay render <take>` changes it without recording again.

### When a chapter fails

The record fails, keeps every chapter that was recorded, and goes on with the next chapter that has a setup. Its error ends with the command that records the rest.

```
What does the error say?
├── Chapter N "…" failed: <step> → fix that step in the scenario, then run the printed
│   command. It records chapter N and every chapter that continues from it.
├── Chapter N "…" did not reach its start state → the setup failed: the app was not where
│   the chapter starts. Fix the setup, then run the printed command.
├── Chapter N "…" was not recorded: it continues from chapter M → nothing in N failed.
│   The printed command records M and N together.
└── Stopped by SIGINT → run the printed `--from N`.
```

- **Run the printed command; never record every chapter again.** It records only what failed into the same take. A plain `record` starts a new take and records every chapter.
- **Never add a setup to a chapter only so it records without the chapter before.** A setup that does not rebuild what that chapter made starts the chapter in another state, and the cut jumps.
- `npx screenplay record demo.ts --chapter 3` (repeatable, a number or a name) records into the newest take of the scenario under `recordings/`; `-o <take>` names another. `--from 3` records chapter 3 and every chapter after it. Over MCP: `screenplay_record {file, chapter: [3], take}` or `{file, from: 3}`.
- Review each chapter as a take: its `steps.jpg` is in `<take>/chapters/<nn>-<name>/`, with tiles numbered chapter.step (`2.3`), and its warnings start with the chapter. The record renders once every chapter it was asked for is recorded. `screenplay render <take>` leaves out a chapter that failed or was never recorded, and warns with the command that records it.

## Logged-in apps

```
How does the app log in?
├── A form the scenario can fill → withExplore(…, { pages: [], setup }) with
│   credentials from environment variables. The session and every exported
│   scenario run the same setup.
└── SSO, 2FA or a captcha → save a real login with `npx screenplay login`
    and point browser.storageState at the file
```

```ts
export default withExplore(defineScenario({ name: "login" }, async () => {}), {
  pages: [],
  setup: async (page) => {           // a Playwright Page
    await page.goto("http://localhost:3000/login");
    await page.fill('input[name="email"]', process.env.DEMO_EMAIL!);
    await page.fill('input[name="password"]', process.env.DEMO_PASSWORD!);
    await page.click('button[type="submit"]');
    await page.waitForURL(/dashboard/);
    await page.evaluate(() => localStorage.setItem("theme", "dark"));   // state the app keeps itself
  },
});
```

- Never write a credential into a scenario file.
- `npx screenplay login --url <app> -o state.json` opens a visible browser, so it needs a display: run it on a laptop. Log in, then press Enter or close the window. An agent can't press Enter, so add `--wait-for-url <regex>` to save once a tab reaches a logged-in URL, and `--timeout <seconds>` to give up instead of waiting forever. Then set `browser: { storageState: "state.json" }`. A relative path is read from the folder screenplay runs in, and a missing file is an error.
- `browser.colorScheme: "dark"` sets only the browser's `prefers-color-scheme`. If the app stores its own theme, set it in `setup`, as above.

## A clean page

`clean` in the config takes off what a viewer shouldn't see and what changes between takes. Edit it with this tree:

```
What does the take show?
├── A framework dev badge, a cookie banner, a focused text field, or a relative date
│   or clock → clean: true. Without it, a dev badge and a banner are in every frame,
│   the caret blinks so two takes never match, and "3 minutes ago" reads differently
│   in each take.
├── Times of records the take itself creates, stamped by the server → clean: { clock: false }.
│   A pinned clock is months from the server's, so "just now" reads "in 6 months".
├── Dates from seed data with fixed timestamps → clean: { clock: "<newest seed time
│   plus 10 minutes>" }, as "2026-03-14T09:30:00" on the page's clock. It then reads
│   "10 minutes ago" in every take.
└── None of these → leave clean out. The default is off, and it changes nothing here.
```

- A take that warns `clean hid a … error overlay` shows a broken page. Never keep it: fix the error the dev server reports, then record again.
- After changing `clean`, stop the session and start it again with the scenario (`--scenario demo.ts`). A running session keeps the `clean` it started with, so its rehearsal would no longer match the take.

## Check the edit

```
Which run?
├── Default → record it. The take reviews itself, and rendering takes seconds.
├── The take creates data that is slow to reset → dry-run first. It paces the page
│   exactly like a recording without capturing, so a pass means the take will pass.
└── Only targets changed → dry-run --fast checks that they resolve. Never treat it
    as proof: it skips waits and types instantly, so a timing problem passes.
```

`npx screenplay dry-run demo.ts` (or `screenplay_dry_run {file}`) writes `recordings/<name>-<time>/dry-run/contact-sheet.jpg`, one screenshot per step. `--scale 0.35` makes a cheaper sheet. The sheet shows the page as captured, with what the scenario redacts hidden: zooms, spotlights, callouts and captions appear only on a recorded take's `output-keyframes.jpg`, so check overlays there. With a session running, a dry run or take uses a tab of the session's browser; `--no-session` launches a fresh one. Set the session's `SCREENPLAY_SESSION_PORT` on the command too, or it won't find the session.

## Recording from code

```ts
import { recordScenario, renderRecording, dryRunScenario } from "screenplay-video";
import scenario from "./demo.js";

const dry = await dryRunScenario(scenario, { outDir: "out/demo-dry" });           // { steps, contactSheet, error, warnings }
const rec = await recordScenario(scenario, { outDir: "out/demo" });               // { outDir, warnings, stepSheet, manifest }
const out = await renderRecording({ recordingDir: rec.outDir, config: { frame: { background: "#0b0b0f" } } });
```

`recordScenario` and `dryRunScenario` take `{ outDir, config, log, session }` (`session: false` launches a fresh browser), and a dry run takes `fast`. `recordScenario` also takes `chapters: { only: [3, "Roll back"], from: 3 }`, which records those chapters into the take in `outDir` and keeps the rest, and returns `chapters`, one entry per chapter recorded with its `stepSheet` and `warnings`. `renderRecording` takes `{ recordingDir, outFile, outputs, config, resetLook, contactSheet, log, onProgress }`, where `outputs` is `[{ preset?, file? }]`, one entry per file. It returns `{ outFile, contactSheet, durationMs, frames, outputs, warnings }`, with `outputs` listing each file's `file`, `format`, `width`, `height`, `fps` and `bytes`. A failed step rejects `recordScenario`, but the take up to it is saved. Plain Node can't import a `.ts` scenario: write the scenario as `.js`, or run the script with a TypeScript loader such as `tsx`. The CLI loads `.ts` itself.

## Reference

`references/scenario-api.md`: every session method and its options, target forms, how waits play in the video, the full config with defaults, and the `record` and `dry-run` flags.
