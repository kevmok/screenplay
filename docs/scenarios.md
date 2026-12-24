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
