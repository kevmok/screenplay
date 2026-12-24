# screenplay

Your coding agent records polished demo videos of web apps: a smooth cursor, click ripples, eased zooms and a padded frame, the look Screen Studio made popular. It renders headless, so it runs on a Linux server as well as a Mac.

![In a deploy dashboard, a preview branch is promoted to production: the camera zooms onto the confirm dialog, the 20 second build plays as a time-lapse, and the camera settles on the live deployment, inside a macOS window on a blue gradient](docs/media/hero.gif)

<sub>Recorded by screenplay from [`examples/hero.ts`](examples/hero.ts). [Watch it in 1080p](docs/media/hero.mp4).</sub>

```bash
npx skills add kevmok/screenplay                          # teach your agent to use it
claude mcp add screenplay -- npx -y screenplay-video mcp  # optional: the faster MCP server
```

An agent driving a browser live makes a jumpy video, because every pause while the model thinks ends up on camera. screenplay splits the job in two. The agent rehearses in a live browser, and the rehearsal becomes a script. The script then replays on its own clock, so the video never waits on the model. The cursor, zoom and frame are drawn afterwards, which means you can restyle a take without recording it again.

## What you get

Every clip on this page is a real take of the demo app in [`examples/demo-app`](examples/demo-app), recorded by screenplay from the scenario named under it. [Run them yourself](#run-the-examples).

**Spotlight, captions and title cards.** An intro card, then a spotlight that moves from the live URL to the build results to the preview list, with a caption for each, then an outro card. All of it is drawn after the take; the page is never touched. [`examples/spotlight.ts`](examples/spotlight.ts)

![A title card fades into the dashboard, which dims everything but the live URL, then the build results, then the preview deployments, with a caption above each](docs/media/spotlight.gif)

**Slow steps, shortened.** The same 20 second build twice in one take: first sped up 8x with `s.lapse(8, …)`, then cut down with `s.trim(…)`. A wait you don't wrap plays in real time. [`examples/long-wait.ts`](examples/long-wait.ts)

![A build's progress bar sweeps to done as a time-lapse, then a second build jumps straight to done](docs/media/long-wait.gif)

**One take, three looks.** The raw frames are kept, so `screenplay render` can style a take again without recording it. Here it plays as recorded, in a dark macOS window on orange with an extra-large cursor, and as a 1080x1920 vertical cut that follows the cursor. [`examples/restyle.ts`](examples/restyle.ts)

![The same take playing three times at once: on a purple gradient, in a dark macOS window on orange, and cropped to a vertical frame](docs/media/restyle.gif)

**Secrets hidden, labels on top.** A project's environment variables, with its API key and an email blurred from the first frame and still blurred as the camera zooms in, then two callouts: a box round the hidden key and an arrow to the button that adds one. The labels sit where they cover the least of the dialog. All of it is drawn after the take. [`examples/secrets.ts`](examples/secrets.ts)

![A dialog of environment variables with the API key's value and an email blurred; the camera zooms in on it, a box with the label "Blurred in every frame" goes round the blurred key, and an arrow labelled "One per environment" points at the Add variable button](docs/media/secrets.gif)

**On a phone.** The hero's story recorded at a phone's size with `--viewport phone`, so the demo app lays itself out for a phone, and drawn on a phone's screen. Taps show as touches, and the zoom happens on the screen while the phone stays still. [`examples/phone.ts`](examples/phone.ts)

<img src="docs/media/phone.gif" width="320" alt="On a phone, the dashboard project opens, a preview is promoted to production from a dialog, the build runs as a time-lapse, and the camera zooms on the live deployment inside the phone's screen">

**What the agent sees.** Every `screenplay do` step prints the page as a numbered list and saves a screenshot with the same numbers drawn on it. The agent acts by number.

![The dashboard behind a dialog asking to promote dark-mode to production, with a numbered box around each control in the dialog and dashed boxes around what it covers](docs/media/view.jpg)

**How a take checks itself.** `screenplay record` writes `steps.jpg`, one labelled frame per step, and a keyframe sheet of the finished video, so the agent can review the take without watching it. These two come from the hero take.

| `steps.jpg`                                                                                                                                       | Keyframe sheet                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| ![One frame per step of the hero take, each labelled with the step, such as click role=button name="Promote to production"](docs/media/steps.jpg) | ![Frames sampled across the finished hero video](docs/media/keyframes.jpg) |

## Get started

```bash
npx skills add kevmok/screenplay
```

Then ask your agent for a video:

> Record a 20 second demo of promoting a preview deployment to production on localhost:3000. Speed up the build, and zoom in on the live URL once it's deployed.

That installs four skills. The first three each work on its own, so you can install only the ones you want (`npx skills add kevmok/screenplay --skill screenplay`):

| Skill                  | What it teaches the agent                                                                                                                                                                                                          |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `screenplay`           | The whole job: install and set up, choose the MCP server or the CLI, rehearse the path with code-mode scripts, export it as a scenario, record the take and review it. Start here.                                                 |
| `screenplay-scenarios` | Edit an exported scenario or write one by hand: pacing, waits, zooms, spotlights, callouts, captions, redaction, a clean page, phone takes, chapters, logins, dry runs, the SDK and every config key.                              |
| `screenplay-look`      | Restyle and re-export a take without recording it again: background, window, device frame, cursor, cards, music, voiceover, GIFs, WebPs, subtitles, presets, size limits, drafts, and fixes to its zooms, captions and spotlights. |
| `demo-video`           | A plan-to-publish workflow built on the other three: a `videos/` workspace with one folder per video, then ideas, a plan and script, prep and sign-in, takes, review, an edit in Hyperframes, a voiceover, and publishing.         |

`demo-video` needs the other three installed beside it, because it follows them for every take. Its Chrome sign-in and privacy check run on macOS only. `npx skills add kevmok/screenplay` installs all four; to add it to the three later, run `npx skills add kevmok/screenplay --skill demo-video`.

It works with Claude Code, Codex, Cursor and the other agents the [skills CLI](https://skills.sh) supports.

### The MCP server

Agents can drive screenplay through its CLI, but the MCP server is faster. It is code first: the agent drives the page, reads it and cleans up the journal with one `screenplay_run` script per turn, and each reply ends with the numbered view and its screenshot.

```bash
claude mcp add screenplay -- npx -y screenplay-video mcp
codex mcp add screenplay -- npx -y screenplay-video mcp
```

Other clients take `{"command": "npx", "args": ["-y", "screenplay-video", "mcp"]}`. The MCP server and the CLI share one browser, so an agent can switch between them mid-task.

`screenplay mcp` lists five tools:

| Tool                                                              | What it does                                                                                                                                                                                                                              |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `screenplay_run {code, timeout, screenshot}`                      | Runs a script against `s` (each `await s.click(...)` is one journaled step), `journal` (entries, drop, keep, setup, clear, export) and `state` (plain data kept between runs). With no code, it only shows the page.                      |
| `screenplay_record {file, render, presets, chapter, from, draft}` | Records, renders and reviews a take. `presets` adds one file per preset, such as a README GIF. `chapter` and `from` record only some [chapters](#chapters) and keep the others. `draft` renders a quick `draft.mp4` instead of the video. |
| `screenplay_dry_run {file, fast, scale}`                          | Runs a scenario at recording pace without capturing. Only worth it when a take creates data that is slow to reset.                                                                                                                        |
| `screenplay_start {scenario, url, headed, viewport}`              | Starts the session with a login, a start URL, a visible window or a browser size. Optional.                                                                                                                                               |
| `screenplay_stop`                                                 | Closes the session and clears `state`.                                                                                                                                                                                                    |

<details>
<summary>What a script's reply holds, and plain tools for hosts that run code mode</summary>

A script's reply lists each step and what it changed, what the script printed and returned, and the page at the end. The same reply comes in fields too (`structuredContent`). A script that names a method `s` or `journal` does not have, such as `s.clik`, is refused before any step runs, with the name it likely meant. The reply is cut at about 24,000 characters, so filter in the script:

```ts
const row = await s.find("row", /failed/i);
await s.click(await s.find("button", "Retry", { within: row }));
await s.waitFor("passed on retry");
const slip = (await journal.entries()).filter((e) => e.code.includes("Settings"));
await journal.drop(slip.map((e) => e.id));
return journal.export("demo.ts");
```

A host that runs code mode itself (it writes code that calls MCP tools) should get plain tools instead: `screenplay mcp --tools all` also lists `screenplay_do`, `screenplay_look`, `screenplay_mark`, `screenplay_journal` and `screenplay_export`, one call per step.

</details>

## Doing it yourself

Everything the agent does, you can do yourself from a terminal.

```bash
npm i -D screenplay-video
npx screenplay setup
```

`setup` downloads Chromium once, about 550 MB on disk on a Mac. Then it checks Node, ffmpeg and the native renderer, and starts a headless browser to prove everything works. If a Linux server is missing Chromium's system libraries, `npx screenplay setup --with-deps` installs them with sudo.

### Rehearse

The first command opens the browser. Every command prints what's on screen, numbered, grouped by region, with what each element does. This is the demo app:

```
$ npx screenplay do goto http://harbor.localhost:4383/#/p/dashboard
Starting a browser session…
✓ #1 await s.goto("http://harbor.localhost:4383/#/p/dashboard");
url: blank -> /#/p/dashboard
/#/p/dashboard  "Harbor"
alert: "Ready. Deployed in 26.8s"
header
  1 link "Acme Inc" → /#/
  2 link "Projects" → /#/
  3 searchbox "Search projects"
sidebar
  4 button "Switch team"
main
  5 heading "dashboard"
  6 button "Visit"
  7 button "Redeploy"
  8 button "Project settings" [collapsed] (opens menu)
  9 heading "Production"
  10 link "dashboard-acme.harbor.app" → /#/p/dashboard
  11 status "Ready. Deployed in 26.8s"
  12 heading "Build results"
  13 heading "Preview deployments"
  14 button "Promote dark-mode"
  15 button "Promote chart-tooltips"
nav "Main"
  16 link "Projects" [current] → /#/
  17 link "Deployments" → /#/deployments
  18 link "Domains" → /#/domains
  19 link "Usage" → /#/usage
view: /tmp/screenplay-view-9222/001-step1.jpg (the 1920x1080 page, scaled down)
```

The `view:` file is a screenshot with the same numbers drawn on it, like the one [above](#what-you-get). Act by number. A step that opens a dialog lists what is inside it:

```
$ npx screenplay do click 14
✓ #2 await s.click({ role: "button", name: "Promote dark-mode" });
  matched 14 button "Promote dark-mode"
/#/p/dashboard  "Harbor"
dialog open: "Promote dark-mode to production?". What is behind it is left out (23 elements).
alert: "Ready. Deployed in 26.8s"
dialog "Promote dark-mode to production?"
  1 heading "Promote dark-mode to production?"
  2 button "Cancel"
  3 button "Promote to production"
view: /tmp/screenplay-view-9222/002-step2.jpg (the 1920x1080 page, scaled down)
```

After a new page or dialog, each step prints only what changed. `+` marks new elements, `-` removed ones, and `~` changed state. Alerts and page errors show up too:

```
$ npx screenplay do click "promote to production"
✓ #3 await s.click({ role: "button", name: "Promote to production" });
  matched button "Promote to production" at 1083,601
dialog closed: "Promote dark-mode to production?"
…
+ 6 button "Visit" (disabled)
+ 7 button "Redeploy" (disabled)
+ 11 status "Install…"
+ 14 button "Promote chart-tooltips" (disabled)
- heading "Promote dark-mode to production?"
- button "Cancel"
- button "Promote to production"
- dialog "Promote dark-mode to production?"
alert: "Install…"
the page was still changing after 5s; `screenplay look` again, or `screenplay do wait-for <text>`
```

screenplay reads each element's purpose from the page's markup. It never clicks anything to find out what it does, because a Delete button clicked just to see what it does would really delete.

You can also name targets in plain words (`click "promote to production"`), as `role:name` (`button:Create`), with `text=…` or `css=…`, or as a point (`640,360`).

Besides `click`, `type` and `press`, a rehearsal has `dblclick`, `drag <from> <to>`, `select <target> <option>` and `upload <target> <file>`. `select` sets a native `<select>` directly and opens a list the app draws with a click, so the viewer sees it. `upload` takes the file input, its label or dropzone, or a button that opens a file chooser. A slow step is wrapped where it happens, with `do lapse 8`, the steps, and `do end`, and the export writes the same `s.lapse(8, async () => { … })` around them.

### Several steps at once

Once the next few targets are known, an agent sends them as one script: `npx screenplay run script.ts`, or `screenplay_run` over MCP. A CLI script has `journal` too; its `state` starts empty on every run. Each `s` call is the same journaled step as `do`, so one call replaces a model turn per step. `s.find`, `s.findAll` and `s.look` return the page's elements as data, so a script can pick its own targets:

```ts
for (const row of await s.findAll("row", /failed/i)) {
  await s.click(await s.find("button", "Retry", { within: row }));
  await s.waitFor(`${row.name.split(" ").slice(0, 2).join(" ")} passed`);
}
```

A found element is journaled by role and name, never by number, so the export reads like any other.

### Mark, export, record

```bash
npx screenplay mark start                # the video starts here; anything earlier was looking around
npx screenplay do zoom 8                 # a camera move, nothing on the page changes
npx screenplay session export demo.ts    # replays the path to prove it, then writes the scenario
npx screenplay record demo.ts            # recordings/demo-<time>/output.mp4, plus a review of the take
```

Steps that bring the page back to an earlier state, like opening a menu and closing it again, are dropped from the export automatically. `npx screenplay journal` shows where every step landed and lets you keep or drop any of them. `npx screenplay mark setup` marks unrecorded setup that brings the app to where the video starts.

Every take reviews itself. Next to the video, `record` writes `steps.jpg`, one labelled frame per step, and a keyframe sheet of the finished video. Its result lists warnings in plain text: a zoom that could not fit, typing that went nowhere, a loading spinner (and whether the video speeds it up) or a failed request on camera, a long stretch where nothing moves. Rendering takes seconds, so recording again is the quickest fix. `npx screenplay dry-run` paces the page like a recording without capturing it. It is only worth it when a take creates data that is slow to reset.

<details>
<summary>Which browser <code>record</code> uses</summary>

With a session running, `record` and `dry-run` use a new tab of the session's browser: the same login and warm cache the rehearsal had, and no browser to start. The tab gets the scenario's own viewport. A scenario whose browser settings differ from the session's gets a fresh browser, and the log says why. That covers device scale, locale, timezone, colour scheme, a different Chromium or Chromium args, a visible window, and a profile or storage state of its own. `--no-session` always launches a fresh one.

</details>

## Scenarios

The export is a plain TypeScript file, and you can edit it by hand. This is the hero clip's scenario, [`examples/hero.ts`](examples/hero.ts), without its pauses. The zooms and the time-lapse were added by hand after the export:

```ts
import { defineScenario } from "screenplay-video";

export default defineScenario(
  {
    name: "hero",
    viewport: { width: 1280, height: 720, deviceScaleFactor: 2 },
    frame: {
      window: "macos",
      padding: 56,
      background: "linear-gradient(135deg, #161d45 0%, #3b3fc4 100%)",
    },
    zoom: { auto: false },
  },
  async (s) => {
    await s.goto("http://harbor.localhost:4383/#/p/dashboard");
    await s.ready();

    await s.startRecording();
    await s.click({ role: "button", name: "Promote dark-mode" });
    await s.zoom({ role: "dialog", name: "Promote dark-mode to production?" });
    await s.click({ role: "button", name: "Promote to production" });
    await s.zoomOut();
    await s.lapse(8, () => s.waitFor({ text: "Deployed in", exact: false }, { timeout: 60000 }));
    await s.zoom({ role: "group", name: "Production status" });
    await s.wait(2200);
    await s.stopRecording();
  },
);
```

Anything before `startRecording()` stays out of the video. Targets name what an element is, `{ role, name }`, rather than where it sits in the DOM, so a scenario keeps working through markup changes. Re-exporting into the same file replaces only the steps between the `// screenplay:steps-begin` and `// screenplay:steps-end` markers, so your config, helpers and edits around them are kept.

The full API, with every method, option and config key, is in [`skills/screenplay-scenarios/references/scenario-api.md`](skills/screenplay-scenarios/references/scenario-api.md).

### Camera and overlays

Zooms, spotlights, callouts and captions are drawn after the take, so the page is never touched:

```ts
await s.zoom({ role: "status", name: /Deployed/ }); // a camera move onto what it draws
await s.zoomOut();
await s.spotlight({ role: "region", name: "Build results" }); // dims everything else until spotlightOff()
await s.callout({ role: "cell", name: "$1,240" }, "Your balance"); // a label with an arrow, until calloutOff()
await s.caption("Deploys in seconds"); // a line over the video, for as long as it takes to read
await s.sound("chime.wav"); // a cue at this moment
```

A spotlight or a callout follows its element as the page scrolls, and a second spotlight glides to its new target. Several callouts can be on at once, and `{ style: "box" }` draws round the element instead. A label goes where it covers the least of the page: the named elements the take's layout log has, and how busy the frame is under it, for text the log doesn't name. It keeps that side while it fits, so it doesn't jump as the page scrolls, and it stays off the other labels, the caption and the key pill. `{ side: "left" }` puts it on one side. `callouts: false` in the look renders the video without them, for labels you add in your own editor; `callouts: {}` brings them back. Clicks and typing get an automatic zoom unless `zoom: { auto: false }`.

### Slow steps and spinners

Waits play in real time by default, because a 20 second deploy is part of the story. `s.lapse(8, () => …)` shows a wait as an 8x time-lapse, and `s.trim(() => …)` cuts it short. A cut never lands in the middle of a zoom, and a time-lapse plays zooms at normal speed. A rehearsal writes the same wrappers: `do lapse 8`, the steps, then `do end`.

A loading spinner speeds up on its own. While a take records, the page notes every moment a spinner, a skeleton, an `aria-busy` element or an unfinished progress bar is on screen, and the render plays each stretch of 1 s or more 4x faster, easing in and out so it never jumps. A wait wrapped in `s.lapse`, `s.trim` or `s.keep` keeps its own edit. `--config '{"loading":false}'` plays spinners in real time, and `loading: { speed, minDuration, ramp }` tunes them.

### Logged-in apps

Put the login in a scenario's `explore.setup`:

```ts
import { defineScenario, withExplore } from "screenplay-video";

export default withExplore(
  defineScenario({ name: "login" }, async () => {}),
  {
    pages: [],
    setup: async (page) => {
      await page.goto("http://localhost:3000/login");
      await page.fill('input[name="email"]', process.env.DEMO_EMAIL!);
      await page.fill('input[name="password"]', process.env.DEMO_PASSWORD!);
      await page.click('button[type="submit"]');
      await page.waitForURL(/dashboard/);
    },
  },
);
```

Start the rehearsal with it: `npx screenplay do goto http://localhost:3000 --scenario login.ts`. The session logs in once, and scenarios exported from it run the same login before they record. Stopping the session keeps its cookies, session cookies included, so the next session on the same profile is still logged in.

<details>
<summary>Saving a real login with <code>screenplay login</code></summary>

`npx screenplay login --url https://app.example.com -o state.json` saves a real login from a visible browser instead, so it needs a display. Log in, then press Enter or close the window (with `--profile`, only Enter works). Scripts and agents can't press Enter: add `--wait-for-url /dashboard` to save once a tab reaches a URL matching that regular expression, and `--timeout 600` to give up after 600 seconds. Point `browser.storageState` at the file.

The session, `record` and `dry-run` load the file before any setup runs, so a scenario can log in with the file alone. A relative path is read from the folder you run screenplay in. With `--profile`, the file replaces the profile's cookies, and the storage of each site in the file.

</details>

### Hide private data

A logged-in app shows real customer names and figures. Name what to hide in the scenario's config, and the take hides it for its whole length:

```ts
defineScenario({ name: "billing", redact: [".customer-name", ".amount"] }, async (s) => {
  await s.goto("https://app.example.com/billing");
  await s.redact(".pnl"); // from here on
  await s.unredact(".pnl"); // shown again
});
```

A CSS selector, with or without `css=`, covers every element it matches, including ones that appear later, from their first frame: the page measures them on every frame, so a scroll never slides one out from under its blur. A Playwright selector the page can't match on its own, such as `xpath=` or a `>>` chain, fails the step. A `{ text }` or `{ role, name }` target works too, but it writes what it hides into the scenario file. Inside an iframe, redact the iframe itself.

The blur is drawn with the page under the camera, so a zoom magnifies the smear, never the text. It is in the video, the GIF, the keyframe sheet, `steps.jpg`, `screenplay frame` images, dry-run screenshots and the session's views. The take folder is not redacted: its raw `frames/` and its `layout.jsonl`, which names the elements on screen, still show what was hidden. Share the video, never the take folder; `record` says so when it saves a take with redactions.

`redact: { style: "pixelate" }` or `"solid"` changes the look, and `amount` the strength. A take recorded without the redaction it needed gets boxes at render time, read off `npx screenplay frame <take> --at 3`: `"redact": { "boxes": [{ "box": { "x": 40, "y": 210, "width": 180, "height": 24 }, "from": 2, "until": 9 }] }`.

### A clean page

A real app shows things a viewer shouldn't see, and things that change from take to take: a framework's dev badge, a cookie banner, a blinking caret, "Updated 3 minutes ago". `clean: true` takes them off before the page's own code runs, so the first frame is already clean:

```ts
export default defineScenario({ name: "deploys", clean: true }, async (s) => {
  /* … */
});
```

- **Dev tools.** The badges, toolbars and error overlays of Next.js, Vite (and the frameworks built on it), Astro, Nuxt DevTools, Vue DevTools, the Svelte inspector and the TanStack devtools are hidden by the element names their frameworks give them, so nothing the app owns is touched. A hidden error overlay still warns, because the page behind it is broken.
- **Cookie banners.** OneTrust, Cookiebot, Didomi, Usercentrics and Klaro are told no through their own APIs, so the banner stays away; Osano's dialog is closed. These, TrustArc, Quantcast, CookieYes and Termly are hidden by their own ids until then.
- **Caret.** It stays on without blinking, so frames of a focused field match from take to take.
- **Clock.** The page's clock starts at 2026-06-09 09:30 and runs on, so timers and animations still work. `clock: "2026-03-14T09:30:00"` starts it at another moment, and `clean: { clock: false }` leaves it alone, for a take that shows times the server stamps.

`record`, `dry-run` and a session started with the scenario all get the same clean page, so a rehearsal waits for the text the take will show. It is off by default.

### Phones and tablets

Record at a phone's size, and the app lays itself out for a phone:

```ts
import { defineScenario, viewports } from "screenplay-video";

export default defineScenario(
  {
    name: "phone",
    viewport: viewports.phone,
    output: { width: 1080, height: 1920 },
    frame: { device: "phone" },
  },
  async (s) => {
    /* … */
  },
);
```

`viewports.phone` is 390x844 at 3x with a mobile layout and touch, and `viewports.tablet` 820x1180 at 2x; `record --viewport phone` does the same. `frame.device` draws the page on a phone's or tablet's screen, with a status bar, a camera cutout and a home indicator, and `{ color: "light" }` gives a silver body. Taps show as touches, and zooms happen on the screen while the phone stays still. [`examples/phone.ts`](examples/phone.ts) is the clip above.

### Chapters

A five minute take that fails at minute four is recorded again from the start. Split it into chapters, and each is a take of its own:

```ts
await s.goto(DASHBOARD); // outside the chapters: runs before every take, off camera
await s.ready();

await s.chapter("Find the project", async () => {
  await s.click({ role: "link", name: /^dashboard/ });
});
await s.chapter(
  "Promote a preview",
  {
    setup: async () => {
      await s.goto(DASHBOARD);
      await s.ready();
    },
  },
  async () => {
    await s.click({ role: "button", name: "Promote dark-mode" });
    // …
  },
);
```

A chapter's body is on camera from its first line. Its `setup` runs off camera before it, every time, so a chapter recorded alone matches a full run. A chapter without a setup starts where the one before it ended.

When a chapter fails, the others are kept and the error prints the command that records it again: `npx screenplay record demo.ts --chapter 3` records only chapter 3 into the newest take, and `--from 3` records it and every chapter after. One render stitches the chapters with a cut, a title card (`chapters: { transition: "card" }`) or a crossfade (`"fade"`). [`examples/chapters.ts`](examples/chapters.ts) is a take in four chapters.

### Electron apps

screenplay records Electron apps, such as VS Code, the way it records a page, and you keep working while it does. It launches the app's own binary with its windows kept off screen: the app never becomes the active app, never takes focus, and nothing it does reaches your screen.

```ts
export default defineScenario(
  {
    name: "vscode-palette",
    app: {
      path: "/Applications/Visual Studio Code.app", // or "C:\\…\\Code.exe", or { mac, windows }
      args: ["--extensions-dir={profile}/extensions", "--disable-workspace-trust", "./demo"],
      window: "workbench",
    },
    viewport: { width: 1280, height: 800, deviceScaleFactor: 2 },
  },
  async (s) => {
    await s.waitFor(".monaco-editor .view-lines");
    await s.startRecording();
    await s.click(".monaco-editor .view-lines", { button: "right" });
    await s.menu("Command Palette..."); // the editor's native context menu
    await s.press("Escape");
    await s.menu("Go > Go to File..."); // the app's menu bar
    await s.stopRecording();
  },
);
```

To rehearse one, `npx screenplay session start --app <path> --app-arg <folder>` (or `screenplay_start {app, appArgs}`), then the usual `do`, `run`, `look` and export. `do right-click` lists the menu it opened, since nothing shows, and `do menu "File > Save"` picks from it, or from the app's menu bar. Apps such as VS Code on Windows draw menus in their own page: `s.menu()` also drives those ARIA context menus and menu bars, and their labels are recorded with `renderer: true` on `menuOpen`. Their captured pixels appear directly in the video. A qualified menu-bar path closes an open renderer context menu first. The export writes a scenario with `app` in its config.

- **What is kept off screen.** On macOS the app may never activate, so AppKit refuses every attempt, its own included. Every window is created hidden and invisible whatever its options ask for, and keeps painting, so the take records it from Chromium's screencast at the viewport's size and scale. Whatever would show, raise or focus a window, open a dialog, a notification or a link in your browser, take a global shortcut, relaunch the app or check for updates is stopped, from the app or from its pages, and the take lists what the app tried. Its pages are refused, as if you had said no, what would reach your screen by itself: notifications, full screen, pointer and keyboard lock, the camera and microphone, screen capture, location, links that open another app, file and save dialogs, printing and the eye dropper. A window that shows anyway is hidden again within 50 ms and fails the take. An app whose window options screenplay can't see before Electron reads them (options that set every one it watches, or have no prototype) is ended before that window shows, and refused.
- **Native menus are drawn in the video.** A context menu is never on screen, so screenplay records its items, moves the cursor to the one picked, and the compositor draws the menu with the row under the cursor lit. A pick from the app's menu bar shows as a label, "Go › Go to File...".
- **Which apps.** screenplay needs Electron's `EnableNodeCliInspectArguments` fuse on, because its hook goes into the app's main process through `--inspect-brk`, before any of the app's code runs. VS Code, Cursor and Beekeeper Studio leave it on; T3 Code, Discord and Grok Bot turn it off. `npx screenplay doctor --app <path>` reads it, with the app's Electron version, from the binary without launching anything, and an app with it off is refused before it starts. For an app you build, leave the fuse on (electron-builder's `electronFuses`, or `@electron/fuses`).
- **Profiles and signing in.** Each take, and each session, launches its own copy with a new empty profile in a temp folder, deleted after the run, so your own running copy never hears from it and every take starts from the same state. A new profile is signed out: to record signed in, sign in once in a profile folder of its own (`code --user-data-dir <folder>`), and give it as `app.profile`. Every take copies it and deletes the copy.
- **`screenplay setup --app <path>`** checks the app, ffmpeg and the renderer, and downloads no Chromium: the app has its own.

### Native desktop apps (macOS and Windows)

screenplay also records native macOS and Windows apps while you keep working, using the `screenplay-native` helper (installed automatically as an optional `@screenplay-video/native-*` platform package). It sees and acts on an open window through the OS accessibility API (macOS AX / Windows UI Automation) without moving your real pointer, typing on your real keyboard, or raising the window, and captures frames directly via ScreenCaptureKit or Windows.Graphics.Capture.

```ts
export default defineScenario(
  {
    name: "native-notes",
    app: {
      bundleId: "com.apple.TextEdit", // macOS bundleId, or name / path: { mac, windows }
      name: { mac: "TextEdit", windows: "notepad" },
      window: "Untitled",
    },
    frame: { window: "native" }, // default for native takes: keeps the real title bar
  },
  async (s) => {
    await s.startRecording();
    await s.type({ role: "textbox", name: "Text" }, "Launch plan");
    await s.selectAll({ role: "textbox", name: "Text" });
    await s.click({ id: "apply" }); // AXIdentifier (macOS) or AutomationId (Windows)
    await s.setRange({ id: "volume" }, 75);
    await s.menu(["File", "Save"]);
    await s.stopRecording();
  },
);
```

- **Open the app first.** Native background mode never launches an app over your desktop; open the app beforehand (it can stay covered behind your other windows, just not minimized) and keep the window still during the take.
- **Rehearsal, CLI and MCP:** `npx screenplay session start --app TextEdit` (or `--app com.apple.TextEdit`, `--app /System/Applications/Calculator.app`, or `screenplay_start { app: "TextEdit" }`), then `look`, `do`, `run` and `export`. Targets use `{ id }` (AXIdentifier / AutomationId) or `{ role, name }`. Extra verbs `s.setValue`, `s.selectAll`, `s.setRange`, `s.increment` and `s.decrement` (and `do set-value`, `select-all`, `set-range`, `increment`, `decrement`) work in background mode without real input.
- **Permissions and `doctor`:** macOS needs Accessibility and Screen Recording granted to the app that runs screenplay (Terminal, VS Code, T3 Code, Claude). `npx screenplay doctor` (and `screenplay setup --app <app>`) checks the helper binary, both permissions, and names the exact host app that holds them. Windows needs no prompts.
- **Background-safe by default:** Hover, pointer drag, right-click context menus, and raw keyboard shortcuts fail cleanly with `no_safe_route` instead of stealing focus or moving your cursor. On macOS, setting `app.cua: true` (or `--cua`) opts into Cua Driver routes for menu commands an app disables while in the background.

## The look

Capture and output are configured separately. The default captures a 1920x1080 browser at 2x, so zooms stay sharp, and renders a 1080p, 60 fps MP4. For 4K, raise `output` to 3840x2160 and capture at `deviceScaleFactor: 3`.

```ts
defineScenario(
  {
    name: "demo",
    frame: {
      padding: 96,
      background: "linear-gradient(135deg, #1e1b4b, #be185d)",
      borderRadius: 16,
      window: "macos",
    },
    cursor: { size: "large", clickRipple: true },
    zoom: { auto: true, autoScale: 1.6 },
    keys: { mode: "shortcuts" },
    cards: {
      intro: { title: "Acme", subtitle: "Deploys in seconds" },
      outro: { title: "Try it at acme.dev" },
    },
    audio: { music: "bed.mp3" },
    output: { width: 1920, height: 1080, fps: 60 },
  },
  async (s) => {
    /* … */
  },
);
```

`frame.window` draws the page in a browser window with its address in the bar (`"macos"` or `"minimal"`, `{ dark: true }` for a dark bar). Fast zooms and cursor moves blur the way a camera's shutter would; `output.motionBlur` tunes or turns that off. Overlays use Inter, which ships with the package.

### Your brand

`theme` draws every overlay in your brand: callouts, captions, key pills, title cards and the window bar's address.

```ts
theme: {
  font: "brand/Acme-Sans.woff2",  // a .ttf, .otf, .woff or .woff2 file
  accent: "#2563eb",              // the callout's arrow or box
  surface: "#fdf6e3",             // behind a label's text
  text: "#1c1917",                // the label's text
  radius: 8,                      // a label's corners, px at 1080p
}
```

Every key is optional. Left out, an overlay keeps its own look: Inter, an amber callout, white text on dark glass and round ends. An overlay's own setting wins, so `callouts.color` beats `accent`. Title cards take the font but keep white text, because they sit on `frame.background`.

A relative `font` in a scenario's config is found from the scenario's folder, and in `--config` from the folder you run screenplay in. The take saves the absolute path, so a later `render` from anywhere finds the file. The render checks the file before it draws a frame: it fails, naming `theme.font` and the path, if the file is missing, isn't a font, or lacks a letter or digit the overlays show. A symbol it lacks, such as `⌘`, comes from Inter, with a warning. A file with one weight draws every overlay in that weight, never a faked bold. A variable font draws captions, callouts and keys at 600, titles at 700, and subtitles and the address at 500. Label text that is hard to read on its surface adds a warning to the render.

### Restyle a take

A take keeps its raw frames, so `npx screenplay render recordings/demo-<time>` renders it again with a different background, cursor, size, window, cards or music. Nothing is recorded again. The restyle clip above is three renders of one take:

```bash
npx screenplay render recordings/restyle-<time> --reset-look --config '{"frame":{"window":{"style":"macos","dark":true},"background":"linear-gradient(135deg, #fde68a, #f97316)"},"cursor":{"size":"xl"}}'
npx screenplay render recordings/restyle-<time> --reset-look --width 1080 --height 1920 --config '{"frame":{"fit":"fill"}}'
```

The take remembers the look of its latest render, so a later `render` without flags keeps it. `--reset-look` goes back to the look it was recorded with.

To try a look, render a draft first — or on macOS Apple Silicon, open the take directly in the native Metal preview (`npx screenplay preview recordings/demo-<time>`), which scrubs in real time, adjusts look presets/padding/radius/motion blur, saves changes straight back to `manifest.json`, and exports MP4s via VideoToolbox. `--draft` writes `draft.mp4` and its keyframe sheet at half the video's size, at most 30 fps and without motion blur, in a fraction of the time. A draft never writes over the take's video and never saves the look, so render once more without `--draft` to keep the look you chose.

```bash
npx screenplay render recordings/demo-<time> --draft --config '{"frame":{"padding":40,"background":"#0f172a"}}'
```

### Fix a zoom, caption, spotlight or callout

A take logs where each named element was after every step (`layout.jsonl`), so a zoom, caption, spotlight or callout in the wrong place needs no new take. Every render lists them, numbered and timed, and the look's `edits` change them:

```bash
npx screenplay frame recordings/demo-<time> --at 4.5     # the page at 4.5 s, with a grid and the named elements on screen
npx screenplay render recordings/demo-<time> --config '{"edits":[
  {"zoom":2,"remove":true},
  {"zoom":{"role":"group","name":"Live deployment"},"step":3,"hold":2},
  {"caption":1,"text":"Every branch gets a preview"},
  {"spotlight":2,"box":{"role":"region","name":"Previews"}},
  {"callout":1,"text":"Your balance","side":"bottom"},
  {"callout":{"role":"button","name":"Redeploy"},"text":"Ship it again","step":4,"hold":2,"style":"box"}]}'
```

A zoom onto a named element is framed as `s.zoom()` would frame it, and a spotlight or callout follows its element as it moves. A callout edit also takes `text`, `style` and `side`, and `screenplay frame` lists the callouts on screen at that moment. An edit starts at a step (`"step": 3`) or a time (`"at": 4.2`), and lasts `hold` seconds or `until` a time.

### Voiceover

A voiceover is opt-in and local. `render --voiceover` speaks every caption, and every `s.say("…")` line (narration with no caption on screen), with macOS `say` or with a text-to-speech command you name, such as [Piper](https://github.com/rhasspy/piper) or espeak-ng. No text or audio leaves your machine: there is no cloud voice, no API key and no download.

```bash
npx screenplay render recordings/demo-<time> --voiceover --voice Samantha
npx screenplay render recordings/demo-<time> -c '{"voiceover":{"command":"piper --model ~/voices/en_US-amy-medium.onnx --output_file {out}"}}'
```

Each line starts when its caption comes up. When a line needs longer than the take leaves before the next line or action, the video holds still on that frame until it is done, so nothing is cut off or talked over and no take is recorded again. The music ducks under speech, and the clips are cached in the take's `voiceover/` folder. A command runs without a shell: `{out}` is the file it writes, and the line goes to its stdin, or as one argument where it says `{text}`.

Every look key, with its default, is in [`skills/screenplay-look/references/look-config.md`](skills/screenplay-look/references/look-config.md).

## Share it

One render writes every file a launch needs. Each `-o` is one more file, its extension picks the format (`.mp4`, `.webm`, `.gif`, `.webp`), and each `--preset` adds a file shaped for where it goes. Files that draw the same frames, like an MP4 and a WebM of one look, are drawn once:

```bash
npx screenplay render recordings/demo-<time> -o demo.mp4 --preset webp --preset vertical --preset github
```

| Preset      | Makes                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------ |
| `readme`    | A GIF for a README, issue or pull request, under GitHub's 10 MB image limit                |
| `webp`      | An animated WebP for the same places, under 10 MB, about a third of the GIF's size         |
| `github`    | A 1920x1080, 30 fps MP4 under 10 MB, to attach to an issue or pull request                 |
| `landscape` | 16:9 at 1920x1080 with the whole page in frame                                             |
| `vertical`  | 9:16 at 1080x1920, cropped to follow the action, for Shorts, Reels and TikTok              |
| `square`    | 1:1 at 1080x1080, cropped the same way                                                     |
| `portrait`  | 4:5 at 1080x1350, for Instagram and LinkedIn feeds                                         |
| `phone`     | 9:16 at 1080x1920 with the page on a phone's screen, for a take recorded at a phone's size |

A preset shapes only its own file and is never saved as the take's look. `record` takes `--preset` too, and a scenario's `outputs: [{ preset: "readme", file: "docs/media/demo.gif" }]` makes every take write those files.

- **GIF and WebP.** Both are 960 px at 20 fps by default. A GIF uses one palette for the whole take, so flat UI colours hold still; a WebP is about a third of its bytes and sharper: the 10.6 s hero take is a 5.2 MB GIF and a 1.5 MB WebP. GitHub shows both inline; Safari animates a WebP from version 16. With [gifski](https://gif.ski) installed, `output.gif.encoder: "gifski"` makes a GIF with a palette per frame, which keeps gradients smooth.
- **Size limits.** A GIF or WebP is kept under GitHub's 10 MB: one that comes out larger is made again at a lower frame rate and size until it fits. `output.maxBytes` sets another limit for any file (a video's bitrate is capped), and `false` lifts it.
- **Subtitles.** `-o captions.vtt` or `-o captions.srt` writes the take's captions as WebVTT or SRT, timed to the video, without drawing a frame. `output.subtitles: ["vtt", "srt"]` writes them next to the video instead (`demo.mp4` and `demo.vtt`).
- **YouTube chapters.** A take recorded in chapters writes `chapters.txt` next to the video, the chapter list for a YouTube description: `0:00 Find the project`, one line a chapter.
- **Masters.** `output.lossless: true` encodes without loss, for an editor. It is much larger, and Safari and QuickTime can't open the lossless H.264, so never share it as the video.

## Run the examples

The demo app is three static files with no dependencies. Serve it, then record any scenario in [`examples/`](examples):

```bash
npm install                     # also builds dist/
(cd examples/demo-app && python3 -m http.server 4383) &
node dist/cli.js record examples/hero.ts
```

The scenarios open `http://harbor.localhost:4383/`. Chromium sends every `*.localhost` name to your own machine, so the window bar reads `harbor.localhost`. A build takes 20 seconds; `?build=5` in the URL makes it 5 while you rehearse. The examples share one browser size, set in [`examples/harbor.ts`](examples/harbor.ts): a 1280x720 page at 2x, so the text stays readable in a small GIF, except [`examples/phone.ts`](examples/phone.ts), which records a phone's page.

`bun run examples:record` records every example and renders the README's files in [`docs/media`](docs/media) from the takes, serving the demo app itself. It writes a summary of each take and its warnings to `recordings/examples/summary.md`, and exits 1 when a take fails, with that take's `steps.jpg` showing the failing step. A workflow runs it after each release and opens a pull request with the new media: see [docs/releasing.md](docs/releasing.md).

## How it works

Playwright drives headless Chromium, or, for an [Electron app](#electron-apps), the app's own Chromium: screenplay starts the app with `--inspect-brk`, evaluates a hook in its paused main process that keeps every window hidden and records native menus, then attaches over CDP. Frames come from the DevTools screencast at the device scale: a 1920x1080 viewport at 2x is captured as 3840x2160, so a zoom has real pixels to show. On macOS the browser composites on the GPU, which keeps that at 60 fps. Every pointer move, click, key press, scroll, zoom and wait goes into a `manifest.json`.

On Linux, `capture: { mode: "deterministic" }` has Chromium draw the take one frame at a time instead. The page's clock (its timers, animations and video) runs only between frames, for exactly 1/60 s each, so a heavy page or a machine without a GPU still makes every frame of a 60 fps video. A frame that is slow to draw makes the take slower to record, never the video choppier: in a Linux container without a GPU, the screencast caught a WebGL page at 5.5 fps, and deterministic capture kept all 600 frames of 10 s of it in 111 s. The scenario's pauses and waits run on the page's clock too, so they last as long in the video as they were written. A deterministic take launches its own headless browser, and `screenplay doctor` says whether this machine can run one.

The compositor plans every output frame from that log. On macOS Apple Silicon, `screenplay-gpu` (a Metal + CoreGraphics + CoreText + VideoToolbox + SIMD GIF engine written in Blood, bundled inside `@screenplay-video/native-darwin-arm64`) renders MP4 and GIF outputs directly on the GPU with zero-copy NV12 VideoToolbox encoding by default, falling back automatically to Skia ([`@napi-rs/canvas`](https://github.com/Brooooooklyn/canvas)) worker threads + ffmpeg for WebM, WebP, lossless masters, or platforms without the GPU binary (`SCREENPLAY_RENDERER=auto|blood|blood-only|skia` overrides renderer selection, and `--encoder auto|videotoolbox|x264` or `output.encoder` lets you pair Metal GPU compositing with software x264 encoding). A run of frames where nothing moves is drawn once and held across its repeat count. The cursor path and camera moves are computed from the log, not from the capture, so they stay smooth even when the page stutters. Where the native canvas can't load for Skia fallback, `render` fails and says so, and `screenplay doctor` reports both the Skia canvas and `gpu` (`screenplay-gpu`) status.

The output is H.264 MP4 by default, VP9 WebM, a GIF or an animated WebP. The videos are tagged BT.709. A GIF or WebP is drawn in RGB at its own size, so its colours never pass through video's YUV; libwebp makes its own YUV from the RGB frames. `output.lossless` encodes either without loss, as a master for an editor: much larger, and many players can't open the lossless H.264. Overlays use Inter, which ships with the package, so captions and title cards look the same on every machine.

## Limitations

- Web apps and Electron apps only. Other desktop apps (native macOS or Windows, Tauri, .NET) aren't supported yet.
- An Electron app with the `EnableNodeCliInspectArguments` fuse off can't be recorded, and neither can one that builds its windows from `BaseWindow` and `WebContentsView` instead of `BrowserWindow`: screenplay keeps those hidden, but records only a `BrowserWindow`'s page. A tray icon the app creates still appears in the menu bar, and Copy and Paste in the app use the real clipboard.
- An Electron app's pages can't use notifications, HTML full screen, the camera or microphone, screen capture, location, the file pickers or printing during a take: screenplay refuses each, so a file input gets no file from a click; set it with `s.upload`. A preload in an isolated world that calls `showSaveFilePicker` or `print` itself isn't stopped.
- In an Electron app, a keyboard shortcut bound to a native menu item doesn't reach it; pick the item with `s.menu`. Shortcuts the page handles itself work. Deterministic capture is refused for apps.
- Pages that repaint faster than the screencast can encode drop frames: on a Mac, a canvas or WebGL page redrawn every frame at 2x lost a quarter to a third of them. The cursor and camera are unaffected. Deterministic capture drops none, but only on Linux: Chromium has no begin-frame control on macOS.
- Off macOS, headless Chromium composites in software: a 2x capture of a scrolling page drops to about 40 fps, and heavy WebGL pages render slowly. Record with `capture.mode: "deterministic"` to keep every frame (recording takes longer), capture at `--dpr 1.5` to keep 60, or pass your GPU's flags in `browser.args`.
- In a deterministic take, network requests take their real time, which is less of the page's time while frames are slow to draw: a take recorded at half speed shows a 20 second server wait as 10 seconds.
- The view doesn't list the hidden text boxes behind code editors and terminals. To type into one, click the editor first, then type with no target.

## Credits

screenplay began as a fork of [takeone](https://github.com/atharvadeosthale/takeone) by Atharva Deosthale, which is no longer maintained. It carries on that work with its own fixes and features.

## License

MIT. See [LICENSE](LICENSE).
