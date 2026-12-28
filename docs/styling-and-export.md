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
- **3D perspective tilt:** `frame.tilt: true` tilts the page up to 5 degrees during zooms and pans. Cursor, ripples, and callouts track the tilted plane. Phone and tablet frames stay flat.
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

Every field is optional. Overlay-specific keys (such as `callouts.color`) override `theme`. Before drawing, render checks the font file and maps variable fonts to weights 500, 600, and 700. Missing symbols like `⌘` fall back to Inter, and contrast below 4.5:1 prints a warning.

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

## Interactive Metal preview editor

![Interactive Metal preview editor showing live GPU canvas, Look, Cam & Trim, and Overlays tabs, and timeline scrubber](media/preview-editor.png)

On Apple silicon Macs, open any take (or omit the path for the built-in demo) in the native Metal editor:

```bash
npx screenplay preview recordings/demo-<time>
```

- **Look tab:** Adjust background presets, padding, corner radius, shadow, and device frames (Desktop, Phone Dark, Phone Light, Tablet Dark, Tablet Light).
- **Cam & Trim tab.** Press `K` to add a zoom keyframe, then click the stage to aim it. Tune start time, duration, and scale, add temporal `cut`, `freeze`, or `speed` edits, and set trim points with `[` and `]`.
- **Overlays tab.** Add, edit, remove, retime, and reposition captions.
- **Save Look.** Writes frame, zoom, caption, and temporal edits atomically into `manifest.json` while preserving untouched and step-anchored edits verbatim.
- **Export MP4.** Encodes `preview-export.mp4` with pipelined VideoToolbox in one click, honoring trim and temporal edits. Use `screenplay render` for full audio mixes.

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

| Preset      | Output                                               |
| ----------- | ---------------------------------------------------- |
| `readme`    | GIF under GitHub's 10 MB limit (960 px, 20 fps)      |
| `webp`      | Animated WebP under 10 MB, about a third of GIF size |
| `github`    | 1080p, 30 fps MP4 under 10 MB                        |
| `landscape` | 16:9 at 1920x1080 with the whole page in frame       |
| `vertical`  | 9:16 at 1080x1920, cropped to follow the action      |
| `square`    | 1:1 at 1080x1080, cropped to follow the action       |
| `portrait`  | 4:5 at 1080x1350 for Instagram and LinkedIn feeds    |
| `phone`     | 9:16 at 1080x1920 inside a phone frame               |

- **MP4 codecs and encoders:** MP4 defaults to H.264. Pass `--codec hevc` (or `output.codec: "hevc"`) for H.265 with `hvc1` tags. Pass `--encoder auto|videotoolbox|x264` to choose hardware or software encoding (`x264` uses `libx264` for H.264 and `libx265` for HEVC).
- **WebM, GIF, and WebP:** `.webm` encodes VP9. GIFs default to pure-Blood `blood_gif` on Apple silicon (`output.gif.loop`, `output.gif.colors`, or `output.gif.encoder: "gifski"`). GIF and WebP default to a 10 MB `output.maxBytes` cap and automatically step down FPS and size to fit. Set `maxBytes: false` to disable the cap.
- **Subtitles:** Export `-o captions.vtt` or `-o captions.srt` without drawing frames, or set `output.subtitles: ["vtt", "srt"]` alongside video outputs.
- **Lossless masters.** Set `output.lossless: true` for archival editing. Lossless MP4 composites on Metal (with `x264`/`x265` lossless encoding) and on Skia elsewhere. QuickTime and Safari cannot play lossless H.264.
