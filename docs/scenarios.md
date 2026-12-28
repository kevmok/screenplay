# Scenarios

An exported scenario is a TypeScript file built with `defineScenario(config, run)`. Steps before `s.startRecording()` stay off camera. Re-exporting into the same file replaces only the lines between `// screenplay:steps-begin` and `// screenplay:steps-end`, so your config and helper functions stay intact.

For every method and config key, see [`skills/screenplay-scenarios/references/scenario-api.md`](../skills/screenplay-scenarios/references/scenario-api.md).

## Camera and overlays

Zooms, spotlights, callouts, and captions draw during render. The page DOM is never modified.

```ts
await s.zoom({ role: "status", name: /Deployed/ });
await s.zoomOut();
await s.spotlight({ role: "region", name: "Build results" });
await s.callout({ role: "cell", name: "$1,240" }, "Your balance");
await s.caption("Deploys in seconds");
await s.sound("chime.wav");
```

- Spotlights and callouts follow their target element as the page scrolls. A second spotlight glides directly to its new target.
- Callouts accept `{ style: "box" }` to outline the target or `{ side: "left" }` to pin a side. Without a `side`, screenplay checks the layout log and pixels to pick the side that covers the least content. Labels stay clear of captions, key pills, and other callouts.
- Set `callouts: false` in the look config to hide callouts, or `callouts: {}` to show them again.
- Call `s.lift(target, { elevation, backdropBlur, dim, scale, specular })` and `s.unlift()` to isolate a modal, card, or popover onto a masked transparent plate with depth-of-field blur, elevated drop shadow, 3D tilt parallax, and a specular light sweep on both Skia and Blood Metal. Active redactions are baked into the isolated plate before writing to disk.

## Smart auto-zoom

Auto-zoom is off by default (`zoom.auto: false`). Enable it in config or on the command line:

```ts
zoom: {
  auto: true;
}
```

```bash
npx screenplay record demo.ts --auto-zoom
npx screenplay render recordings/demo-<time> --auto-zoom
```

Auto-zoom groups nearby clicks and typing into one zoom, frames controls with the layout log, and pans smoothly between actions at one scale. Manual `s.zoom()` calls always take precedence.

Tune behavior with an object:

```ts
zoom: {
  auto: {
    scale: 1.8,     // default 1.55
    dwell: 2,       // seconds to hold after the last action (default 1.4)
    minGap: 0.8,    // extra seconds that keep consecutive actions in one zoom
    padding: 48,    // CSS px around the target
    onClicks: true, // zoom on clicks (default true)
    onTyping: true, // zoom on typing (default true)
  },
}
```

## Slow waits and spinners

Waits play in real time by default. Wrap a slow stretch in `s.lapse` to speed it up, or in `s.trim` to cut it:

```ts
await s.lapse(8, () => s.waitFor({ text: "Deployed" }));
await s.trim(() => s.waitFor({ text: "Ready" }));
```

Cuts never land in the middle of a zoom. Zooms inside a time-lapse play at normal speed.

Loading spinners, skeletons, `aria-busy` elements, and unfinished progress bars speed up automatically. Any loading stretch of 1 second or longer plays 4x faster with a 250 ms ramp in and out. Set `loading: false` to keep real time, or tune `loading: { speed, minDuration, ramp }`.

## Logged-in apps

### Automated login with `withExplore`

Wrap your scenario with `withExplore` to run login steps before rehearsal and recording:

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

Start rehearsal with `npx screenplay do goto http://localhost:3000 --scenario login.ts`.

### Saving a manual login

Run `screenplay login` to sign in through a visible browser and save cookies and storage to JSON:

```bash
npx screenplay login --url https://app.example.com -o state.json
```

For scripts or agents, add `--wait-for-url /dashboard --timeout 600`. Point `browser.storageState` at `state.json`.

## Hide private data

Name CSS selectors or targets in config to blur them for the whole take, or toggle redaction mid-take:

```ts
defineScenario({ name: "billing", redact: [".customer-name", ".amount"] }, async (s) => {
  await s.goto("https://app.example.com/billing");
  await s.redact(".pnl");
  await s.unredact(".pnl");
});
```

- Selectors match elements that appear later and track them on every frame through scrolls.
- Redactions draw under the camera so zooming magnifies the blur, never the hidden text.
- Redactions apply to videos, GIFs, review sheets, `screenplay frame`, dry-run screenshots, and session views.
- **Caution:** The raw `frames/` folder and `layout.jsonl` inside the take directory are not redacted. Share exported videos, not take folders.
- Change the look with `redact: { style: "pixelate" | "solid" | "blur", amount: 18 }`. Add missed redactions at render time with `redact.boxes`.

### Automatic checks and synthetic data

`redact: { auto: true }` scans DOM text, form fields, URLs and saved layout names. The default mode blurs matches in the render. Choose `"warn"` to report them or `"fail"` to stop capture or rendering. Messages identify the rule and omit its match. Limit the built-ins with `rules` (email, jwt, apiKey, stripe, creditCard, phone, ssn, ip), add regular expressions with `custom`, and exempt exact matches with `allowlist`.

```ts
defineScenario(
  {
    clean: { seed: "billing-demo", clock: false },
    redact: {
      style: "replace",
      auto: {
        rules: ["email", "apiKey"],
        custom: [{ id: "account", pattern: "ACCT-[0-9]+" }],
        allowlist: ["support@example.org"],
      },
    },
  },
  async (s) => {
    await s.substitute([
      { selector: ".customer", kind: "name", key: "buyer" },
      { selector: ".profile img", kind: "avatar", key: "buyer" },
      { selector: ".balance", kind: "currency" },
    ]);
    await s.goto("https://app.example.com/billing");
    await s.startRecording();
  },
);
```

Call `s.substitute` before navigation so replacements run before the first paint. Rules use CSS selectors and the kinds `name`, `email`, `domain`, `company`, `currency`, `apiKey`, `avatar` or `auto`. The same value and seed give the same result. A shared `key` links different fields. Replacement changes the DOM, including input values, so use a demo account. A render can only cover previously captured pixels.

Each take or recorded chapter gets a `redactions.report.json` with rule IDs, observation counts, inclusive zero-based source frame ranges and `rawFramesRedacted`. Counts include matches in metadata. To permanently cover active masks with opaque rectangles and scrub layout names, run `screenplay --sanitize-take <dir>` or call `await sanitizeTake(dir)`. The flag also works on `record` and `render`. Keep a private backup. Explicit masks remove all layout names, which can affect later edits by name. Review the result before sharing. The scanner cannot read text drawn into images, video or canvases, and sanitization leaves existing exports and unrelated files alone.

### Repeatable network fixtures

Use `network: { mode: "record", har: "fixtures/billing.har" }` to save HTTP responses and `mode: "replay"` to serve them offline. Paths are relative to the working directory. Replay blocks missing requests and WebSockets. It responds immediately by default. Set `clampLatencyMs` to reproduce recorded delays up to that many milliseconds. Omit `network` or use `"passthrough"` for live traffic.

Recording removes authentication headers, cookies, bearer tokens and common credential fields. Add project-specific header names with `scrubHeaders`. Use test data and review response bodies and binary assets before committing fixtures. `clean.seed` makes page randomness, UUIDs and random bytes predictable. Use it only in an isolated demo.

## Clean pages

Set `clean: true` to strip noisy chrome before page scripts run:

- **Framework dev overlays:** Hides Next.js, Vite, Astro, Nuxt DevTools, Vue DevTools, Svelte inspector, and TanStack devtools. Hidden error overlays still print a warning.
- **Cookie banners:** Rejects OneTrust, Cookiebot, Didomi, Usercentrics, and Klaro via their APIs, closes Osano, and hides TrustArc, Quantcast, CookieYes, and Termly.
- **Caret:** Stops text carets from blinking so repeated frames match.
- **Clock:** Starts the page clock at `2026-06-09 09:30` (or custom `clean: { clock: "2026-03-14T09:30:00" }`) and lets time advance normally. Set `clean: { clock: false }` to leave the real clock alone.

## Phones and tablets

Use built-in mobile viewports and device frames:

```ts
import { defineScenario, viewports } from "screenplay-video";

export default defineScenario(
  {
    name: "phone",
    viewport: viewports.phone, // 390x844 at 3x with touch; viewports.tablet is 820x1180 at 2x
    output: { width: 1080, height: 1920 },
    frame: { device: "phone" }, // or "tablet", or { kind: "phone", color: "light" }
  },
  async (s) => {
    /* steps */
  },
);
```

Taps appear as touch indicators. Zooms happen inside the device screen while the device body stays still.

For responsive touch apps, drive multi-touch CDP gestures directly with `s.tap`, `s.longPress`, `s.swipe`, `s.fling`, `s.pinch`, `s.rotate`, and `s.shake`. To record a real native iOS Simulator or Android Emulator instead of Chromium, configure `mobile: { platform: "ios" | "android", device, app, bundleId }` (clean 9:41 / 100% status bars are enabled automatically) or compile an existing Maestro flow with `npx screenplay import-maestro flow.yaml -o mobile.ts`.

## Terminals, code diffs, multi-actor stages, and live director

- **Native PTY terminal (`s.terminal.*`):** Configure `terminal: { cols, rows, shell, theme, secrets }` to spawn a real PTY shell rendered onto a cell grid, with `type()`, `key()`, `run()`, `waitFor(/regex/)`, `waitForExit()`, and `.cast` asciicast replay (`playCast()`). Secrets listed under `terminal.secrets` (`env`, `literals`, `patterns`) plus built-in API key/JWT/Stripe patterns are masked on the cell grid before capture.
- **Code and diff surfaces (`s.code()`):** Render syntax-highlighted files or unified diffs with progressive line reveal and highlighted line ranges.
- **Multi-window and multiplayer stage (`s.actor()`, `s.layout()`, `s.focus()`):** Open isolated browser contexts with separate cookies, storage, and colored cursor badges on one shared clock. Arrange them with `"single"`, `"split"`, `"main-pip"`, or `"grid"` layouts (`take.json` v2).
- **Live multi-app director (`s.director.enable()`, `s.surface()`, `s.emit()`):** Run terminal, code, browser, and native surfaces together on one clock with automatic layout cuts and animated causal pulse arrows.

## Checkpoints, localization, Playwright bridge, and templates

- **Checkpoints (`s.checkpoint("name", { restore? })`):** Save URL, storage state, and prefix fingerprints mid-scenario, then resume from that step with `npx screenplay record demo.ts --from-step <name|n>`.
- **Localization (`t("key")` + `i18n`):** Wrap scenario captions, callouts, and `s.say()` lines in `t("key")` backed by `i18n.catalog`, record once in the default locale (`--locale en`), and fan out localized videos with `screenplay render <take> --locales all`.
- **Playwright E2E bridge:** Wrap an existing Playwright `page` with `withScreenplay(page)` (`screenplay-video/playwright`), drop zero-cost `demo.*` cues (`screenplay-video/demo`, active only when `SCREENPLAY_RECORD=1`), attach `ScreenplayReporter` (`screenplay-video/reporter`), or compile a trace archive with `npx screenplay import-trace trace.zip -o demo.ts`.
- **Data-bound templates (`defineTemplate`):** Export a typed Effect Schema template so `npx screenplay render-batch template.ts --data rows.jsonl` records shared `captureKey` groups once and renders personalized variants in parallel.

## Fast capture pacing

Web and Electron scenarios record with virtual-timeline fast pacing by default (`capture: { pacing: "fast" }`):

- Pure compositor steps (`s.zoom`, `s.zoomOut`, `s.spotlight`, `s.callout`) and settled `s.wait()` beats advance the video timeline without waiting in wall time, while live loading indicators and finite UI transitions still capture in real time.
- Cursor glides emit the full 120 Hz curved path synthetically and fire a single real pointer move at the target to trigger `:hover` styles (`s.drag` and `{ live: true }` keep stepped pointer moves).
- Typing drives the browser at high speed and stretches frame and keystroke timestamps to natural `motion.wpm` cadence.
- Explicit physical click holds (`s.click(target, { hold: 800 })`) stay on the wall clock for long-press controls.

Set `capture: { pacing: "realtime" }` if your app synchronizes against an external live clock or WebRTC stream.

## Chapters and progress bars

Split long scenarios into independent chapters so a failure in chapter 4 does not force a full re-record. Pass an array to `s.chapters([...])` to record setup-isolated chapters concurrently across up to four browser tabs (`chapters: { parallel: true }` by default):

```ts
await s.chapters([
  {
    name: "Overview",
    setup: async (ch) => {
      await ch.goto(DASHBOARD);
      await ch.ready();
    },
    body: async (ch) => {
      await ch.zoom({ role: "group", name: "Live deployment" });
      await ch.wait(1200);
    },
  },
  {
    name: "Promote a preview",
    setup: async (ch) => {
      await ch.goto(DASHBOARD);
      await ch.ready();
    },
    body: async (ch) => {
      await ch.click({ role: "button", name: "Promote dark-mode" });
    },
  },
]);
```

Sequential `await s.chapter(name, { setup }, body)` calls continue to work for dependent flows:

```ts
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
  },
);
```

- Re-record one chapter with `npx screenplay record demo.ts --chapter 3`, or from chapter 3 onward with `--from 3`. Off-camera replay of preceding chapters skips decorative pacing while preserving keyboard events.
- Stitch chapters with `chapters: { transition: "cut" | "card" | "fade" }`. With `"cut"`, unchanged chapters reuse cached MP4 segments on re-render.
- Enable a segmented progress bar with `chapters: { progressBar: true }` or `{ position: "top", height: 6, color: "#3b82f6", trackColor: "rgba(255,255,255,0.2)", labels: true }`.
- When a take has at least 3 chapters of 10 seconds or more, render writes YouTube timestamps to `chapters.txt`.

## Deterministic capture on Linux

On Linux machines without a GPU, set `capture: { mode: "deterministic" }`. Chromium renders one frame per 1/60 s of virtual page time so timers, CSS animations, and WebGL scenes drop zero frames. Recording takes longer on slow hardware, and `screenplay doctor` reports whether deterministic capture is available.
