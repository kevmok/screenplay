# screenplay

Your coding agent records polished demo videos of web apps. You get a smooth cursor, click ripples, eased zooms and a padded frame, the look Screen Studio made popular. It renders headless, so it runs on a Linux server as well as a Mac.

An agent driving a browser live makes a jumpy video, because every pause while the model thinks ends up on camera. screenplay splits the job in two. The agent rehearses in a live browser, and the rehearsal becomes a script. The script then replays on its own clock, so the video never waits on the model. The cursor, zoom and frame are drawn afterwards, which means you can restyle a take without recording it again.

## Get started

```bash
npx skills add kevmok/screenplay
```

Then ask your agent for a video:

> Record a 30 second demo of creating a project on localhost:3000, and zoom in on the new project's ID at the end.

That installs three skills. Each works on its own, so you can install only the ones you want (`npx skills add kevmok/screenplay --skill screenplay`):

| Skill | What it teaches the agent |
|---|---|
| `screenplay` | The whole job: install and set up, choose the MCP server or the CLI, rehearse the path with code-mode scripts, export it as a scenario, record the take and review its warnings. Start here. |
| `screenplay-scenarios` | Edit an exported scenario or write one by hand: pacing, zooms, spotlights, captions, sound, time-lapses, logins, dry runs, the SDK and every config key. |
| `screenplay-look` | Restyle a take without recording it again: background, browser window, cursor, title cards, music, vertical and square cuts, 4K capture and lossless masters. |

It works with Claude Code, Codex, Cursor and the other agents the [skills CLI](https://skills.sh) supports.

### The MCP server

Agents can drive screenplay through its CLI, but the MCP server is faster. It is code first: the agent drives the page, reads it and cleans up the journal with one `screenplay_run` script per turn, and each reply ends with the numbered view and its screenshot.

```bash
claude mcp add screenplay -- npx -y screenplay-video mcp
codex mcp add screenplay -- npx -y screenplay-video mcp
```

Other clients take `{"command": "npx", "args": ["-y", "screenplay-video", "mcp"]}`. The MCP server and the CLI share one browser, so an agent can switch between them mid-task.

`screenplay mcp` lists five tools:

| Tool | What it does |
|---|---|
| `screenplay_run {code}` | Runs a script against `s` (each `await s.click(...)` is one journaled step), `journal` (entries, drop, keep, setup, clear, export) and `state` (plain data kept between runs). With no code, it only shows the page. |
| `screenplay_record {file}` | Records, renders and reviews a take. |
| `screenplay_dry_run {file}` | Runs a scenario at recording pace without capturing, for takes that are costly to repeat. |
| `screenplay_start {scenario, url, headed}` | Starts the session with a login, a start URL or a visible window. Optional. |
| `screenplay_stop` | Closes the session and clears `state`. |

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

## Doing it yourself

Everything the agent does, you can do yourself from a terminal.

```bash
npm i -D screenplay-video
npx screenplay setup
```

`setup` downloads Chromium once, about 650 MB. Then it checks ffmpeg and starts a headless browser to prove everything works. If a Linux server is missing Chromium's system libraries, `npx screenplay setup --with-deps` installs them with sudo.

### Rehearse

The first command opens the browser. Every command prints what's on screen, numbered, grouped by region, with what each element does:

```
$ npx screenplay do goto http://localhost:3000
✓ #1 await s.goto("http://localhost:3000/");
/  "Acme Dashboard"
nav
  1 link "Overview" → /
  2 link "Projects" → /projects
main
  4 heading "Create a project"
  5 textbox "Project name"
  6 button "Create project"
  7 button [icon ellipsis] (opens menu)
view: /tmp/screenplay-view-9222/001-step1.jpg (the 1920x1080 page, scaled down)
```

The `view:` file is a screenshot with the same numbers drawn on it. Act by number:

```
$ npx screenplay do type 5 "acme-prod"
$ npx screenplay do click 6
✓ #3 await s.click({ role: "button", name: "Create project" });
  matched 6 button "Create project"
+ 8 status "Creating acme-prod…"
```

After the first view, each step prints only what changed. `+` marks new elements, `-` removed ones, and `~` changed state. Alerts and page errors show up too.

screenplay reads each element's purpose from the page's markup. It never clicks anything to find out what it does, because a Delete button clicked just to see what it does would really delete.

You can also name targets in plain words (`click "create project"`), as `role:name` (`button:Create`), with `text=…` or `css=…`, or as a point (`640,360`).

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

Steps that bring the page back to an earlier state, like opening a menu and closing it again, are dropped from the export automatically. `npx screenplay journal` shows where every step landed and lets you keep or drop any of them.

With a session running, `record` and `dry-run` use a new tab of the session's browser: the same login and warm cache the rehearsal had, and no browser to start. The tab gets the scenario's own viewport and device scale. A scenario whose browser settings differ from the session's (locale, timezone, colour scheme, Chromium args, a profile or storage state of its own) gets a fresh browser, and the log says why. `--no-session` always launches a fresh one.

Every take reviews itself. Next to the video, `record` writes `steps.jpg`, one labelled frame per step, and a keyframe sheet of the finished video. Its result lists warnings in plain text: a zoom that could not fit, typing that went nowhere, a loading spinner or a failed request on camera, a long stretch where nothing moves. Rendering takes seconds, so recording again is the quickest fix. `npx screenplay dry-run` still paces the page like a recording without capturing it, for takes that are costly to repeat.

## Scenarios

The export is a plain TypeScript file, and you can edit it by hand:

```ts
import { defineScenario } from "screenplay-video";

export default defineScenario({ name: "create-project" }, async (s) => {
  await s.goto("http://localhost:3000/projects");
  await s.ready();

  await s.startRecording();
  await s.type({ role: "textbox", name: "Project name" }, "acme-prod");
  await s.click({ role: "button", name: "Create project" });
  await s.waitFor({ role: "status", name: /ready/i }, { timeout: 120000 });
  await s.zoom({ role: "status", name: /ready/i });
  await s.wait(1500);
  await s.zoomOut();
  await s.stopRecording();
});
```

Anything before `startRecording()` stays out of the video. Targets name what an element is, `{ role, name }`, rather than where it sits in the DOM, so a scenario keeps working through markup changes.

Re-exporting into the same file only replaces the steps between the `// screenplay:steps-begin` and `// screenplay:steps-end` markers. Your config, helpers and edits outside those markers are kept.

The full API, with every method, option and config key, is in [`skills/screenplay-scenarios/references/scenario-api.md`](skills/screenplay-scenarios/references/scenario-api.md). Every look key is in [`skills/screenplay-look/references/look-config.md`](skills/screenplay-look/references/look-config.md).

## The look

Capture and output are configured separately. The default captures a 1920x1080 browser at 2x, so zooms stay sharp, and renders a 1080p, 60 fps MP4. For 4K, raise `output` to 3840x2160 and capture at `deviceScaleFactor: 3`.

```ts
defineScenario({
  name: "demo",
  frame: { padding: 96, background: "linear-gradient(135deg, #1e1b4b, #be185d)", borderRadius: 16 },
  cursor: { size: "large", clickRipple: true },
  zoom: { auto: true, autoScale: 1.6 },
  keys: { mode: "shortcuts" },
  output: { width: 1920, height: 1080, fps: 60 },
}, async (s) => { /* … */ });
```

On top of that:

- **Motion blur.** Fast zooms and cursor moves blur the way a camera's shutter would. It's on by default; `output.motionBlur` tunes or disables it.
- **A browser window.** `frame: { window: "macos" }` draws the page in a window with traffic lights and the page's address in its bar. `"minimal"` drops the traffic lights, and `{ dark: true }` darkens the bar.
- **Spotlight.** `s.spotlight(target)` dims everything but the target until `s.spotlightOff()`. A second spotlight glides to the new target.
- **Captions.** `s.caption("Deploys in seconds")` puts a line of text over the video, for as long as it takes to read.
- **Title cards.** `cards: { intro: { title, subtitle }, outro: { title } }` fades in and out of the recording.
- **Sound.** `audio: { music: "bed.mp3" }` lays a looped, faded music bed under the video. `s.sound("chime.wav")` plays a cue at a step.
- **Vertical and square cuts.** `frame: { fit: "fill" }` with a 1080x1920 output crops the 16:9 take to fill the frame and pans to follow the cursor.

A recording keeps its raw frames, so `npx screenplay render recordings/demo-<time>` renders it again with a different background, cursor, size, window, cards or music. Nothing is recorded again. The recording also remembers the look of its latest render, so a later `render` without flags, say after editing `manifest.json`, keeps that look. `--reset-look` goes back to the look it was recorded with.

Waits play in real time by default, because a 20 second deploy is part of the story. `s.lapse(8, () => …)` shows a long wait as a time-lapse. `s.trim(() => …)` cuts it short. A cut never lands in the middle of a zoom, and a time-lapse plays zooms at normal speed.

## Logged-in apps

Put the login in a scenario's `explore.setup`:

```ts
import { defineScenario, withExplore } from "screenplay-video";

export default withExplore(defineScenario({ name: "login" }, async () => {}), {
  pages: [],
  setup: async (page) => {
    await page.goto("http://localhost:3000/login");
    await page.fill('input[name="email"]', process.env.DEMO_EMAIL!);
    await page.fill('input[name="password"]', process.env.DEMO_PASSWORD!);
    await page.click('button[type="submit"]');
    await page.waitForURL(/dashboard/);
  },
});
```

Start the rehearsal with it: `npx screenplay do goto http://localhost:3000 --scenario login.ts`. The session logs in once. Scenarios exported from that session run the same login before they record.

Stopping the session with `npx screenplay session stop` keeps its cookies, session cookies included, so the next session on the same profile is still logged in.

`npx screenplay login --url https://app.example.com -o state.json` saves a real login from a visible browser instead, so it needs a display. Log in, then press Enter or close the window (with `--profile`, only Enter works). Scripts and agents can't press Enter: add `--wait-for-url /dashboard` to save once a tab reaches a URL matching that regular expression, and `--timeout 600` to give up after 600 seconds instead of waiting forever. Point `browser.storageState` at the file.

The session, `record` and `dry-run` load the file before any setup runs, so a scenario can log in with the file alone. A relative path is read from the folder you run screenplay in. With `--profile`, the file replaces the profile's cookies, and the storage of each site in the file.

## How it works

Playwright drives headless Chromium. Frames come from the DevTools screencast at the device scale: a 1920x1080 viewport at 2x is captured as 3840x2160, so a zoom has real pixels to show. On macOS the browser composites on the GPU, which keeps that at 60 fps. Every pointer move, click, key press, scroll, zoom and wait goes into a `manifest.json`.

The compositor plans every output frame from that log, then draws the frames with Skia ([`@napi-rs/canvas`](https://github.com/Brooooooklyn/canvas)) in worker threads and streams them to a single ffmpeg encoder. The cursor path and camera moves are computed from the log, not from the capture, so they stay smooth even when the page stutters. Rendering needs the native canvas: where its binary can't load, `render` fails and says so, and `screenplay doctor` reports it.

The output is H.264 MP4 by default, or VP9 WebM, tagged BT.709. `output.lossless` encodes either without loss, as a master for an editor: much larger, and many players can't open the lossless H.264. Overlays use Inter, which ships with the package, so captions and title cards look the same on every machine.

## Limitations

- Web apps only. Native desktop apps aren't supported.
- Pages that repaint faster than the screencast can encode may drop frames. The cursor and camera are unaffected.
- Off macOS, headless Chromium composites in software: a 2x capture of a scrolling page drops to about 40 fps. Capture at `--dpr 1.5` to keep 60, or pass your GPU's flags in `browser.args`. Heavy WebGL pages render slowly there too.
- The view doesn't list the hidden text boxes behind code editors and terminals. To type into one, click the editor first, then type with no target.

## Credits

screenplay began as a fork of [takeone](https://github.com/atharvadeosthale/takeone) by Atharva Deosthale, which is no longer maintained. It carries on that work with its own fixes and features.

## License

MIT. See [LICENSE](LICENSE).
