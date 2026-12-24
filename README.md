# screenplay

Your coding agent records demo videos with a smooth cursor, click ripples, eased zooms and a padded frame. Web apps run in headless Chromium, even on a Linux server. On macOS and Windows, screenplay keeps [Electron apps](#electron-apps) hidden and records [native desktop apps](#native-desktop-apps-macos-and-windows) in the background.

![In a deploy dashboard, a preview branch is promoted to production: the camera zooms onto the confirm dialog, the 20 second build plays as a time-lapse, and the camera settles on the live deployment, inside a macOS window on a blue gradient](docs/media/hero.gif)

<sub>Recorded by screenplay from [`examples/hero.ts`](examples/hero.ts). [Watch it in 1080p](docs/media/hero.mp4).</sub>

```bash
npx skills add kevmok/screenplay                          # teach your agent to use it
claude mcp add screenplay -- npx -y screenplay-video mcp  # optional: the faster MCP server
```

The agent rehearses in the app, then exports the steps as a script. Only the replay goes on camera, so the video never waits on the model. screenplay draws the cursor, zoom and frame afterwards. You can [restyle a take](#restyle-a-take) without recording it again.

## What you get

These clips use the demo app in [`examples/demo-app`](examples/demo-app). [Run the scenarios yourself](#run-the-examples).

**Spotlight, captions and title cards.** An intro card, then a spotlight that moves from the live URL to the build results to the preview list, with a caption for each, then an outro card. All of it is drawn after the take; the page is never touched. [`examples/spotlight.ts`](examples/spotlight.ts)

![A title card fades into the dashboard, which dims everything but the live URL, then the build results, then the preview deployments, with a caption above each](docs/media/spotlight.gif)

**Slow steps, shortened.** The same 20 second build plays twice in one take, first sped up 8x with `s.lapse(8, …)`, then cut down with `s.trim(…)`. [`examples/long-wait.ts`](examples/long-wait.ts)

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

Other clients take `{"command": "npx", "args": ["-y", "screenplay-video", "mcp"]}`. The MCP server and the CLI share one session, so an agent can switch between them mid-task.

`screenplay mcp` lists five tools:

| Tool                                                                            | What it does                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `screenplay_run {code, timeout, screenshot}`                                    | Runs a script against `s` (each `await s.click(...)` is one journaled step), `journal` (entries, drop, keep, setup, clear, export) and `state` (plain data kept between runs). With no code, it only shows the page. |
| `screenplay_record {file, render, presets, chapter, from, take, draft}`         | Records, renders and reviews a take. `presets` adds files. `chapter` and `from` re-record [chapters](#chapters) in the newest take or the one `take` names. `draft` writes `draft.mp4`.                              |
| `screenplay_dry_run {file, fast, scale}`                                        | Runs a scenario at recording pace without capturing. Only worth it when a take creates data that is slow to reset.                                                                                                   |
| `screenplay_start {scenario, url, headed, viewport, app, appArgs, driver, cua}` | Starts a browser with a login, URL or viewport, launches a hidden Electron app or attaches to an open native window. Optional for web apps.                                                                          |
| `screenplay_stop`                                                               | Closes the session and clears `state`.                                                                                                                                                                               |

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

The export is a plain TypeScript file. This shortened version of [`examples/hero.ts`](examples/hero.ts) inlines the viewport and leaves out a few pauses. The two `s.zoom()` calls and the time-lapse were added by hand after the export.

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

A spotlight or a callout follows its element as the page scrolls. A second spotlight glides to its new target. Several callouts can be on at once, and `{ style: "box" }` draws round an element. The label avoids other labels, captions and key pills. It uses the layout log and the pixels underneath to pick the side that covers the least, then stays there while it fits. Set `side: "left"` to pick a side yourself. `callouts: false` hides all callouts and `callouts: {}` brings them back.

**Auto-zoom** defaults to off (`zoom.auto: false`). Set `zoom: { auto: true }` or pass `--auto-zoom` to `record` or `render`. The camera groups clicks and keystrokes that happen close together. It fits the controls in the layout log and pans between them at one scale. Manual zooms take precedence.

To follow typing alone, use `zoom: { auto: { onClicks: false, scale: 1.8, dwell: 2 } }`. `dwell` holds the shot after the last action. `minGap` is the extra time in which another action keeps the same zoom. Both are in seconds. `padding` leaves room around the control in CSS pixels. `onClicks` and `onTyping` each default to `true`.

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

`chapters: { progressBar: true }` draws a progress bar along the bottom, with one segment per chapter. Use `progressBar: { position: "top", labels: true }` to show the current chapter's name at the top. `height`, `color` and `trackColor` set the thickness, fill and unplayed part.

### Electron apps

screenplay records Electron apps, such as VS Code, the way it records a page, and you keep working while it does. It launches the app's own binary, keeps the windows off screen and leaves focus where it was.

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

Open the app first. Its window can stay behind other windows while you work. Keep it still and leave it unminimized. The `screenplay-native` helper uses the window's accessibility controls without taking over your keyboard or pointer.

These steps come from the [native recording test](test/native.e2e.test.ts). They use the IDs exposed by the [macOS test app](native/harness/macos).

```ts
export default defineScenario(
  {
    name: "native-fixture",
    app: { bundleId: "dev.screenplay.native-fixture" },
    frame: { window: "native" }, // default for native takes, keeps the real title bar
  },
  async (s) => {
    await s.startRecording();
    await s.click({ id: "increment" });
    await s.type({ id: "name" }, "Hi", { instant: true });
    await s.setRange({ id: "volume" }, 75);
    await s.menu(["Actions", "Reset Count"]);
    await s.stopRecording();
  },
);
```

- **Check the app.** Run `npx screenplay doctor --app TextEdit`. On macOS, grant Accessibility and Screen Recording to the host app it names. On Windows, use a running app name such as `notepad`.
- **Rehearse.** Use `npx screenplay session start --app TextEdit` or `screenplay_start { app: "TextEdit" }`. You can also pass a path or macOS bundle ID. Use `look` to find targets by `{ role, name }` or `{ id }` (AXIdentifier on macOS, AutomationId on Windows).
- **Use the app's controls.** Try `s.setValue`, `s.selectAll`, `s.setRange`, `s.increment`, `s.decrement` and `s.menu`. Background mode refuses hover, drag, context menus and raw shortcuts without a safe route. On macOS, `app.cua: true` or `--cua` permits extra menu routes that can activate the app.
- **Export and verify.** Native export skips replay because it uses your open window. Restore the starting state before `npx screenplay dry-run demo.ts` and again before recording.

## The look

![Aurora preset, 3D perspective tilt, dark macOS window, corner logo watermark, and circular PiP overlay rendered on Metal](docs/media/showcase-v07.gif)

The dark macOS window tilts over the `aurora` background as the camera moves. The logo and picture-in-picture video stay in their corners.

Capture and output are configured separately. The default captures a 1920x1080 browser at 2x, so zooms stay sharp, and renders a 1080p, 60 fps MP4. For 4K, raise `output` to 3840x2160 and capture at `deviceScaleFactor: 3`.

```ts
defineScenario(
  {
    name: "demo",
    frame: {
      padding: 96,
      background: "aurora",
      borderRadius: 16,
      window: { style: "macos", dark: true },
      tilt: true,
    },
    cursor: { size: "large", clickRipple: true },
    zoom: { auto: true },
    keys: { mode: "shortcuts" },
    cards: {
      intro: { title: "Acme", subtitle: "Deploys in seconds" },
      outro: { title: "Try it at acme.dev" },
    },
    audio: { clicks: true, keys: { style: "soft", volume: 0.2 } },
    output: { width: 1920, height: 1080, fps: 60 },
  },
  async (s) => {
    /* … */
  },
);
```

`frame.background` takes a CSS colour, a gradient, an image (`{ image: "bg.png" }`) or one of ten presets. Choose `midnight`, `sunset`, `ocean`, `emerald`, `graphite`, `aurora`, `paper`, `slate`, `cobalt` or `amber`. You can use CSS Color 4 functions such as `oklch()`, `oklab()` and `color-mix()` in gradient stops too.

`frame.window` draws a `"macos"` or `"minimal"` bar with the page's address. `frame.tilt: true` adds 3D perspective to zooms and pans. The default tilt is at most 5 degrees. Tune it with `tilt: { maxDeg: 3, perspective: 1400 }`. Phone and tablet frames stay flat. `output.motionBlur` controls the blur on fast camera and cursor moves.

### Logo and picture-in-picture

Pass an image path to `frame.logo` and a video path to `frame.pip`. Paths are relative to the scenario's folder. Both overlays default to the bottom right, so choose separate corners.

```ts
frame: {
  logo: { path: "mark.png", position: "top-left", height: 36, opacity: 0.85, margin: 28 },
  pip: {
    path: "webcam.mp4", position: "bottom-right", size: 200, shape: "circle",
    margin: 28, border: 3, borderColor: "white", shadow: true, startAt: 2, volume: 1,
  },
}
```

The webcam clip plays from the first frame of the output, even behind an intro card, and disappears when the clip ends. Here `startAt: 2` skips the first two seconds of the clip and its audio. MP4 and WebM mix that audio in sync. Set `volume: 0` to mute it, or `shape: "squircle"` for rounded corners.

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

Try a look with `--draft`. It writes `draft.mp4` and its keyframe sheet at half the video's size, at most 30 fps and without motion blur. A draft leaves the take's video and saved look alone. Render again with the same settings and without `--draft` to keep the look.

```bash
npx screenplay render recordings/demo-<time> --draft --config '{"frame":{"padding":40,"background":"#0f172a"}}'
```

### Edit in the Metal preview

On a Mac with Apple silicon, `npx screenplay preview [take]` opens a native editor with a timeline and three tabs. Pass a take folder containing `manifest.json`, or leave it out to try the built-in demo. Scrub the timeline in real time or press Space to play.

- **Look** adjusts the background, padding, corners and shadow. Choose Desktop, Phone Dark, Phone Light, Tablet Dark or Tablet Light.
- In **Cam & Trim**, press `K` to add a zoom, then click the preview to aim it. Adjust the start, duration and scale. Set the in and out points with `[` and `]`.
- In **Overlays**, add, edit and time captions, and move them to the top or bottom.

**Save Look** updates frame settings, zooms and captions in `manifest.json`. Other fields and raw frames stay intact. **Export MP4** writes `preview-export.mp4` with VideoToolbox in one click. Trim applies only to preview playback and this export. Use `screenplay render` for the full audio mix.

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

### Clicks and keystrokes

`audio: { clicks: true, keys: true }` synthesizes sounds from the recorded events, with no sound files to supply. Both are off by default. Each takes `{ style, volume }`. Clicks can be `"subtle"` or `"crisp"`, keys `"soft"` or `"mechanical"`. The top-level `keys` setting controls what appears on screen.

### Voiceover

A voiceover is opt-in and local. `render --voiceover` speaks every caption, and every `s.say("…")` line (narration with no caption on screen), with macOS `say` or with a text-to-speech command you name, such as [Piper](https://github.com/rhasspy/piper) or espeak-ng. No text or audio leaves your machine: there is no cloud voice, no API key and no download.

```bash
npx screenplay render recordings/demo-<time> --voiceover --voice Samantha
npx screenplay render recordings/demo-<time> -c '{"voiceover":{"command":"piper --model ~/voices/en_US-amy-medium.onnx --output_file {out}"}}'
```

Each line starts when its caption comes up. When a line needs longer than the take leaves before the next line or action, the video holds still on that frame until it is done, so nothing is cut off or talked over and no take is recorded again. The music ducks under speech, and the clips are cached in the take's `voiceover/` folder. A command runs without a shell: `{out}` is the file it writes, and the line goes to its stdin, or as one argument where it says `{text}`.

Every look key, with its default, is in [`skills/screenplay-look/references/look-config.md`](skills/screenplay-look/references/look-config.md).

## Share it

Each `-o` writes a file. Its extension picks the format (`.mp4`, `.webm`, `.gif`, `.webp`). Each `--preset` adds a file shaped for where it goes.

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

- **MP4 and WebM.** MP4 defaults to `output.codec: "h264"`. Use `"hevc"` or `--codec hevc` for H.265. `output.encoder` or `--encoder auto|videotoolbox|x264` selects the MP4 encoder on `record` and `render`. `auto` uses VideoToolbox when available. `x264` selects software encoding with libx264 for H.264 or libx265 for HEVC. WebM always uses VP9.
- **GIF and WebP.** Both default to 960 px on the long side at 20 fps. `output: { gif: { loop: false, colors: 128 } }` plays a GIF once with up to 128 colours. `output.webp.loop: false` plays a WebP once. GitHub shows both inline.
- **Size limits.** GIF and WebP default to 10 MB. If an animation is too large, screenplay retries at a lower frame rate and size and warns if it still exceeds the limit. `output.maxBytes` sets a limit for any file. A capped MP4 uses software encoding. `maxBytes: false` lifts the limit.
- **Subtitles.** If the take has captions, `-o captions.vtt` or `-o captions.srt` writes them as WebVTT or SRT, timed to the video, without drawing a frame. `output.subtitles: ["vtt", "srt"]` writes them next to the video instead (`demo.mp4` and `demo.vtt`).
- **YouTube chapters.** With at least three chapters of 10 s or more each, the default render writes `chapters.txt` next to the video. Each line is ready for the description, like `0:00 Find the project`.
- **Masters.** `output.lossless: true` encodes without loss, for an editor. It is much larger, and Safari and QuickTime can't open the lossless H.264, so never share it as the video.

## Run the examples

The demo app is three static files with no dependencies. Serve it, then record any scenario in [`examples/`](examples):

```bash
npm install                     # also builds dist/
(cd examples/demo-app && python3 -m http.server 4383) &
node dist/cli.js record examples/hero.ts
```

The scenarios open `http://harbor.localhost:4383/`. Chromium sends every `*.localhost` name to your own machine, so the window bar reads `harbor.localhost`. A build takes 20 seconds; `?build=5` in the URL makes it 5 while you rehearse. The examples share one browser size, set in [`examples/harbor.ts`](examples/harbor.ts): a 1280x720 page at 2x, so the text stays readable in a small GIF, except [`examples/phone.ts`](examples/phone.ts), which records a phone's page.

`bun run examples:record` records the examples and renders their clips and review sheets in [`docs/media`](docs/media) from the takes, serving the demo app itself. It writes a summary of each take and its warnings to `recordings/examples/summary.md`, and exits 1 when a take fails, with that take's `steps.jpg` showing the failing step. A workflow runs it after each release and opens a pull request with the new media: see [docs/releasing.md](docs/releasing.md).

## Performance

On an Apple M5 Pro, `screenplay-gpu` rendered three seconds of 4K60 with 16 motion blur samples per frame in **2.87 s**. Optimized Skia took 13.60 s.

![Benchmark comparison: Blood Metal + VideoToolbox vs Skia on Apple M5 Pro](docs/media/bench-chart.png)

| Take                                            |     Optimized Skia |      `screenplay-gpu` |   Speedup |     Peak RSS, Skia → GPU |
| ----------------------------------------------- | -----------------: | --------------------: | --------: | -----------------------: |
| `stress-4k60` · 180 frames, 16× blur            | 13.60 s · 13.2 fps | **2.87 s** · 62.6 fps | **4.74×** | 4,929 → 1,605 MiB (−67%) |
| `spotlight` · 731 frames, cards and spotlights  |   1.98 s · 369 fps |  **1.00 s** · 732 fps | **1.98×** |   1,396 → 209 MiB (−85%) |
| `secrets` · 676 frames, redactions and callouts |   1.88 s · 360 fps |  **1.31 s** · 515 fps | **1.43×** |   1,988 → 721 MiB (−64%) |
| `hero` · 630 frames, zooms and time-lapse       |   2.10 s · 300 fps |  **1.84 s** · 342 fps | **1.14×** |   2,159 → 729 MiB (−66%) |
| `hero` draft · 315 frames, 960×540 at 30 fps    |   681 ms · 2.83 MB |   **656 ms** · 685 KB | **1.04×** |   2,075 → 208 MiB (−90%) |
| `hero` GIF · 210 frames, 960×540 at 20 fps      |   1.51 s · 5.12 MB |  **866 ms** · 3.82 MB | **1.74×** |   2,011 → 710 MiB (−65%) |
| `spotlight` GIF · 244 frames, 960×540 at 20 fps |   1.36 s · 3.10 MB |  **700 ms** · 2.02 MB | **1.95×** |     723 → 208 MiB (−71%) |

The MP4s use x264 on Skia and VideoToolbox on Metal. `spotlight`, `secrets` and `hero` are 1080p60. Against the Skia MP4, SSIM was 0.994 for 4K and 0.996 for `hero`, while `--codec hevc` trimmed the 4K MP4 another 10.8% (4.83 → 4.31 MB in 2.97 s). The pure-Blood `blood_gif` encoder made 25–35% smaller GIFs than FFmpeg at higher SSIM (0.972 vs 0.970 on `hero`; 0.985 vs 0.980 on `spotlight`), and GPU WebP ran 1.22× faster with 65% less RAM.

`screenplay preview` took **0.12 ms** of GPU time per scrubbed frame at p50 on the built-in 4K demo (0.31 ms with 8× blur), well within the 8.33 ms frame budget at 120 fps.

<details>
<summary>Method, comparisons and how to reproduce</summary>

Times are medians of three interleaved runs in fresh processes, including startup and encoding, excluding recording and review sheets. The 4K runs took 13.37–13.95 s on Skia and 2.86–2.90 s on Metal.

Before optimization, Skia took 33.7 s (5.3 fps, median of three runs) for the same 4K workload on an M1 Pro. The **11.7×** difference includes the change of machine.

In a separate M5 Pro test with matched shaders, `screenplay-gpu` led [`fframes`](https://github.com/dmtrKovalenko/fframes) (Rust, Skia on Metal) on all four workloads, including 70.6 vs 64.5 fps at 4K60 with 16× blur. On `spotlight`, `screenplay-gpu` collapsed static holds and used zero-copy VideoToolbox to reach 1,159 fps vs 250–630 fps for `fframes`, whose test skipped the title-card fades.

To repeat the [renderer benchmark](scripts/bench-renderers.mjs) on macOS, install dependencies and Chromium, then run these commands from the repository root. Check that `doctor` finds `screenplay-gpu`. The script skips unavailable engines.

```bash
bun run build
node dist/cli.js doctor
node scripts/bench-renderers.mjs --trials 3 --preview
```

The script selects each renderer and encoder itself. For individual renders, use `SCREENPLAY_RENDERER=auto|blood|blood-only|skia` and `--encoder auto|videotoolbox|x264`.

</details>

## How it works

Playwright drives headless Chromium for web apps. For [Electron](#electron-apps), screenplay starts the app with `--inspect-brk`, installs a hook to hide its windows and record native menus, then attaches to the app's Chromium over CDP. The DevTools screencast supplies frames at device scale. A 1920×1080 viewport at 2x gives a zoom 3840×2160 pixels to work with.

For an open [native desktop window](#native-desktop-apps-macos-and-windows), `screenplay-native` finds and operates controls through macOS Accessibility or Windows UI Automation. ScreenCaptureKit or Windows.Graphics.Capture records the window even when another one covers it. Each kind of take logs actions and camera cues in `manifest.json`.

On Linux, `capture: { mode: "deterministic" }` has Chromium draw the take one frame at a time instead. The page's clock (its timers, animations and video) runs only between frames, for exactly 1/60 s each, so a heavy page or a machine without a GPU still makes every frame of a 60 fps video. A frame that is slow to draw makes the take slower to record, never the video choppier: in a Linux container without a GPU, the screencast caught a WebGL page at 5.5 fps, and deterministic capture kept all 600 frames of 10 s of it in 111 s. The scenario's pauses and waits run on the page's clock too, so they last as long in the video as they were written. A deterministic take launches its own headless browser, and `screenplay doctor` says whether this machine can run one.

The compositor plans the camera and cursor from the log, so both stay smooth even when the page stutters. It draws a run of identical frames once and holds the picture.

On Macs with Apple silicon, the default renderer is `screenplay-gpu`, written in Blood and bundled in `@screenplay-video/native-darwin-arm64`. The render plan resolves CSS Color 4 values to sRGB. Metal composites the page, 3D tilt, corner logo, chapter bar and PiP for all four formats.

- For H.264 and HEVC MP4, Metal writes NV12 frames straight into VideoToolbox buffers without a copy. Software encoding keeps the Metal compositor.
- For VP9 WebM and animated WebP, Metal supplies the frames to FFmpeg.
- For GIF, the pure-Blood SIMD encoder honours `output.gif.loop` and `output.gif.colors`. You can also select [gifski](https://gif.ski) with `output.gif.encoder: "gifski"`. GIF and WebP retries for `output.maxBytes` reuse the frames in the same renderer process.

Lossless MP4 masters use [Skia](https://github.com/Brooooooklyn/canvas) workers and FFmpeg. Other platforms use Skia too. On Apple silicon, screenplay falls back to Skia if the GPU binary is missing or the take exceeds its limits. `screenplay doctor` reports both renderers. Set `SCREENPLAY_RENDERER=blood` to log the reason for a fallback, `blood-only` to fail on it or `skia` to choose Skia directly.

## Limitations

- Desktop recording runs on macOS and Windows. Linux supports web apps only. Native background mode relies on the OS accessibility tree, so a raw canvas or an app that exposes few controls offers few element targets.
- An Electron app with the `EnableNodeCliInspectArguments` fuse off can't be recorded, and neither can one that builds its windows from `BaseWindow` and `WebContentsView` instead of `BrowserWindow`: screenplay keeps those hidden, but records only a `BrowserWindow`'s page. A tray icon the app creates still appears in the menu bar, and Copy and Paste in the app use the real clipboard.
- An Electron app's pages can't use notifications, HTML full screen, the camera or microphone, screen capture, location, the file pickers or printing during a take: screenplay refuses each, so a file input gets no file from a click; set it with `s.upload`. A preload in an isolated world that calls `showSaveFilePicker` or `print` itself isn't stopped.
- In an Electron app, a keyboard shortcut bound to a native menu item doesn't reach it; pick the item with `s.menu`. Shortcuts the page handles itself work. Deterministic capture is refused for apps.
- Pages that repaint faster than the screencast can encode drop frames: on a Mac, a canvas or WebGL page redrawn every frame at 2x lost a quarter to a third of them. The cursor and camera are unaffected. Deterministic capture drops none, but only on Linux: Chromium has no begin-frame control on macOS.
- With software compositing, a 2x capture of a scrolling page can drop to about 40 fps. Try `--dpr 1.5` or pass your GPU's flags in `browser.args`. On Linux, `capture.mode: "deterministic"` keeps every frame at the cost of a longer recording.
- In a deterministic take, network requests take their real time, which is less of the page's time while frames are slow to draw: a take recorded at half speed shows a 20 second server wait as 10 seconds.
- The view doesn't list the hidden text boxes behind code editors and terminals. To type into one, click the editor first, then type with no target.

## Credits

screenplay began as a fork of [takeone](https://github.com/atharvadeosthale/takeone) by Atharva Deosthale, which is no longer maintained. It carries on that work with its own fixes and features.

## License

MIT. See [LICENSE](LICENSE).
