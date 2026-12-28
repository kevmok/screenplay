---
name: screenplay-look
description: Restyle, edit, localize, compare, or re-export a screenplay take without recording again. Use for Preview Studio (Metal on Apple Silicon or cross-platform --web Studio), promote-edits back to .ts, launch-film motion craft (spring zoom physics, kinetic captions, dynamic shadows, backdrop parallax/grain, staggered title cards, live whip-pan/slide/zoom-through transitions, context cursors), brand kits, smart vertical reflow and safe zones, dual light/dark bundles, multi-language matrix renders (--locales, CJK/RTL), interactive HTML tours, MDX/Markdown guides, web player, A/B compare, App Store/Play presets, ProRes .mov, batch templates, plugins, audio, voiceover, redactions, and timing edits. For recording use screenplay. For scenario steps use screenplay-scenarios.
---

# screenplay looks

A take keeps its raw frames, an event log (`manifest.json`) and where each named element was (`layout.jsonl`). The cursor, camera, frame and overlays are drawn from them at render time, so a render changes them in seconds. Every look key with its default, the presets and the render flags are in `references/look-config.md`.

Check `npx screenplay render --help` for `--auto-zoom` and `--codec` before using the new look settings. Older versions can silently discard unfamiliar config keys.

## Render or record again

The screenplay skill's "After the review" decides between rehearsing, editing the scenario and rendering. Within a render, this is the line:

```
Is what should change read while recording?
├── The viewport size, the device scale (sharpness, 4K), the capture mode (dropped frames),
│   browser settings, cursor speed and typing pace (motion) → record again with the new
│   config. A render can't change them.
├── What happens on the page, or the zooms, captions and spotlights of takes still to record
│   → edit the scenario (screenplay-scenarios), then record again
└── Everything else: output size, fps, format, frame, window, device, cursor, keys, caption
    and callout style, cards, music, voiceover, loading speed-up, redaction style and boxes,
    and the zooms, captions and spotlights of this take → render. Never record again for these.
```

## Preview sheet (instant visual QA)

Before encoding even a draft MP4, inspect look and edit changes in **~60–150ms** with zero video encoding and zero FFmpeg:

```bash
npx screenplay preview-sheet <take> --config '{"frame":{"background":"aurora"},"edits":[{"cut":true,"at":2,"until":3}]}' --grid
```

Over MCP, call `screenplay_preview_sheet { dir, config?, count?, timestamps?, width?, columns?, grid? }`.

- **Never saves the look** (`manifest.json` / `take.json` stay untouched), so you can compare backgrounds, padding, device frames, crops, overlays, and `cut`/`freeze`/`speed` edits freely.
- Samples up to 16 key moments (default 9) preferring settled zooms, readable captions, and newly visible annotations, or accepts exact `--at` / `timestamps` seconds.
- Use `preview-sheet` first for visual layout and framing checks, `--draft` when you need to check motion and audio pacing, and full `render` (`screenplay_render`) when the look is settled.

## Draft, then render

`--draft` writes `<take>/draft.mp4` and `draft-keyframes.jpg` at half the video's size, at most 30 fps, without motion blur. On Metal, drafts decode large sources at the resolution the shot needs.

```
What is this render for?
├── Trying a look the user hasn't settled: background, padding, window, cursor, keys,
│   caption style, cards, an edit, a loading speed, a vertical or square crop
│   → --draft, with the look in --config. One draft per change; read draft-keyframes.jpg
├── The look is settled, or the file will be watched, attached or shipped
│   → the full render, with the --config of the draft the user chose
└── Judging what a draft leaves out: motion blur, text sharpness, 4K, a GIF's colours,
    a file's size or size limit, a lossless master → the full render
```

- **A draft never saves the look**, so the full render with the chosen `--config` is what keeps it. Never skip that render: without it, the next plain render goes back to the old look.
- **A draft keeps the video's timing**: every zoom, caption, card and cut starts and ends when it does in the video, so check an edit's timing on a draft.
- **A draft is one MP4.** It takes one `-o` (an `.mp4`) or one `--preset` at most. `--draft --preset vertical` drafts the vertical cut at 540x960, the quickest way to see what a crop cuts off. For a GIF, draft its look as an MP4, then render the GIF once, because its colours and size show only in the GIF.
- **`record --draft`** (`screenplay_record {file, draft: true}`) renders a draft instead of the video. Use it only when the look will change after the take, because a settled look still needs the full render on top.

## Edit in the Metal preview

Run `npx screenplay preview <take>` on any folder containing `manifest.json` (or `take.json`). On Apple Silicon Macs it launches the native Metal Preview Studio; on Linux, Windows, and Intel Macs (or anywhere with `--web`) it opens the browser-based Web Studio on `127.0.0.1` with zero external dependencies.

1. **Look:** pick from all 10 background presets, padding, corner radius, shadow, 3D tilt, corner logo, PiP video, and device frames (Desktop, Phone Dark/Light, Tablet Dark/Light).
2. **Timeline (5 lanes):** scrub and drag directly on Camera/Zoom, Captions, Spotlights, Callouts, and Temporal (`cut`, `freeze`, `speed`) lanes. Press `K` to add a zoom and click the stage to aim it; drag on the canvas to draw spotlight/callout boxes; set trim in/out with `[` and `]`. Press `Cmd+Z` / `Cmd+Shift+Z` (64-step history) to undo or redo.
3. **Save Look:** writes frame settings, overlays, and temporal edits atomically into `manifest.json` while leaving untouched and step-anchored edits intact. **Export MP4** writes `preview-export.mp4` via VideoToolbox (Metal) or FFmpeg (Web Studio).
4. **Promote back to code:** run `npx screenplay promote-edits <take> demo.ts` to preview the diff, then `--apply` to merge saved look and timeline edits cleanly into `defineScenario({ ... })`.

Use `screenplay render` for full multi-track audio mixes, batch formats, and multi-locale fan-out.

## Launch-film motion craft

All motion-craft keys render identically on both Skia and Blood Metal:

```
Which polish does the take need?
├── Snappier, physical camera movement → `zoom: { spring: "snappy" | "smooth" | "gentle" }`
│   (or `{ stiffness, damping, mass }`). Overrides cubic easing with damped harmonic physics.
├── Floating window depth during camera moves → `frame: { dynamicShadow: true }`
│   and `frame: { backdropMotion: { parallax: 0.2, grain: 0.12, animatedMesh: true } }`.
├── Word-by-word animated captions → `captions: { style: "kinetic" }`.
├── Staggered title card entrances → `cards: { entrance: "spring" | "slide-up" }`, plus
│   composable `badge`, `logo`, `ctaLabel`, `ctaUrl`, and `align: "left" | "center"`.
├── Live chapter transitions (no black hold) → `chapters: { transition: "whip-pan" | "slide" | "zoom-through" }`.
└── Context-aware pointer shapes → `cursor: { variant: "arrow" | "pointer" | "ibeam" | "grab" | "grabbing" }`.
```

Never stack high `frame.tilt` (>8 deg) with `frame.backdropMotion.parallax` >0.4 on dense text screens, because combined parallax and tilt reduce small-font legibility.

## Non-video exports and A/B comparisons

Every recorded take already holds click boxes, layout labels, captions, callouts, and redacted frames. Never re-record to make docs, tours, or comparisons:

```
What artifact does the audience need?
├── Clickable self-serve walkthrough (docs, sales, onboarding)
│   → `npx screenplay export-tour <take> -o tour.html` (or `render <take> --format tour`).
│     Emits one zero-dependency HTML file with pulsing click hotspots, tooltips, keyboard
│     navigation, chapter pills, optional `--cta-label`/`--cta-url`, and `--sidecar` folder mode.
├── Annotated Markdown or MDX step guide (Mintlify, Starlight, Docusaurus, RAG/LLMs)
│   → `npx screenplay render <take> --format mdx -o guide.mdx` (or `--format md`).
│     Writes `<Steps>` blocks, redacted annotated WebP stills, and synthesized `alt` text.
├── Embeddable chaptered web player (`<screenplay-player>`)
│   → `npx screenplay render <take> --format player -o player.html` (+ `timeline.json`).
└── Before/after A/B comparison of two takes (perf win, redesign, bug fix)
    → `npx screenplay compare <takeA> <takeB> --mode split|wipe|stack --sync start|stretch|step:<name> --timers --labels "Before,After" -o compare.mp4`.
```

## Brand kits, dual light/dark, and smart vertical reflow

- **Centralize brand styling in `screenplay.config.ts` or `screenplay.brand.json`** instead of repeating `theme` and `frame` across scenarios. Import tokens directly from W3C DTCG JSON, CSS custom properties, or Tailwind v4 `@theme` via `importDesignTokensFile()`. Select a kit with `--brand <name>`.
- **Dual light/dark bundles:** run `npx screenplay record demo.ts --themes light,dark` to capture both schemes and emit a `prefers-color-scheme` HTML embed bundle.
- **Smart vertical reflow (`9:16`, `1:1`, `4:5`):** set `frame: { reflow: "auto" | "track-element" | "contain-branded", safeZone: "reels" | "shorts" | "tiktok" | "linkedin" }`. Always set `safeZone` for vertical social posts so captions and corner logos never hide under platform UI buttons.
- **Enforce brand rules in CI:** run `npx screenplay lint <take-or-scenario> --strict-brand` to exit non-zero on WCAG contrast failures (<4.5:1), non-allowlisted colors/fonts, logo/PiP overlap, or safe-zone collisions.

## Multi-language localization (`render --locales`)

Record once in the base language, then render every target locale from the same raw take:

```bash
npx screenplay render <take> --locales all           # or --locales en,de,ja,ar
npx screenplay render <take> --locale ja -o demo-ja.mp4
```

- **Supply a fallback font stack (`theme.font: ["Inter.woff2", "NotoSansJP.ttf", "NotoSansArabic.ttf"]`)** when rendering CJK or RTL locales, because Inter lacks CJK and Arabic glyphs and single-font renders fail missing letters.
- **Keep `--locale` single-language renders non-destructive:** `--locale` never overwrites `manifest.json`'s base look. Subtitles automatically apply BiDi isolation (`LRI`/`RLI`/`PDI`) and CJK reading-speed checks.

## Store presets, ProRes, batch templates, and plugins

- **App Store and Google Play deliverables:** use `--preset appstore-iphone-69` (886x1920), `appstore-iphone-55` (1080x1920), `appstore-iphone-47` (750x1334), `appstore-ipad-13` (1200x1600), `play-promo` (1920x1080), or `play-feature-graphic` (1024x500). All six render frameless (no device bezel) at 30 fps to pass store review. For App Store ProRes submission, pass `-o preview.mov -c '{"output":{"codec":"prores"}}'`. For device-framed marketing clips with full-bleed mobile apps, use `frame.device: { statusBarMode: "overlay", time: "9:41", battery: 100 }` and `frame.tilt: true`.
- **Batch rendering:** run `npx screenplay render-batch template.ts --data rows.jsonl --out-dir batch-out` (`--dry-run` validates rows and cache groups before recording). Shared `captureKey` groups record once and cache in `.batch-cache`.
- **Plugins (ABI v1):** load SHA-256-verified custom presets, exporters, RGBA overlay layers, frames, cursors, or capture drivers with `--plugin ./my-plugin.js` (or `plugins: [...]` in config).

## Which file

Ask where the video will be watched, then walk this tree. Each leaf is a preset (`references/look-config.md`, "presets", lists what each sets).

```
Where will it be watched?
├── Inline in a README, issue, pull request or web page, playing with no click
│   ├── Readers may open it in Safari 15 or older, an email, or outside a browser
│   │   → --preset readme (GIF). Safari before 16 shows only a WebP's first frame.
│   ├── The user asks for a GIF by name → --preset readme; gifski only as below
│   └── Otherwise → --preset webp. About a third of the GIF's bytes and sharper, so a take
│       up to about 60 s fits GitHub's 10 MB where a GIF fits about 20 s.
├── Attached to a GitHub issue or pull request, with sound or over 20 s
│   → --preset github: an MP4, 1920x1080 at 30 fps, under the 10 MB a free plan attaches
├── YouTube, X, a website, a slide → the default MP4, or --preset landscape when the
│   take's saved look is another shape
├── Shorts, Reels, TikTok, Stories → a take recorded at a phone size: --preset phone;
│   any other take: --preset vertical. Walk "Window, device or crop" first
├── Instagram or LinkedIn feeds → --preset portrait (4:5), because both are watched on phones
├── A feed that shows squares → --preset square (1:1)
└── An editor, for cuts or a voice recorded by a person → a lossless master (Masters, below)
```

- **Several places → one file each, from one render.** Never pick one shape for all: a 16:9 video in a 9:16 feed plays as a letterbox a third of the screen high.
- **Unsure between GIF and WebP** → render both with `--preset readme --preset webp`. Compare size and legibility.
- **The take has captions and goes to YouTube, LinkedIn, a `<video>` or a translator → also write subtitles** (Subtitles, below), because those players let viewers turn captions on, and a translator works from the text.

## Render a take

```bash
npx screenplay render <take> -o <take>/demo.mp4 --preset readme --preset vertical
```

- **Each `-o` and each `--preset` is one file**, all from one command. `--preset name` writes `<take>/<name>.<format>`; `--preset name=path/file.mp4` names the file. The extension picks the format: `.mp4`, `.webm`, `.gif`, `.webp`, or `.vtt` and `.srt` for subtitles.
- **The take remembers its look, and a preset is never part of it.** A full render saves look overrides, including `--auto-zoom`, `--codec` and `--encoder`, in `manifest.json` (`take.json` for chapters), and the next render starts from them. A preset applies only to its own file, so after `--preset vertical` a plain render is still 16:9.
- **Several files that differ in more than shape** (a dark and a light background, a master and a shareable file) → one render each, each with `--reset-look`, its whole look and its own `-o`, because a render merges its flags into the saved look and never removes one. Run the take's main look last, because the last render's look is the one saved.
- **Check the keyframe sheet of every file** the JSON lists, because a vertical or square cut can crop away what the 16:9 sheet shows.
- To make every take of a scenario write the same files, put them in its config: `outputs: [{}, { preset: "readme", file: "docs/media/demo.gif" }]` (`{}` is the default file).

## Codec and renderer

- For broad playback support keep the default H.264 MP4. Choose `--codec hevc` for an H.265 MP4 when the destination accepts it. `output.codec` takes `"h264"` or `"hevc"`. WebM uses VP9.
- Leave `output.encoder` at `"auto"` for VideoToolbox where available. `--encoder x264` keeps Metal compositing and uses software libx264 or libx265, depending on the codec. A size cap forces software encoding. `--encoder videotoolbox` warns if it can't use hardware.
- On Macs with Apple silicon, `screenplay-gpu` composites MP4, WebM, animated WebP and GIF on Metal. Lossless MP4, unsupported settings and platforms without the binary use Skia. Check `npx screenplay doctor` or run with `SCREENPLAY_RENDERER=blood` for the fallback reason.

## GIF and WebP size

Every GIF and WebP is held to 10 MB, GitHub's image limit: one that comes out larger is made again at a lower frame rate and size until it fits. A GIF costs about 0.5 MB a second at the defaults (960 px, 20 fps), a WebP about 0.15 MB.

```
Before rendering, how long is the take?
├── Up to 15 s, or a WebP up to 60 s → render it
└── Longer → tell the user the GIF will come out under 720 px or 12.5 fps, and offer a
    shorter take (trim waits or cut beats; screenplay-scenarios) or a WebP or MP4

After rendering, what does the file's entry in the JSON say?
├── 720 px wide or more, and 12.5 fps or more → ship it
├── Below either → too long for a GIF: text below 720 px is too small to read, and under
│   12.5 fps the cursor stutters. Cut the scenario under 15 s and record again, or ask
│   whether --preset webp or --preset github will do
└── A warning says it is still over the limit → the smallest file is kept. Cut the take,
    or ship a WebP or MP4
```

- **Never use `--fps` for a GIF or WebP.** It sets the video's rate, does nothing to the GIF, and is saved for the next MP4. Use `output.gif.fps` or `output.webp.fps`, at most 50, because browsers play a faster GIF in slow motion.
- **Record a GIF's take with a 1280x720 viewport** (`viewport: { width: 1280, height: 720, deviceScaleFactor: 2 }`, or `record --viewport 1280x720`). At 960 px, 14 px text from a 1920-wide page is about 6 px tall and blurs; from a 1280-wide page it is about 9 px. The viewport is capture, so an existing take can't change it.
- **For a GIF that plays once**, set `output.gif.loop: false`. `output.gif.colors` sets the palette size from 2 to 256. Both work with Metal's built-in SIMD GIF encoder. Metal retries oversized GIFs and WebPs in process using cached frames.
- **For a different GIF palette**, `output.gif.encoder: "gifski"` uses an external encoder and ignores `colors`. Check `gifski --version` first.
- **Keep `webp.quality` at 80 or above** (75 shows blocks in a gradient), and never set `webp.lossless` for a README, because it comes out larger than the GIF.
- **A WebP needs the ffmpeg screenplay ships.** With `FFMPEG_PATH` pointing at one without libwebp (Homebrew's), the render fails before drawing: unset it.
- **`output.maxBytes` in `--config` is saved with the look**, so it applies to every later file of that take. To limit one file, use a preset that sets it (`readme`, `webp`, `github`). `maxBytes: false` lifts the limit, only for a file never shown on GitHub.

## Subtitles

- `-o <take>/captions.vtt` (or `.srt`) writes the captions alone, in under a second. `output.subtitles: ["vtt", "srt"]` writes them next to every video of that render (`demo.mp4` and `demo.vtt`).
- **WebVTT for the web** (a `<track>`, most upload forms), because a browser's `<track>` reads only WebVTT; **SRT** only when a form or editor refuses VTT.
- **Write subtitles in the same render as their video, with the same `edits` list**, because cues follow the video's clock and its edited captions, and a different `fps`, cards or edits change the clock.
- **Hand the file over as captions viewers turn on, never as forced subtitles**, because the captions are already drawn into the video and a player showing both shows each twice.
- Without captions, a render warns and skips the subtitle file. A subtitles-only render fails. Add captions with `edits` or in the scenario.

## Window, device or crop

```
What size was the take recorded at? (manifest.json "viewport")
├── A phone's (short side 600 CSS px or less, as viewports.phone records)
│   ├── 9:16 → --preset phone: the phone fills a 1080x1920 frame
│   └── 16:9 → frame.device "phone" at 1920x1080: the phone stands in the middle
├── A tablet's (viewports.tablet) → frame.device "tablet", 1080x1920 upright, 1920x1080 on its side
└── A desktop's
    ├── 16:9 → window "macos" when the video visits more than one page, else the bare page
    └── 9:16, 1:1, 4:5
        ├── The action sits in one narrow area (a form, a sidebar, a button)
        │   → --preset vertical, square or portrait: a fill crop that follows the cursor
        └── The action spreads across the width, and the app has a phone layout
            → record a phone take (screenplay-scenarios, "Phone and tablet takes"),
              because a crop of a wide page cuts off text
```

- **Never put a device on a desktop take.** Its screen shows the desktop layout shrunk until the text is unreadable, and the render warns with the take's viewport.
- **A fill crop draws no window, no padding and no device**, and holds on a zoom's target while the zoom is on. Its first frame shows the viewport's centre, where the cursor starts, and text wider than the column is cut off: check its keyframe sheet for both. For a phone take's 9:16 file use `--preset phone`, never `vertical`.
- **A device replaces the window** and ignores `borderRadius`. The camera zooms on its screen and the body stays still, so a zoom never pushes the phone out of the frame.
- **Keep the dark body** unless the brand or a light background calls for `{ "color": "light" }`, because the black bezel outlines the screen against a white page.
- **Keep the status bar** (`statusBar: true`), because it holds the camera cutout, which otherwise covers the page's header. Turn it off only for a page that pads for a status bar itself (`env(safe-area-inset-top)`).
- **Leave `cursor.style` at `"auto"`**: a take recorded with touch gets a touch indicator, because an arrow on a phone's screen tells the viewer it is a desktop browser pretending.
- **Show a phone take's GIF 320 px wide in a README** (`<img src="…" width="320">`), because a full-width 9:16 GIF fills two screens.

## Follow clicks and typing

`zoom.auto` defaults to `false`. Try `npx screenplay render <take> --auto-zoom --draft`. The camera groups nearby actions, fits controls from the layout log and pans between them. Manual zooms win. Check each group before adding numbered edits.

To tune the planner, omit `--auto-zoom` and use `-c '{"zoom":{"auto":{"onClicks":false,"onTyping":true,"scale":1.6,"padding":24,"dwell":1.4,"minGap":0.8}}}'`. This follows typing alone. `padding` is in CSS pixels. `dwell` and `minGap` are seconds. Repeat the chosen flags without `--draft` to save.

## Fix a zoom, caption, spotlight or callout

When a zoom, caption, spotlight, callout, or pacing segment (`cut`, `freeze`, `speed`) of a recorded take needs changing, fix it in the look's `edits`. Never record again for it: the frames hold the whole page, and `layout.jsonl` says where every named element was after each step. Over MCP, use `screenplay_frame`, `screenplay_edits` (which validates, saves to `manifest.json`/`take.json`, and returns an instant preview sheet), `screenplay_preview_sheet`, and `screenplay_render`. Always these three steps:

1. **Look.** `npx screenplay frame <take> --at <seconds>` (or `screenplay_frame { dir, at }`) at the moment the user means. It writes `<take>/frame-<at>s.png` (the page as captured, a grid in CSS pixels, the camera's view dashed in cyan, the spotlight in yellow, each callout's element in orange) and prints the numbered `zooms`, `captions`, `spotlights`, `callouts` and `temporal` edits, the `timeline` of steps, and the `elements` on screen, as an edit names them: `group "Live deployment" 295,223 566x70`. Its `callouts` are the ones on screen then, each with its element's box at that moment. Every render prints the same lists, all its callouts among them, without `elements`.
2. **Edit.** One entry in the look's `edits` list for each change:

```
What is wrong?
├── Timing / pacing (temporal edits)
│   ├── dead time or a glitch to cut  → { "cut": true, "at": 2, "until": 4 } (or "step" / "hold")
│   ├── viewer needs longer to read   → { "freeze": true, "at": 3.5, "hold": 2 }
│   └── span too slow or too fast     → { "speed": 4, "at": 5, "until": 15, "ramp": 0.3 }
├── A zoom
│   ├── shouldn't be there         → { "zoom": 2, "remove": true }
│   ├── frames the wrong thing     → { "zoom": 2, "box": { "role": "group", "name": "Live deployment" } }
│   ├── too tight or too loose     → { "zoom": 2, "scale": 1.8 }. Lower shows more of the page;
│   │                                 "slightly" is 10 to 15% (2.07 → 1.8)
│   ├── wrong moment or length     → { "zoom": 2, "step": 3, "hold": 2.5 }, or "at" and "until"
│   └── missing                    → { "zoom": { "role": "group", "name": "Build results" }, "step": 3, "hold": 2.5 }
├── A caption
│   ├── wrong words                → { "caption": 1, "text": "Every branch gets a preview" }
│   ├── wrong moment or length     → { "caption": 1, "step": 2, "hold": 3 }, or "at" and "until"
│   ├── shouldn't be there         → { "caption": 1, "remove": true }
│   └── missing                    → { "caption": "Promote a preview to production", "step": 1 }
├── A spotlight
│   ├── lights the wrong thing     → { "spotlight": 2, "box": { "role": "region", "name": "Preview deployments" } }
│   ├── wrong moment or length     → { "spotlight": 2, "at": 5, "until": 7.4 }
│   ├── shouldn't be there         → { "spotlight": 2, "remove": true }
│   └── missing                    → { "spotlight": { "role": "group", "name": "Build results" }, "at": 5.2, "until": 7.5 }
└── A callout
    ├── wrong words                → { "callout": 1, "text": "Your balance" }
    ├── label covers something     → { "callout": 1, "side": "bottom" }
    ├── arrow should be a box      → { "callout": 1, "style": "box" }
    ├── points at the wrong thing  → { "callout": 1, "box": { "role": "button", "name": "Redeploy" } }
    ├── wrong moment or length     → { "callout": 1, "step": 3, "hold": 2 }, or "at" and "until"
    ├── shouldn't be there         → { "callout": 1, "remove": true }
    └── missing                    → { "callout": { "role": "button", "name": "Redeploy" }, "text": "Ship it again", "step": 4, "hold": 2 }
```

3. **Check and render.** Over MCP, `screenplay_edits { dir, add: [...] }` validates, saves, and returns an instant ~60ms preview sheet; then call `screenplay_render { dir }` when settled. Over CLI, check with `npx screenplay preview-sheet <take> --config …`, then render a draft or final file:

```bash
npx screenplay render <take> --draft --config '{"edits":[{"zoom":2,"remove":true},{"zoom":{"role":"group","name":"Live deployment"},"at":8,"until":10.5}]}'
```

- **Name an element, never a box, when `frame` lists `elements`.** A named zoom is fitted as `s.zoom()` fits one, and a named spotlight or callout follows its element; a box is a measurement you can get wrong. Copy the role and name exactly, with `nth` when it has one. A box is for a take without `layout.jsonl` (0.3.0 and earlier) or for part of an element; read it from `frame`, edge to edge within 10 px.
- **Start at a `step` when the moment is a step** (its number, a mark's name, or words of it), because the step's time is exact. Use `at` for a moment inside a wait.
- **`hold` and times are seconds of video**, unlike `s.caption()`'s ms. A zoom the user wants for N seconds gets `until` = `at` + 0.7 + N, because the camera takes 0.7 s to move in, and never less than 1.5 s after `at`.
- **Read times from the JSON, never from an edited or voiced video's keyframe sheet.** Times are seconds into the video as it renders without edits or a voiceover, the clock the JSON lists and `frame --at` use; edits and a voiceover can lengthen the video itself.
- **Settle `loading`, `idleTrim` and `zoom.auto` before writing edits.** A new loading speed moves every later moment of the video, and automatic zoom settings renumber the automatic zooms, while an edit keeps its `at` and its number.
- **Pass every edit the take should keep in each render**, because `edits` replaces the whole saved list. `"edits": []` drops them all.
- **A look saved by a pre-release build may still call the list `camera`**, and the render then fails with `renderConfig.camera is now called "edits"`. Rename the key in the take's `manifest.json` (`take.json` for a take recorded in chapters) and keep the list, because `--reset-look` drops the rest of the saved look with it.
- **In a take recorded in chapters, name the chapter in every edit**: `{ "chapter": 2, "zoom": 1, "remove": true }`, with times within the chapter, and `frame --chapter 2 --at 4.5`.
- **An element the render can't find fails it**, with the closest names on screen then and when the element is on screen: take a name from that list, or move the edit there. Record again only when the element is never on screen.
- Overlaps, auto zooms and every other refusal are in `references/look-config.md` ("edits").

## Hide private data

What to redact, and why the take folder is never shared, are screenplay-scenarios ("Private data"). At render time:

```
What is showing that must not?
├── An element the take redacted: too weak, or the wrong style
│   → "redact": { "style": "solid" } or a higher "amount"
├── Something the take never redacted, and it stays put
│   → "redact": { "boxes": [{ "box": { "x", "y", "width", "height" }, "from": 2, "until": 9 }] },
│     read off `screenplay frame <take> --at <s>`
├── Something the take never redacted, and it moves (a scroll, a list that loads)
│   → a box doesn't follow it: add the target to the scenario's redact and record again
└── Not sure what is covered → render once with "redact": false to a file of its own
    (-o check.mp4), look, and delete that file. It is never saved as the look.
```

- **Box the text with 10 px to spare on each side**, because the grid is read by eye and a box 2 px short leaves the edge of a letter. Start `from` 0.5 s before the first frame the data shows and end `until` 0.5 s after the last, read with `frame --at` at both ends.
- **`solid` for figures whose size is private** (balances, P&L), because a blur keeps the width of the digits.

## Loading spinners

The render plays each span a loading indicator was on screen for 1 s or more 4x faster, easing into and out of the pace, because a spinner says "working" in a fraction of a second and seconds of it read as the video stalling. The render log says `Sped up N loading spans 4x: …`, and `timeline` lists each span.

```
How does the spinner look in the video?
├── Fine → leave it
├── It sits there too long → does the render's `timeline` list a `loading xN` span at that moment?
│   ├── Yes, x4 → "loading": { "speed": 8 }: a 24 s span plays in 3 s instead of 6
│   ├── Yes, x8, and still too long → a render can't shorten it further (below). Tell the
│   │   user, and offer s.trim around that wait in the scenario and a new take
│   │   (screenplay-scenarios, "How a wait plays")
│   ├── No, and the saved look has "loading": false → "loading": { "speed": 4 }
│   └── No span at all: the wait is in s.keep, or the indicator isn't one the take logs
│       (a spinner, a skeleton, aria-busy, a progress bar), or the take predates the speed-up
│       → a render can't shorten it. Tell the user, and offer s.trim and a new take
├── It whips by so fast the result looks like a jump → "loading": { "speed": 2 }
├── The pace change shows as a lurch → "loading": { "ramp": 400 }
└── The loading is the point of the beat (a build the viewer watches) → "loading": false,
    or s.keep around that wait in the scenario to keep the speed-up everywhere else
```

- **Never set `speed` above 8.** At 60 fps a spinner turning once in 0.8 s moves 60° a frame at 8x; past that its turns read as flicker, not speed.
- **Leave a spinner under 1 s in real time** (`minDuration`), because speeding it up saves a few hundred ms and makes the page look like it skipped. Lower `minDuration` only when a take has many back to back.
- A wait the scenario wrapped (`s.lapse`, `s.trim`, `s.keep`) keeps its own edit, so `loading` changes nothing there.

## Frame, cursor, keys and overlays

- **Window `"macos"` when the video visits more than one page**, because the address in its bar tells the viewer where they are. Otherwise leave it off: the bar takes 4% of the height.
- **No frame** (the page edge to edge): `padding: 0, borderRadius: 0, shadow: false`.
- **Cursor `large` for any video watched on a phone**, because the default 36 px at 1080p is a speck there. The crop presets already set it.
- **Keys `platform: "windows"` when the app's users are on Windows**, so the overlay reads Ctrl and Alt, not ⌘ and ⌥.
- **Captions `position: "top"` when the action sits in the bottom third**, because a bottom caption covers it. Caption and callout text are scenario steps, not look keys; in a recorded take, change them with an edit ("Fix a zoom, caption, spotlight or callout").
- **Callouts `fontSize` 34 or more for a phone**, because 28 px at 1080p is about 8 px tall there.
- **Leave a label's side to the render** unless the user says one covers something: without a `side`, it goes where it covers the least of the page, which only a take with `layout.jsonl` can tell. Then give that callout a `side` with an edit, because a side is kept whenever it fits.
- **`callouts: false` when the user will add labels in their own editor**, because drawn-in labels can't be moved there. It is saved with the look, and `callouts: {}` brings them back.

### Background, tilt and corner overlays

Try `-c '{"frame":{"background":"aurora","tilt":true}}'`. `frame.background` takes a named gradient, a CSS colour or gradient including `oklch()`, `oklab()` and `color-mix()`, or an image. `frame.tilt` follows zooms and pans. Use `{ maxDeg: 3, perspective: 1400 }` for a smaller tilt. Device frames stay flat.

```json
{
  "frame": {
    "logo": { "path": "mark.png", "position": "top-left" },
    "pip": { "path": "webcam.mp4", "shape": "squircle", "volume": 0.8 }
  }
}
```

`frame.logo` and `frame.pip` also accept bare paths. Both default to the bottom right. Check they leave controls and labels visible. PiP defaults to a circle. `startAt` skips seconds of the source clip and its audio together. Set `volume: 0` to mute it. See [frame options](references/look-config.md#frame) for presets, paths and dimensions.

## A brand's font and colours

`theme` sets one brand for every overlay (keys and defaults in `references/look-config.md`, "theme"). Set it from what the user gives:

```
What did the user give?
├── A brand guide, a font file or brand colours → theme. Put each value in its own key:
│   the font file in font, the primary or link colour in accent, the label background in
│   surface, its text in text, the guide's button or card radius in radius
├── A colour for one overlay only ("make the arrows blue") → that overlay's key
│   (callouts.color), because the theme would change the others too
├── A font name, no file → ask for the file (.ttf, .otf, .woff, .woff2), because a render
│   never reads installed fonts: it would differ from machine to machine
└── Nothing about a brand → leave theme out. Inter, white on dark glass and the amber
    arrow read on light and dark pages
```

- **Keep the font file in the project and give a relative path in the scenario's config**, because a scenario's path is found from its own folder, so the take renders the same in CI.
- **A light `surface` needs a dark `text`**, and the other way round. Read the render's `warnings`: a contrast warning means viewers will struggle to read the labels, so change one colour and render again.
- **A font warning that names symbols is fine; one that fails on letters is not**: give a font that covers the take's language, or drop `font`.
- **Title cards keep white text** on `frame.background`. With a light background, tell the user, because the card's text can't change colour yet.
- **Render a `--draft` to try a theme** and read `draft-keyframes.jpg` for the labels, then the full render to save it.

## Title cards, music and chapter transitions

```json
{
  "cards": {
    "intro": { "title": "Acme", "subtitle": "Deploys in seconds" },
    "outro": { "title": "Try it at acme.dev" }
  },
  "audio": { "music": "bed.mp3", "musicVolume": 0.35 },
  "chapters": { "transition": "card" }
}
```

- **A title has five words or fewer and a subtitle one line**, because a card is on screen for 2.4 s. `"intro": false` removes a card an earlier look added.
- **Keep `musicVolume` at 0.35 or lower under a voice**, so the voice stays on top. A relative music path is read from the folder `render` runs in, then the take folder.
- **For click and keystroke sounds**, set `audio.clicks` and `audio.keys` to `true` or `{ style, volume }`. Both default to off. Clicks can be `"subtle"` or `"crisp"` and keys `"soft"` or `"mechanical"`. The renderer synthesizes them without files for MP4 and WebM.
- **For a chapter progress bar**, set `chapters.progressBar: true`. Use `{ position: "top", labels: true }` to keep it above bottom captions and name the current chapter.
- **A take recorded in chapters** with at least three chapters of 10 s each also gets a YouTube chapter list. Choose `chapters.transition` for the joins.

```
Which transition?
├── A walkthrough or training video with named sections → "card": a title card with the
│   next chapter's name, 2.4 s. Keep chapter names to five words for the same reason.
├── One continuous flow, split only so a failure costs less → "cut", the default
└── Chapters that start on another page → "fade": a 500 ms crossfade, softer than a cut
    between unlike pages
```

## Voiceover

A voiceover speaks the take's captions and `s.say()` lines at render time, on this machine. Turn it on only when the user asks for narration, a voiceover or spoken captions, because it lengthens the video and puts a voice on it they did not choose.

```
Which engine?
├── macOS → --voiceover, and --voice <name> from `say -v '?'` (Samantha, Daniel, Karen…)
├── Linux, Windows, CI, or a better voice than say's → voiceover.command, a local TTS that
│   writes {out}: "piper --model ~/voices/en_US-amy-medium.onnx --output_file {out}" or
│   "espeak-ng -w {out}". Ask the user which is installed and where its voice model is
└── Neither → tell the user. A voiceover render fails there, naming both
```

```bash
npx screenplay render <take> --voiceover --voice Samantha
npx screenplay render <take> -c '{"voiceover":{"command":"piper --model ~/voices/en_US-amy-medium.onnx --output_file {out}","rate":190}}'
```

- **Never send captions or narration to a cloud TTS or an API**, even when the user has a key, because a take's words describe their unreleased product and the voiceover is local by design. Never install an engine or download a voice model: name the step and let the user do it. For a cloud or human voice, render a lossless master and voice it in an editor.
- **Never wrap the command in `sh -c` or `bash -c`.** screenplay runs it without a shell and passes the line on stdin, or as one argument at `{text}`; through a shell, a caption with a quote or `$(` would run as a command.
- **A voiced video runs longer**: a line that needs more time than the take leaves holds the video still until it ends. Read `durationMs`. To speak over action instead, the scenario waits after the line (screenplay-scenarios) and the take is recorded again.
- **`rate` 170 to 200 words a minute**, because faster is hard to follow over a moving screen.
- **`"captions": false` speaks only the `s.say()` lines**, for a take whose captions are labels, not sentences.
- **Ship a voiced video as an MP4 or WebM**, because a GIF or WebP leaves the voiceover out and plays without its holds. Subtitle files follow the voiced timing.
- **Listen before shipping.** A TTS mispronounces product names: respell one with an edit (`{ "caption": 2, "text": "…" }`), or narrate it with `s.say()` and `"captions": false`.
- The voiceover is saved with the look; `-c '{"voiceover":false}'` turns it off. Clips are cached in `<take>/voiceover/`: delete that folder after replacing a voice model at the same path.

## Sharpness, 4K and masters

- **For 4K output, record again** with `output: { width: 3840, height: 2160 }` and `deviceScaleFactor: 3` (`--dpr 3`), so zooms still have pixels to show. Device scale is capture, so a render can't raise it.
- **On Linux, consider deterministic capture** (next section). For a software screencast, try `--dpr 1.5` to reduce frame drops on scrolling pages.
- **`output.lossless: true` only for a master handed to an editor.** It is several times larger and its H.264 doesn't open in Safari or QuickTime, so never send it as the shareable video. Render it alone with `--reset-look` and its own `-o`, then give the next shareable render `--reset-look` too, because the saved look now has lossless on.
- **Turn motion blur off** (`output.motionBlur.enabled: false`) only for a still-frame export, or when text must stay crisp during camera moves.

## Screencast or deterministic capture

`capture.mode` is capture: set it in the scenario's config, or `record --config '{"capture":{"mode":"deterministic"}}'`, and changing it means recording again. The default screencast takes the frames Chromium paints on its own clock, and loses the ones it can't encode in time. Deterministic capture has Chromium draw one frame for every 1/60 s of the page's time, and runs the page's timers, animations and video only between frames, so no frame is lost and the take records slower instead.

```
Which capture mode?
├── The take records on macOS, with --headed, or with --chromium / browser.executablePath
│   → "screencast". Only Chromium's headless shell on Linux draws frames on demand: `record`
│     refuses "deterministic" anywhere else, and `npx screenplay doctor` reports
│     `deterministicCapture` for the machine.
├── Linux, and the take shows motion that runs on its own: scrolling, a progress bar, a canvas,
│   WebGL, a video, a CSS animation
│   ├── The video shows a wait on a real server (a deploy, an upload) at its real length
│   │   → "screencast". In a deterministic take a request takes its wall-clock time, which is
│   │     less page time while frames are slow: recorded at half speed, a 20 s wait plays as 10 s.
│   └── Otherwise → "deterministic". Without a GPU the screencast left gaps of up to 133 ms in
│       the hero take and caught a WebGL page at 5.5 fps; deterministic capture kept a frame for
│       every 1/60 s of both.
└── Linux, and the page only changes when the cursor acts on it (forms, menus, dialogs)
    → "screencast". It records in real time, and a page that holds still between steps loses
      nothing to it.
```

- **Tell the user how long a deterministic take records before it starts,** because the take waits for Chromium to draw each frame: 1.4 times the take's length for the hero take, 4.3 times for a canvas page redrawn every frame, and 11 times for a WebGL scene drawn in software (Linux container, 18 cores, 2x). The record log's `Deterministic capture: … drawn in …s` line says what a take held.
- **Set `capture.fps: 30` when every file of the take is 30 fps or less** (`--preset github`, a GIF), because it draws half the frames: the WebGL take recorded in 49.6 s instead of 65.4 s. 60 is the default because the default video is 60 fps.
- **Give a deterministic scenario its own login** (`explore.setup` or `browser.storageState`), because it launches its own browser and never uses the session's tab: begin-frame control is set as Chromium starts and as a tab is made. Exported scenarios already log in themselves.
- **Record once more when a take warns "Chromium drew … frames without an image",** because the video holds the frame before at those moments, which shows as stutter. If the second take warns too, record with `"screencast"`: the page is one Chromium can't draw images of.
- **Wait on role and text targets in a deterministic take, never on a CSS selector,** because `s.waitFor({ text: … }, { timeout: 60000 })` counts 60 s of page time, as the video does, while a CSS-selector `waitFor`, `waitForURL` and `goto` count the wall clock, which runs ahead of page time while frames are slow, so their timeout ends early.

## Reference

`references/look-config.md`: every look key and its default, the presets, `outputs`, the render flags and the JSON a render prints, every edit and refusal, and the capture keys a render can't change.
