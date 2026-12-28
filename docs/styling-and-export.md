# Styling, preview, and export

Because screenplay keeps raw frames inside each take folder, you can restyle, re-edit, and export to multiple formats without recording again.

For every look key and default value, see [`skills/screenplay-look/references/look-config.md`](../skills/screenplay-look/references/look-config.md).

## Frame, backgrounds, and 3D tilt

![Ten built-in background presets and brand theme styles rendered on Metal](media/presets.png)

![Camera, 3D tilt, live redactions, smart callouts, chapter bar, corner logo, PiP video, and device frames rendered on Metal](media/features-grid.png)

![Aurora preset, 3D perspective tilt, dark macOS window, corner logo watermark, and circular PiP overlay rendered on Metal](media/showcase.gif)

```ts
frame: {
  padding: 96,
  background: "aurora",
  borderRadius: 16,
  window: { style: "macos", dark: true },
  tilt: true, // or { maxDeg: 3, perspective: 1400 }
}
```

- **Backgrounds.** Pass a CSS color, a gradient, an image (`{ image: "bg.png", fit: "cover" }`), or a preset name. Ten presets ship built in: `midnight`, `sunset`, `ocean`, `emerald`, `graphite`, `aurora`, `paper`, `slate`, `cobalt`, and `amber`. CSS Color 4 functions (`oklch()`, `oklab()`, `color-mix()`) work on both Skia and Metal.
- **Window chrome:** Use `"macos"`, `"minimal"`, `{ style: "macos", dark: true, url: true }`, `"native"` (keeps a native desktop app's title bar), or `false`.
- **3D perspective tilt:** `frame.tilt: true` tilts the page up to 5 degrees during zooms and pans. Cursor, ripples, and callouts track the tilted plane. Phone and tablet frames stay flat unless explicitly enabled on a device take.
- **Launch-film motion craft:** Set `zoom: { spring: "snappy" | "smooth" | "gentle" }` (or `{ stiffness, damping, mass }`) for damped harmonic camera springs, `frame: { dynamicShadow: true }` for velocity-coupled shadows, `frame: { backdropMotion: { parallax, grain, animatedMesh } }` for animated dithered backdrops, `captions: { style: "kinetic" }` for word-by-word accent captions, `cards: { entrance: "spring" | "slide-up" }` for staggered title/CTA cards, `chapters: { transition: "whip-pan" | "slide" | "zoom-through" }` for live overlapping chapter cuts, and `cursor: { variant: "arrow" | "pointer" | "ibeam" | "grab" | "grabbing" }` for context-aware cursor poses. All render identically on Skia and Blood Metal.
- **Motion blur:** Fast zooms and cursor moves blur across the shutter by default. Tune or disable it with `output.motionBlur`.

## Logo watermark and picture-in-picture video

```ts
frame: {
  logo: { path: "mark.png", position: "top-left", height: 36, opacity: 0.85, margin: 28 },
  pip: {
    path: "webcam.mp4",
    position: "bottom-right",
    size: 200,
    shape: "circle", // or "squircle"
    margin: 28,
    border: 3,
    borderColor: "rgba(255,255,255,0.88)",
    shadow: true,
    startAt: 2,
    volume: 1,
  },
}
```

- Paths resolve relative to the scenario folder. Both overlays default to `"bottom-right"`, so place them in separate corners when used together.
- The PiP clip starts at frame 0 (including behind intro cards) and disappears when it ends. `startAt` trims the start of the clip and its audio together.
- MP4 and WebM mix PiP audio in sync. Set `volume: 0` to mute it.

## Brand themes

`theme` styles callouts, captions, key pills, title cards, and the browser URL bar in one place:

```ts
theme: {
  font: "brand/Acme-Sans.woff2", // .ttf, .otf, .woff, or .woff2
  accent: "#2563eb",
  surface: "#fdf6e3",
  text: "#1c1917",
  radius: 8,
}
```

Every field is optional. Overlay-specific keys (such as `callouts.color`) override `theme`. Before drawing, render checks the font file and maps variable fonts to weights 500, 600, and 700. Pass an ordered font array (`theme.font: ["Inter.woff2", "NotoSansJP.ttf", "NotoSansArabic.ttf"]`) for CJK and RTL glyph fallback. Missing symbols like `⌘` fall back to Inter, and contrast below 4.5:1 prints a warning.

### Brand kits, dual light/dark, and smart vertical reflow

- **Brand kits:** Define reusable brand palettes, fonts, logos, and backdrops in `screenplay.config.ts` or `screenplay.brand.json`, or import design tokens from W3C DTCG JSON, CSS custom properties, or Tailwind v4 `@theme` with `importDesignTokensFile()`. Apply a kit with `--brand <name>`.
- **Dual light/dark bundles:** Run `npx screenplay record demo.ts --themes light,dark` to capture both schemes and write a `prefers-color-scheme` HTML embed bundle.
- **Smart vertical reflow and safe zones:** Set `frame: { reflow: "auto" | "track-element" | "contain-branded", safeZone: "reels" | "shorts" | "tiktok" | "linkedin" }` so narrow `9:16`, `1:1`, and `4:5` renders follow active elements, fall back cleanly on wide dialogs, and keep captions and logos clear of platform UI chrome.
- **Brand linting:** Run `npx screenplay lint <take-or-scenario> --strict-brand` in CI to fail on contrast violations, disallowed colors/fonts, logo/PiP overlap, or safe-zone collisions.

### Multi-language matrix renders

Render every language in your `i18n.catalog` from a single recorded take without re-recording:

```bash
npx screenplay render recordings/demo-<time> --locales all
npx screenplay render recordings/demo-<time> --locale ja -o demo-ja.mp4
```

CJK text wraps with `Intl.Segmenter`, RTL text shapes through CoreText on Blood Metal and Skia elsewhere, and WebVTT/SRT outputs automatically insert BiDi isolation marks and check locale reading speed.

## Restyle a take and render drafts

Render an existing take with new flags or `--config`:

```bash
npx screenplay render recordings/demo-<time> --reset-look --config '{"frame":{"background":"sunset","window":{"style":"macos","dark":true}}}'
npx screenplay render recordings/demo-<time> --draft --config '{"frame":{"padding":40,"background":"midnight"}}'
```

- Each non-draft render saves its look in `manifest.json`. Pass `--reset-look` to start fresh from the scenario's original config.
- `--draft` writes `draft.mp4` at half size, at most 30 fps, and without motion blur. It never overwrites your main video or saved look.

## Compare two takes

```sh
npx screenplay compare before after --timers --labels "v1,v2" --out race.mp4
npx screenplay compare before after --mode wipe --sync step:Checkout --out changes.gif --max-bytes 8MB
npx screenplay compare before after --mode stack --sync stretch --width 1080 --height 1920 --background ocean --json
```

Each take needs a `manifest.json` and a `frames/` directory. The default split view plays the recorded frames side by side in real time, skipping recording pauses and keeping loading waits. The shorter take holds its last frame with a Done badge. With `--timers`, each clock stops when its take ends.

Use `--sync step:Checkout` to align the first recorded step named Checkout or `s.mark("Checkout")` in each take. The take with the earlier step holds its opening frame until it can start. Use `--sync stretch` to slow the shorter take so both finish together.

The comparison applies each take’s redactions and leaves the source files unchanged. It writes a silent MP4, WebM, GIF or WebP and a JPEG keyframe sheet. The default paths are `compare.mp4` and `compare-keyframes.jpg` in the current directory.

```ts
import { compareRecordings } from "screenplay-video";

const { outFile, contactSheet } = await compareRecordings({
  takeA: "before",
  takeB: "after",
  labels: ["v1", "v2"],
  timers: true,
  outFile: "race.mp4",
});
```

## Interactive Preview Studio (Metal and Web)

![Interactive Metal preview editor showing live GPU canvas, Look, Cam & Trim, and Overlays tabs, and timeline scrubber](media/preview-editor.png)

Open any take in the interactive studio:

```bash
npx screenplay preview recordings/demo-<time>
npx screenplay preview recordings/demo-<time> --web --scenario demo.ts
```

On Apple Silicon Macs, `screenplay preview` launches the native Metal Preview Studio. On Linux, Windows, and Intel Macs (or anywhere with `--web`), it serves the zero-dependency HTML5 Web Studio on `127.0.0.1`.

- **Look tab:** All 10 background presets, padding, corner radius, shadow, 3D tilt, corner logo, PiP video, and Desktop / Phone / Tablet frames.
- **5-lane timeline:** Drag directly on Camera/Zoom, Captions, Spotlights, Callouts, and Temporal (`cut`, `freeze`, `speed`) lanes, press `K` and click to aim a zoom, draw spotlight/callout boxes directly on the canvas, set trim points with `[` and `]`, and undo/redo across 64 steps (`Cmd+Z` / `Cmd+Shift+Z`).
- **Save Look and Promote Edits:** **Save Look** writes changes atomically into `manifest.json` while keeping untouched and step-anchored edits verbatim. Run `npx screenplay promote-edits <take> demo.ts --apply` to merge saved look and timeline edits back into `defineScenario({ ... })`.
- **Export MP4:** Encodes `preview-export.mp4` via VideoToolbox (Metal) or FFmpeg (Web Studio). Use `screenplay render` for full audio mixes and multi-format exports.

## Render-time edits and instant preview sheets

Generate a quick multi-frame JPEG sheet for any look or edit change without encoding a video:

```bash
npx screenplay preview-sheet recordings/demo-<time> -c '{"edits":[{"caption":"Shipped fast","at":2,"hold":2}]}'
```

Inspect any single timestamp with a CSS pixel grid and list of named elements:

```bash
npx screenplay frame recordings/demo-<time> --at 4.5
```

Then remove, move, retime, or add zooms, captions, spotlights, callouts, and temporal edits (`cut`, `freeze`, `speed`) without re-recording:

```bash
npx screenplay render recordings/demo-<time> --config '{"edits":[
  {"zoom":2,"remove":true},
  {"zoom":{"role":"group","name":"Live deployment"},"step":3,"hold":2},
  {"caption":1,"text":"Every branch gets a preview"},
  {"callout":{"role":"button","name":"Redeploy"},"text":"Ship it again","step":4,"hold":2,"style":"box"},
  {"cut":true,"at":1.0,"until":2.2},
  {"freeze":true,"at":5.4,"hold":1.2},
  {"speed":3,"at":6.0,"until":9.0,"ramp":0.25}
]}'
```

Renders cache per-chapter and GOP segments in `<take>/.render-cache/`, so localized edits re-render only dirty ranges and stream-copy the rest. Set `SCREENPLAY_RENDER_CACHE=0` to disable caching.

## Audio: SFX, music, and local voiceover

- **Synthesized SFX:** Set `audio: { clicks: true, keys: true }` to synthesize tactile clicks (`"subtle"` or `"crisp"`) and keystrokes (`"soft"` or `"mechanical"`) directly from recorded events with zero audio files. Pass `{ style, volume }` to tune either track.
- **Background music:** Set `audio: { music: "bed.mp3", musicVolume: 0.25 }`. Music fades in and out and ducks automatically during speech.
- **Local voiceover:** Pass `--voiceover` (or configure `voiceover`) to speak captions and `s.say("...")` lines using macOS `say` or a local command such as [Piper](https://github.com/rhasspy/piper) or `espeak-ng`:

  ```bash
  npx screenplay render recordings/demo-<time> --voiceover --voice Samantha
  npx screenplay render recordings/demo-<time> -c '{"voiceover":{"command":"piper --model ~/voices/en_US-amy-medium.onnx --output_file {out}"}}'
  ```

  No audio or text leaves your machine. When a spoken line runs longer than the gap before the next step, screenplay holds the frame until speech ends. Clips cache inside `<take>/voiceover/`.

## Export formats, codecs, and presets

One render can write several outputs. Identical looks draw once:

```bash
npx screenplay render recordings/demo-<time> -o demo.mp4 --preset readme --preset webp --preset vertical
```

| Preset                 | Output                                                    |
| ---------------------- | --------------------------------------------------------- |
| `readme`               | GIF under GitHub's 10 MB limit (960 px, 20 fps)           |
| `webp`                 | Animated WebP under 10 MB, about a third of GIF size      |
| `github`               | 1080p, 30 fps MP4 under 10 MB                             |
| `landscape`            | 16:9 at 1920x1080 with the whole page in frame            |
| `vertical`             | 9:16 at 1080x1920, cropped to follow the action           |
| `square`               | 1:1 at 1080x1080, cropped to follow the action            |
| `portrait`             | 4:5 at 1080x1350 for Instagram and LinkedIn feeds         |
| `phone`                | 9:16 at 1080x1920 inside a phone frame                    |
| `appstore-iphone-69`   | 886x1920, 30 fps frameless App Store 6.9" iPhone preview  |
| `appstore-iphone-55`   | 1080x1920, 30 fps frameless App Store 5.5" iPhone preview |
| `appstore-iphone-47`   | 750x1334, 30 fps frameless App Store 4.7" iPhone preview  |
| `appstore-ipad-13`     | 1200x1600, 30 fps frameless App Store 13" iPad preview    |
| `play-promo`           | 1920x1080, 30 fps frameless Google Play promo video       |
| `play-feature-graphic` | 1024x500 frameless Google Play feature graphic            |

- **Interactive tours, MDX guides, and web player:** Export any take without re-recording using `npx screenplay export-tour <take> -o tour.html` (or `--sidecar`), `npx screenplay render <take> --format mdx -o guide.mdx` (or `--format md`), or `--format player -o player.html`.
- **MP4, ProRes MOV, codecs, and encoders:** MP4 defaults to H.264. Pass `--codec hevc` for H.265 with `hvc1` tags, or `-o preview.mov -c '{"output":{"codec":"prores"}}'` for QuickTime ProRes 422 HQ. Pass `--encoder auto|videotoolbox|x264` to choose hardware or software encoding (`x264` uses `libx264` for H.264 and `libx265` for HEVC).
- **WebM, GIF, and WebP:** `.webm` encodes VP9. GIFs default to pure-Blood `blood_gif` on Apple silicon (`output.gif.loop`, `output.gif.colors`, or `output.gif.encoder: "gifski"`). GIF and WebP default to a 10 MB `output.maxBytes` cap and automatically step down FPS and size to fit. Set `maxBytes: false` to disable the cap.
- **Batch rendering and Plugin ABI v1:** Run `npx screenplay render-batch template.ts --data rows.jsonl` to validate rows and fan out personalized variants with `.batch-cache`. Pass `--plugin ./my-plugin.js` (or `plugins: [...]` in config) to load SHA-256-verified custom presets, exporters, RGBA overlay layers, frames, cursors, or capture drivers.
- **Subtitles:** Export `-o captions.vtt` or `-o captions.srt` without drawing frames, or set `output.subtitles: ["vtt", "srt"]` alongside video outputs.
- **Lossless masters.** Set `output.lossless: true` for archival editing. Lossless MP4 composites on Metal (with `x264`/`x265` lossless encoding) and on Skia elsewhere. QuickTime and Safari cannot play lossless H.264.
