# screenplay

Your coding agent records demo videos of web apps, hidden Electron apps, and native macOS and Windows apps. It adds a smooth cursor, click ripples, eased zooms, and a padded frame after capture.

**Website:** [screenplay.kevinmok.com](https://screenplay.kevinmok.com)

![In a deploy dashboard, a preview branch is promoted to production inside a macOS window on a blue gradient](docs/media/hero.gif)

<sub>Recorded from [`examples/hero.ts`](examples/hero.ts). [Watch in 1080p](docs/media/hero.mp4).</sub>

```bash
npx skills add kevmok/screenplay                          # teach your agent to use screenplay
claude mcp add screenplay -- npx -y screenplay-video mcp  # optional MCP server
```

An agent that records live puts model pauses on camera. screenplay splits the work into two steps. First, the agent rehearses in a live browser or desktop app over MCP or CLI. Next, screenplay replays that scenario with virtual-timeline fast capture and draws the cursor, zooms, and overlays in post. After capture, inspect frames in milliseconds with `preview-sheet`, adjust zooms, overlays, or timing (`cut`, `freeze`, `speed`) without re-recording, and render on GPU.

## What is new in 0.8

Read the full [Screenplay 0.8.0 release post](docs/releases/v0.8.0.md) with 15 recorded demos of every new feature, including 3D lifted UI layers (`s.lift()`), spring-physics motion craft, live multi-app director (`terminal` + `code` + `browser`), multiplayer split-screen stages (`s.actor()`), interactive HTML tours and MDX guides, A/B comparisons (`screenplay compare`), auto-PII synthetic replacement, brand kits, CJK/RTL localization, mobile multi-touch gestures, cross-platform Web Studio, data templates, Playwright E2E bridge, `screenplay heal`, MCP 2026 resources, and Blood `v0.0.25`.

| 3D lifted UI layers (`s.lift()`)                                                                   | Live multi-app reactive director                                                                                                 |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| ![A dialog lifting into 3D space with depth blur and specular sweep](docs/media/v08/lifted-ui.gif) | ![Code diff, PTY terminal with secret masking, and browser synced with causal pulse arrows](docs/media/v08/devflow-director.gif) |

## Benchmarks and the Blood GPU engine

Video rendering used to be the slowest step in screenplay. On macOS (Apple Silicon and Intel) and Windows, screenplay ships `screenplay-engine`, a single unified native binary written in Blood (`v0.0.25`) inside `@screenplay-video/native-*` (replacing both the old Rust helper and separate GPU binary). On macOS, `screenplay-engine` handles both Metal GPU rendering/preview and native desktop automation; on Windows, it handles native UI Automation/Windows.Graphics.Capture with zero external DLLs.

![Benchmark comparison of Blood Metal and VideoToolbox against Skia on Apple M5 Pro](docs/media/bench-chart.png)

![Real-time 4K60 render race comparing screenplay-gpu and Skia on Apple M5 Pro](docs/media/speed-race.gif)

Why Blood matters here:

- **One-pass Metal compositing.** Blood drives Metal shaders directly. The GPU draws the backdrop, rounded window, 3D tilt, GPU-masked PiP video, chapter progress bar, redactions, and 16-sample motion blur in one pass.
- **Zero-copy VideoToolbox encoding and direct audio.** Metal writes NV12 frames straight into Apple hardware buffers for H.264 and HEVC encoding and muxes AAC audio directly in `AVAssetWriter` with no extra remux pass. Lossless MP4 masters also composite on Metal.
- **Pure-Blood SIMD GIFs.** `blood_gif` encodes animated GIFs in pure Blood with SIMD instructions and no FFmpeg process. The files are 25% to 35% smaller than FFmpeg GIFs and score higher on SSIM.
- **Fast capture and incremental render cache.** Scenarios record with virtual-timeline fast pacing by default (skipping idle synthetic waits and cursor travel while keeping live animations and spinners real-time) and support parallel chapter recording (`s.chapters([...])`). Localized caption, zoom, timing, and chapter edits re-render only dirty segments from `<take>/.render-cache/`.
- **Automatic Skia fallback.** Windows and Linux render on Skia worker threads and FFmpeg without extra config while native desktop automation runs through Blood `screenplay-engine`.

Measured on an Apple M5 Pro (median of 3 fresh-process runs, startup and encoding included):

| Take                                       |     Optimized Skia | `screenplay-gpu` (Blood) |   Speedup |    Peak RSS (Skia to GPU) |
| ------------------------------------------ | -----------------: | -----------------------: | --------: | ------------------------: |
| `stress-4k60` (4K60, 180 frames, 16x blur) | 13.60 s (13.2 fps) |    **2.87 s** (62.6 fps) | **4.74x** | 4,929 to 1,605 MiB (-67%) |
| `spotlight` (1080p60, 731 frames)          |   1.98 s (369 fps) |     **1.00 s** (732 fps) | **1.98x** |   1,396 to 209 MiB (-85%) |
| `secrets` (1080p60, 676 frames)            |   1.88 s (360 fps) |     **1.31 s** (515 fps) | **1.43x** |   1,988 to 721 MiB (-64%) |
| `hero` (1080p60, 630 frames)               |   2.10 s (300 fps) |     **1.84 s** (342 fps) | **1.14x** |   2,159 to 729 MiB (-66%) |
| `hero` draft (540p30, 315 frames)          |   681 ms (2.83 MB) |      **656 ms** (685 KB) | **1.04x** |   2,075 to 208 MiB (-90%) |
| `hero` GIF (540p20, 210 frames)            |   1.51 s (5.12 MB) |     **866 ms** (3.82 MB) | **1.74x** |   2,011 to 710 MiB (-65%) |
| `spotlight` GIF (540p20, 244 frames)       |   1.36 s (3.10 MB) |     **700 ms** (2.02 MB) | **1.95x** |     723 to 208 MiB (-71%) |

Against Skia MP4s, `screenplay-gpu` scores 0.994 SSIM on 4K60 and 0.996 on `hero`. In `screenplay preview`, GPU frame scrub time is **0.12 ms** at p50 on 4K sources (0.31 ms with 8x blur). In a matched-shader test against [`fframes`](https://github.com/dmtrKovalenko/fframes), `screenplay-gpu` finished ahead on all four workloads (70.6 vs 64.5 fps at 4K60 with 16x blur).

Read [docs/benchmarks.md](docs/benchmarks.md) for the Blood workspace architecture, HEVC, WebP, and WebM numbers, M1 Pro baselines, and reproduction commands.

## Quick start

### With a coding agent

1. Install the skills:

   ```bash
   npx skills add kevmok/screenplay
   ```

2. Optional: register the MCP server so your agent drives screenplay in fewer turns:

   ```bash
   claude mcp add screenplay -- npx -y screenplay-video mcp
   codex mcp add screenplay -- npx -y screenplay-video mcp
   ```

3. Ask your agent for a demo:

   > Record a 20 second demo of promoting a preview deployment to production on localhost:3000. Speed up the build, and zoom in on the live URL once it is deployed.

The install adds four skills. The first three work on their own with `--skill <name>`:

| Skill                  | Scope                                                                                          |
| ---------------------- | ---------------------------------------------------------------------------------------------- |
| `screenplay`           | Setup, MCP and CLI rehearsal, exporting scenarios, recording, and review. Start here.          |
| `screenplay-scenarios` | Editing scenarios: timing, zooms, callouts, redaction, clean pages, phones, chapters, and SDK. |
| `screenplay-look`      | Restyling takes, Metal preview, auto-zoom, audio, GIFs, WebPs, presets, and render-time edits. |
| `demo-video`           | Full plan-to-publish workflow in a `videos/` workspace (needs the other three installed).      |

### From a terminal

Install the package and download Chromium once:

```bash
npm i -D screenplay-video
npx screenplay setup
```

Rehearse steps, export a scenario, record a take, and inspect the look:

```bash
npx screenplay do goto http://harbor.localhost:4383/#/p/dashboard
npx screenplay mark start
npx screenplay do click "promote dark-mode"
npx screenplay session export demo.ts
npx screenplay record demo.ts
npx screenplay preview recordings/demo-<time>
```

Read [docs/rehearsing.md](docs/rehearsing.md) for numbered views, code-mode scripts, MCP tools, and review sheets.

## What screenplay records and draws

### Three capture targets

- **Web apps.** Headless Chromium records at 2x scale on macOS, Windows, and Linux. On Linux, `capture.mode: "deterministic"` steps the browser frame by frame so zero frames drop.
- **Electron apps.** screenplay starts apps like VS Code with hidden windows and records native context menus while you keep working.
- **Native desktop apps.** On macOS and Windows, Blood `screenplay-engine native` operates an open window through OS accessibility APIs and captures it in the background without stealing focus.

![Visual Studio Code recorded hidden in the background with native context menus, Command Palette zoom, and app menu picks](docs/media/desktop-apps.gif)

<sub>Visual Studio Code recorded completely off screen with Electron hooks, compositor-drawn native context menus, and 3D tilt.</sub>

Read [docs/desktop-apps.md](docs/desktop-apps.md) for Electron and native desktop setup, permissions, and limits.

### Studio styling and real clips

![Ten built-in background presets and brand theme styles rendered on Metal](docs/media/presets.png)

<sub>All 10 built-in background presets (`midnight` through `paper`) and brand theme tokens, rendered on Metal.</sub>

![Camera, 3D tilt, live redactions, smart callouts, chapter bar, corner logo, PiP video, and device frames rendered on Metal](docs/media/features-grid.png)

<sub>3D perspective tilt, live redactions with smart callouts, segmented chapter bar with logo and PiP video, and phone or tablet device frames.</sub>

![Aurora preset, 3D perspective tilt, dark macOS window, corner logo watermark, and circular PiP overlay rendered on Metal](docs/media/showcase.gif)

<sub>Live motion: the hero take restyled with the `aurora` preset, 3D tilt, dark macOS chrome, corner logo, and circular picture-in-picture video.</sub>

![Interactive Metal preview editor showing live GPU canvas, Look, Cam & Trim, and Overlays tabs, and timeline scrubber](docs/media/preview-editor.png)

<sub>`npx screenplay preview`: native Blood and Metal editor with 0.12 ms GPU scrubbing, zoom keyframes, captions, trim, and one-click VideoToolbox export.</sub>

| Spotlights, captions, and cards ([`spotlight.ts`](examples/spotlight.ts))                       | Time-lapse and trimmed waits ([`long-wait.ts`](examples/long-wait.ts))                   |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| ![A title card fades into the dashboard with spotlights and captions](docs/media/spotlight.gif) | ![A build plays at 8x speed, then a second build is cut short](docs/media/long-wait.gif) |

| One take, three looks ([`restyle.ts`](examples/restyle.ts))               | Secrets blurred, callouts on top ([`secrets.ts`](examples/secrets.ts))                         |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| ![One take rendered in three styles side by side](docs/media/restyle.gif) | ![API keys stay blurred during a zoom while callouts label the dialog](docs/media/secrets.gif) |

<img src="docs/media/phone.gif" width="300" alt="Phone layout recorded with touch indicators inside a phone frame">

<sub>Phone layout with touch indicators inside a phone frame ([`examples/phone.ts`](examples/phone.ts)).</sub>

Key look and export features:

- **Backgrounds and brand themes.** Pick from 10 built-in presets (`midnight`, `sunset`, `ocean`, `emerald`, `graphite`, `aurora`, `paper`, `slate`, `cobalt`, `amber`), CSS Color 4 (`oklch`, `oklab`, `color-mix`), images, and custom fonts.
- **Camera, timing, and framing.** Add opt-in smart auto-zoom (`--auto-zoom`), 3D perspective tilt (`frame.tilt`), macOS or minimal browser bars, phone or tablet device frames, and post-capture temporal edits (`cut`, `freeze`, `speed`) without re-recording.
- **Overlays and privacy.** Draw spotlights, auto-placed callouts, captions, keystroke HUDs, corner logos (`frame.logo`), GPU-rendered chapter progress bars (`chapters.progressBar`), circular or squircle PiP video (`frame.pip`), and live CSS/text redactions.
- **Instant visual QA and interactive Metal preview.** Run `npx screenplay preview-sheet <take>` for a sub-second multi-frame JPEG sheet with no video encode, or open `npx screenplay preview [take]` on Apple silicon to scrub in real time, edit looks, aim zooms, adjust cuts/freezes/speeds, and export with VideoToolbox in one click.
- **Full MCP studio toolset.** Coding agents rehearse in code mode, record directly from the active session (`fromSession: true`), inspect frames (`screenplay_preview_sheet`, `screenplay_frame`), patch overlays and timing (`screenplay_edits`), and render final outputs (`screenplay_render`).
- **Audio with zero setup.** Turn on pure-code click and keystroke SFX (`audio.clicks`, `audio.keys`), mix PiP audio, add background music, or generate offline local voiceovers (`--voiceover`).
- **One render, many formats.** Export H.264 or HEVC MP4 (`--codec hevc`), VP9 WebM, pure-Blood GIF, animated WebP, fast `--draft` clips, and `.vtt` or `.srt` subtitles. Eight presets cover READMEs and social sizes (`readme`, `webp`, `github`, `landscape`, `vertical`, `square`, `portrait`, `phone`).

Read [docs/styling-and-export.md](docs/styling-and-export.md) for examples and flags.

### Self-checking takes

Every `screenplay record` run writes `steps.jpg` (one frame per step) and a keyframe sheet next to the video. You or your agent can review the take without watching it.

| `steps.jpg`                                                           | Keyframe sheet                                                             |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| ![One labelled frame per step of the hero take](docs/media/steps.jpg) | ![Frames sampled across the finished hero video](docs/media/keyframes.jpg) |

## A scenario in 20 lines

An exported scenario is plain TypeScript. Targets match accessibility roles and names instead of brittle DOM paths:

```ts
import { defineScenario } from "screenplay-video";

export default defineScenario(
  {
    name: "hero",
    viewport: { width: 1280, height: 720, deviceScaleFactor: 2 },
    frame: { window: "macos", padding: 56, background: "aurora", tilt: true },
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
    await s.stopRecording();
  },
);
```

Read [docs/scenarios.md](docs/scenarios.md) for auto-zoom, slow waits, logins, redaction, clean pages, chapters, and deterministic capture.

## Documentation

| Guide                                                                            | What it covers                                                                                                            |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| [Screenplay 0.8.0 release post](docs/releases/v0.8.0.md)                         | Full tour of v0.8 features with GIFs, MP4s, and code examples                                                             |
| [Terminal and code surfaces](docs/terminal-code.md)                              | Native PTY shells, pre-capture secret masking, `.cast` playback, and syntax-highlighted diffs                             |
| [Benchmarks and Blood GPU engine](docs/benchmarks.md)                            | Why Blood, 9-package Metal architecture, full M5 Pro and M1 Pro tables, `fframes` comparison, reproduction                |
| [Rehearsing and MCP](docs/rehearsing.md)                                         | CLI commands, numbered views, code-mode scripts, MCP tools, review sheets                                                 |
| [Scenarios](docs/scenarios.md)                                                   | Camera, smart auto-zoom, lapses, spinners, logins, redactions, clean pages, phones, chapters, Linux deterministic capture |
| [Desktop apps (Electron and native)](docs/desktop-apps.md)                       | Hidden Electron recording, fuses, profiles, macOS AX and Windows UIA background recording                                 |
| [Styling, preview, and export](docs/styling-and-export.md)                       | Look config, Metal preview editor, logo and PiP, themes, SFX, voiceover, presets, formats, size limits                    |
| [Scenario API reference](skills/screenplay-scenarios/references/scenario-api.md) | Every session method, option, and scenario config key                                                                     |
| [Look config reference](skills/screenplay-look/references/look-config.md)        | Every render, look, overlay, and output config key with defaults                                                          |

## Run the examples

Serve the static demo app in [`examples/demo-app`](examples/demo-app) and record any scenario in [`examples/`](examples):

```bash
npm install
(cd examples/demo-app && python3 -m http.server 4383) &
node dist/cli.js record examples/hero.ts
```

Run `bun run examples:record` to record all examples and refresh [`docs/media`](docs/media).

## Limitations

- Desktop recording works on macOS and Windows. Linux supports web apps only.
- Native background mode relies on OS accessibility trees. Apps built on raw canvas expose few targets.
- Electron recording requires Electron's `EnableNodeCliInspectArguments` fuse. Check an app first with `npx screenplay doctor --app <path>`.
- Deterministic frame-by-frame capture runs on Linux only. Chromium lacks begin-frame control on macOS.
- Hidden inputs inside code editors and terminals do not appear in numbered views. Click the editor first, then type with no target.

## Credits and license

screenplay began as a fork of [takeone](https://github.com/atharvadeosthale/takeone) by Atharva Deosthale and continues independently.

MIT. See [LICENSE](LICENSE).
