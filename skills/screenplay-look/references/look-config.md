# Look config

Every key `screenplay render` can change on an existing take, with its default from `src/config.ts`. Pass them in a scenario's config, with `--config '{…}'`, or with the flags below. Nested objects merge into the defaults and into the take's saved look.

## Contents

- [render flags](#render-flags)
- [Metal preview](#metal-preview)
- [presets](#presets)
- [outputs](#outputs)
- [output](#output)
- [frame](#frame)
- [cursor](#cursor)
- [zoom](#zoom)
- [edits](#edits)
- [idleTrim](#idletrim)
- [loading](#loading)
- [keys](#keys)
- [captions](#captions)
- [callouts](#callouts)
- [theme](#theme)
- [redact](#redact)
- [cards](#cards)
- [chapters](#chapters)
- [audio](#audio)
- [voiceover](#voiceover)
- [Capture keys](#capture-keys)

## preview-sheet and MCP studio tools

`npx screenplay preview-sheet <take-dir>` (MCP: `screenplay_preview_sheet`) renders a labelled JPEG contact sheet in ~60–150ms without encoding video or saving the look:

| Flag / Option          | Does                                                                             |
| ---------------------- | -------------------------------------------------------------------------------- |
| `--config '{…}'`, `-c` | Unsaved look/edits override (MCP `config` accepts JSON string or object)         |
| `-o, --out file`       | Output JPEG path (default `<take>/preview-sheet.jpg`)                            |
| `--count n`            | Number of automatically picked frames (default 9, max 16)                        |
| `--at 0,1.5,4.2`       | Explicit video timestamps in seconds (MCP: `timestamps: [0, 1.5, 4.2]`, 1 to 16) |
| `--width px`           | Tile width in pixels (default 480, max 2048)                                     |
| `--columns n`          | Tiles per row                                                                    |
| `--grid`               | Overlay a rule-of-thirds composition grid on each tile                           |

Over MCP, `screenplay_edits` inspects, appends, replaces, removes (by 1-based index), or clears saved edits on `manifest.json`/`take.json` and returns an updated preview sheet; `screenplay_frame` inspects one timestamp with optional `grid`/`boxes`/`config`; `screenplay_render` renders final outputs, presets, or drafts.

## render flags

`npx screenplay render <take-dir>` takes:

| Flag                                   | Does                                                                                                                                                                                                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--config '{…}'`, `-c`                 | Any look keys, as JSON                                                                                                                                                                                                               |
| `--width px`, `--height px`, `--fps n` | `output.width`, `output.height`, `output.fps`. `--fps` never changes a GIF: set `output.gif.fps`                                                                                                                                     |
| `--auto-zoom`                          | Set `zoom.auto` to `true`. Omit the flag to keep an options object in `--config`                                                                                                                                                     |
| `--codec name`                         | `output.codec` for MP4, `h264` or `hevc`                                                                                                                                                                                             |
| `--encoder name`                       | `output.encoder` for MP4, `auto`, `videotoolbox` or `x264`                                                                                                                                                                           |
| `-o, --out file`                       | A file to write. Repeatable: each `-o` is one more file. A `.mp4`, `.webm`, `.gif` or `.webp` extension picks the format, and is not saved in the look. A `.vtt` or `.srt` file gets the captions as subtitles, with no frames drawn |
| `--preset name[=file]`                 | A file with a preset's settings, at `<take>/<name>.<format>` unless `=file` names it. Repeatable                                                                                                                                     |
| `--reset-look`                         | Drop the look saved by earlier renders and start from the recorded config                                                                                                                                                            |
| `--draft`                              | A quick draft instead of the video: `<take>/draft.mp4` (or one `-o` or `--preset`), half the size, at most 30 fps, no motion blur or byte cap. Saves no look                                                                         |
| `--voiceover`                          | Turn the voiceover on (`voiceover: {}`), keeping a saved voice. Saved with the look                                                                                                                                                  |
| `--voice name`                         | The voiceover's `voice`; turns it on                                                                                                                                                                                                 |
| `--format name`                        | Output format: `mp4`, `mov`, `webm`, `gif`, `webp`, `tour`, `mdx`, `md`, `player`, or a plugin exporter format                                                                                                                       |
| `--brand name`                         | Apply a named brand kit from `screenplay.config.ts` or `screenplay.brand.json`                                                                                                                                                       |
| `--locale tag`                         | Render one BCP 47 locale using `i18n.catalog`, locale fonts, voiceover, and BiDi subtitles (does not overwrite saved look)                                                                                                           |
| `--locales all\|list`                  | Fan out localized renders for `all` configured `i18n.locales` or a comma-separated list (`en,de,ja,ar`)                                                                                                                              |
| `--plugin path`                        | Load a Plugin ABI v1 module (repeatable) for custom presets, exporters, overlays, frames, or cursors                                                                                                                                 |
| `--sanitize-take`                      | Permanently paint opaque masks over redacted regions in raw frames and scrub sensitive layout names after rendering                                                                                                                  |
| `--no-contact-sheet`                   | Skip `<video>-keyframes.jpg`                                                                                                                                                                                                         |

With no `-o` and no `--preset`, a render writes the config's `outputs`, or `<take>/output.<format>`, replaced on every render.

`render` also lists `--viewport`, `--dpr`, `--state`, `--profile`, `--chromium` and `--headed`, which it shares with `record`. They are capture settings and change nothing in a render.

It prints `{ video, keyframes, durationMs, bytes }` for one file, and `subtitles: [{ file, format, cues }]` for each subtitle file written. A subtitles-only render names the first file in `video`, with no `bytes`. It fails if the take has no captions. For several it adds `outputs: [{ video, keyframes, preset, size, fps, bytes }]`, with `video` and `keyframes` the first file's. A file that missed its size limit adds `warnings`. A take with zooms adds `zooms: [{ zoom, kind, at, until, box, scale }]`, numbered and timed as `edits` name them, and likewise `captions: [{ caption, at, until, text }]`, `spotlights: [{ spotlight, at, until, box }]` and `callouts: [{ callout, at, until, text, style, side, box }]` (`side` when it was given one, `box` where its element was as it came on); with edits on, an edited one adds `edit` (and `element` when it names one), a removed one `removed: true`, and an added one comes last without a number. `timeline: [{ step, at, name, until }]` lists the take's steps on the same clock, numbered as an edit's `step` names them, and its time-lapses (`time-lapse x8`) and trimmed waits, unnumbered, with the moment they end.

`record -o` is the take folder, not a file: never write `record -o demo.gif`. `record --preset name` writes the take's own video, then the preset's file. `record --draft` writes `<take>/draft.mp4` instead of the take's video, and takes no `--preset`.

Each file's config is: defaults, then the recorded `config` in `manifest.json`, then the saved `renderConfig` (unless `--reset-look`), then the flags, then its preset. The render saves the merged look keys of its flags back as `renderConfig`; a preset and a file's extension are never saved.

## Metal preview

On macOS with Apple silicon, `npx screenplay preview [take]` opens the native Metal Preview Studio (`--smoke` and `--bench` check performance headlessly). On Linux, Windows, Intel macOS, or anywhere with `--web` (`--port <n>`), it opens the zero-dependency HTML5 Web Preview Studio on `127.0.0.1`. Pass `--scenario demo.ts` to enable Promote Edits from the studio.

- **Look:** all 10 background presets, padding, corner radius, shadow, 3D tilt, corner logo, PiP video, and Desktop / Phone / Tablet frames.
- **5-lane timeline:** direct manipulation for Camera/Zoom, Captions, Spotlights, Callouts, and Temporal (`cut`, `freeze`, `speed`) edits, canvas box drawing, `[` / `]` trim points, and 64-step `Cmd+Z` / `Cmd+Shift+Z` undo/redo.
- **Save Look & Promote:** **Save Look** writes `renderConfig` atomically into `manifest.json` while preserving untouched and step-anchored edits. Run `npx screenplay promote-edits <take> demo.ts --apply` to merge saved edits back into `defineScenario({ ... })`.

## presets

A preset sets only these keys, for its own file:

| Preset                 | Sets                                                                 | For                                                                                                                 |
| ---------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `readme`               | `format: "gif"`, `maxBytes: "10MB"`                                  | A GIF inline in a README, issue or pull request. GitHub refuses images over 10 MB                                   |
| `webp`                 | `format: "webp"`, `maxBytes: "10MB"`                                 | An animated WebP for the same places, about a third of the GIF's bytes. Safari before 16 shows only its first frame |
| `github`               | `format: "mp4"`, 1920x1080, `fps: 30`, `maxBytes: "10MB"`            | An MP4 attached to a GitHub issue or pull request; a free plan takes 10 MB                                          |
| `landscape`            | 1920x1080, `frame.fit: "contain"`                                    | 16:9 with the whole page in the frame: YouTube, X, a website, a slide                                               |
| `vertical`             | 1080x1920, `frame.fit: "fill"`, `cursor.size: "large"`               | 9:16, cropped to follow the action: Shorts, Reels, TikTok, Stories                                                  |
| `square`               | 1080x1080, fill, large cursor                                        | 1:1                                                                                                                 |
| `portrait`             | 1080x1350, fill, large cursor                                        | 4:5: Instagram and LinkedIn feeds                                                                                   |
| `phone`                | 1080x1920, `frame.fit: "contain"`, `frame.device: { kind: "phone" }` | 9:16 on a phone's screen, for a take recorded with `--viewport phone`. Keeps a device colour the look set           |
| `appstore-iphone-69`   | 886x1920, 30 fps, frameless fill                                     | Apple App Store 6.9" iPhone preview (15 to 30 s, no device chrome)                                                  |
| `appstore-iphone-55`   | 1080x1920, 30 fps, frameless fill                                    | Apple App Store 5.5" iPhone preview (15 to 30 s, no device chrome)                                                  |
| `appstore-iphone-47`   | 750x1334, 30 fps, frameless fill                                     | Apple App Store 4.7" iPhone preview (15 to 30 s, no device chrome)                                                  |
| `appstore-ipad-13`     | 1200x1600, 30 fps, frameless fill                                    | Apple App Store 13" iPad preview (15 to 30 s, no device chrome)                                                     |
| `play-promo`           | 1920x1080, 30 fps, frameless fill                                    | Google Play promo video                                                                                             |
| `play-feature-graphic` | 1024x500, frameless fill                                             | Google Play feature graphic (keep key art clear of the center play button)                                          |

Animation size depends on movement, colours and encoder. Check the final dimensions, frame rate and bytes in the render result.

## outputs

A scenario key, not a look key: the files a render writes when it is given no `-o` or `--preset`, so `record` writes them all.

```ts
outputs: [{}, { preset: "readme", file: "docs/media/demo.gif" }, { preset: "vertical" }];
```

Each entry takes `preset` and `file`, both optional. `{}` is the default `<take>/output.<format>`. A relative `file` is read from the folder the render runs in. Skia can share a drawing across encoders for matching outputs. `screenplay-gpu` renders and encodes each file separately.

## output

| Key                  | Default                          | Notes                                                                                                                                                                                                                                                                                                                                |
| -------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `width`, `height`    | 1920, 1080                       | Both even. Independent of the capture size                                                                                                                                                                                                                                                                                           |
| `fps`                | 60                               | A GIF uses `gif.fps`, a WebP `webp.fps`                                                                                                                                                                                                                                                                                              |
| `format`             | `"mp4"`                          | `"mp4"`, `"mov"`, VP9 `"webm"`, `"gif"`, `"webp"`, or non-video `"tour"`, `"mdx"`, `"md"`, `"player"`                                                                                                                                                                                                                                |
| `codec`              | `"h264"`                         | `"h264"`, `"hevc"` (H.265 with `hvc1`), or `"prores"` (ProRes 422 HQ inside `.mov`)                                                                                                                                                                                                                                                  |
| `encoder`            | `"auto"`                         | MP4 only. `"videotoolbox"` requests hardware encoding. `"x264"` requests software encoding with libx264 for H.264 or libx265 for HEVC                                                                                                                                                                                                |
| `crf`                | 18                               | Lower is better quality and larger. Ignored when lossless, and for a GIF or WebP                                                                                                                                                                                                                                                     |
| `lossless`           | false                            | x264 `-qp 0` (High 4:4:4 Predictive), lossless x265 or lossless VP9. A master for an editor: Safari and QuickTime can't open the H.264 one. Takes no `maxBytes`                                                                                                                                                                      |
| `maxBytes`           | none; `"10MB"` for a GIF or WebP | The most a file may weigh: `"10MB"`, `"800KB"` or bytes, in decimal units. `false` lifts every limit, a GIF's too. A video's bitrate is capped to fit. A GIF or WebP over it is made again at a lower frame rate and size, down to 320 px and 8.3 fps, and one still over adds a warning. Saved with the look when set in `--config` |
| `gif.size`           | 960                              | The GIF's longer side in pixels. Never larger than the video                                                                                                                                                                                                                                                                         |
| `gif.fps`            | 20                               | 1 to 50. Browsers play a frame shorter than 2/100 s for 1/10 s, so a faster GIF plays slowly                                                                                                                                                                                                                                         |
| `gif.colors`         | 256                              | 2 to 256 colours per palette. Ignored by gifski                                                                                                                                                                                                                                                                                      |
| `gif.loop`           | true                             | `false` plays once and stops on the last frame                                                                                                                                                                                                                                                                                       |
| `gif.encoder`        | `"ffmpeg"`                       | The default selects `blood_gif` on Metal and FFmpeg on Skia. `"gifski"` requires [gifski](https://gif.ski) on PATH or at `GIFSKI_PATH`                                                                                                                                                                                               |
| `webp.size`          | 960                              | The WebP's longer side in pixels. Never larger than the video                                                                                                                                                                                                                                                                        |
| `webp.fps`           | 20                               | 1 to 50                                                                                                                                                                                                                                                                                                                              |
| `webp.quality`       | 85                               | libwebp's quality, 0 to 100. On the hero take 75 made 1.2 MB at SSIM 0.980 with a blocky gradient, 85 1.5 MB at 0.989, 90 1.8 MB at 0.992                                                                                                                                                                                            |
| `webp.lossless`      | false                            | Every frame without loss: the hero take was 6.5 MB, more than its GIF                                                                                                                                                                                                                                                                |
| `webp.loop`          | true                             | `false` plays once                                                                                                                                                                                                                                                                                                                   |
| `subtitles`          | none                             | `"vtt"`, `"srt"` or `["vtt", "srt"]`: the captions as subtitles next to each video, `demo.mp4` -> `demo.vtt`. Cues start where a caption fades in and end where it has faded out. A take with no captions writes none and warns                                                                                                      |
| `workers`            | CPU count minus 2, at most 6     | Parallel Skia render workers (used when rendering with Skia; ignored by `screenplay-gpu` on macOS Apple Silicon)                                                                                                                                                                                                                     |
| `motionBlur.enabled` | true                             | Blurs fast camera and cursor moves                                                                                                                                                                                                                                                                                                   |
| `motionBlur.samples` | 16                               | Most sub-frames averaged per frame. Slow moves use fewer                                                                                                                                                                                                                                                                             |
| `motionBlur.shutter` | 0.35                             | Fraction of a frame the shutter is open. 0.5 is a film camera's 180 degrees                                                                                                                                                                                                                                                          |

On Macs with Apple silicon, `screenplay-gpu` composites MP4, VP9 WebM, GIF and animated WebP on Metal. It sends WebM and WebP frames to FFmpeg. The pure-Blood SIMD GIF encoder supports `loop: false` and custom `colors`. For `maxBytes` retries, GIF and WebP reuse cached frames in the renderer process.

`output.encoder: "auto"` uses VideoToolbox for uncapped, lossy MP4 on Metal. With a byte cap or `"x264"` the GPU can still draw the frames. A forced `"videotoolbox"` warns when software has to encode instead.

`SCREENPLAY_RENDERER=auto` uses Skia for lossless MP4, unsupported settings or a missing GPU binary, including on other platforms. `blood` logs the fallback reason, `blood-only` fails on fallback and `skia` always uses Skia. `screenplay doctor` reports which binary it found.

## frame

| Key              | Default                                                            | Notes                                                                                                                                                                                                                                                                                                                                                |
| ---------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `padding`        | 96                                                                 | Output px around the page                                                                                                                                                                                                                                                                                                                            |
| `background`     | `"linear-gradient(135deg, #1e1b4b 0%, #4c1d95 50%, #be185d 100%)"` | A preset name, CSS colour or gradient, or `{ image: "bg.png", fit: "cover" \| "contain" }`                                                                                                                                                                                                                                                           |
| `borderRadius`   | 16                                                                 | Output px                                                                                                                                                                                                                                                                                                                                            |
| `shadow`         | `{ blur: 60, offsetY: 24, color: "rgba(0,0,0,0.45)" }`             | `false` removes it. A partial object keeps the other defaults                                                                                                                                                                                                                                                                                        |
| `tilt`           | false                                                              | `true` or `{ maxDeg: 5, perspective: 1400 }`. Follows zooms and pans. The angle is clamped to 0–20 degrees and perspective to at least 200 output px. Device frames stay flat                                                                                                                                                                        |
| `logo`           | none                                                               | A corner watermark. Image path or object below                                                                                                                                                                                                                                                                                                       |
| `pip`            | none                                                               | Picture-in-picture video. Clip path or object below                                                                                                                                                                                                                                                                                                  |
| `window`         | false                                                              | `"macos"` (traffic lights), `"minimal"` (a plain bar), or `{ style, dark, url }` with `dark: false` and `url: true`. Native takes default to `"native"` to keep the real title bar                                                                                                                                                                   |
| `device`         | false                                                              | `"phone"`, `"tablet"`, or an object with the keys below. Draws the page on the device's screen instead of in a window; `window` and `borderRadius` are ignored. The body sits centred inside `padding`, the screen takes the page's shape, and a page wider than tall turns the device on its side. Zooms happen on the screen; the body stays still |
| `fit`            | `"contain"`                                                        | `"fill"` crops the page to fill the output and pans to follow the cursor, for 9:16 and 1:1 cuts of a 16:9 take. During an `s.zoom()` it holds on the zoom's target. It draws no window and no device                                                                                                                                                 |
| `dynamicShadow`  | false                                                              | Velocity-coupled dynamic drop shadow that shifts and softens with camera moves and 3D tilt                                                                                                                                                                                                                                                           |
| `backdropMotion` | none                                                               | `{ parallax?: 0..1, grain?: 0..1, animatedMesh?: boolean }`: parallax backdrop tracking, triangular dither grain, and animated gradient mesh                                                                                                                                                                                                         |
| `reflow`         | none                                                               | `"auto"`, `"track-element"`, or `"contain-branded"`: subject-aware vertical/square reflow that switches to branded contain when a wide dialog exceeds the crop                                                                                                                                                                                       |
| `safeZone`       | none                                                               | `"none"`, `"reels"`, `"shorts"`, `"tiktok"`, or `"linkedin"`: keeps captions, logos, and contained cards clear of platform UI overlays                                                                                                                                                                                                               |

`frame.background` accepts `midnight`, `sunset`, `ocean`, `emerald`, `graphite`, `aurora`, `paper`, `slate`, `cobalt` and `amber`. Names ignore case and surrounding spaces. CSS Color 4 functions such as `oklch()`, `oklab()` and `color-mix()` work in colours and gradient stops. The Metal plan converts them to sRGB and keeps the original strings in the saved look.

`frame.logo` and `frame.pip` take a path or an object with a required `path`. A bare path gets the defaults below. `position` is `"top-left"`, `"top-right"`, `"bottom-left"` or `"bottom-right"`. Dimensions scale with the page.

| Option                            | Default                             | Applies to                                                                     |
| --------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------ |
| `position`, `margin`              | `"bottom-right"`, 28                | Both. Pick different corners when using both                                   |
| `height`, `opacity`               | 36, 0.85                            | Logo. PNG, JPEG or WebP. Keeps its aspect ratio. Opacity 0 to 1                |
| `size`, `shape`                   | 200, `"circle"`                     | PiP. Centre crop capped at 45% of the shorter output side. Also `"squircle"`   |
| `border`, `borderColor`, `shadow` | 3, `"rgba(255,255,255,0.88)"`, true | PiP. Set `border: 0` for no stroke                                             |
| `startAt`, `volume`               | 0, 1                                | PiP. Skip this many seconds of source video and audio. Set `volume: 0` to mute |

The clip starts with the output, advances behind title cards and disappears when it ends. Its audio mixes into MP4 and WebM. In a scenario file both paths start at the scenario's folder. In `render --config`, a relative logo starts at the working directory. A relative clip is looked up in the take folder first, then the working directory.

`frame.device` as an object (an object without `kind` is a phone, and replaces a `"tablet"` string below it, so give `kind` with the other keys):

| Key             | Default   | Notes                                                                                                                                                                                                        |
| --------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `kind`          | `"phone"` | or `"tablet"`                                                                                                                                                                                                |
| `color`         | `"dark"`  | Graphite rim, black bezel. `"light"`: silver rim, white bezel                                                                                                                                                |
| `statusBar`     | true      | Time, signal and battery in a strip above the page, in the colour of the page's top edge, with dark or light text to match. `false` for a page that leaves room for one itself. A phone on its side has none |
| `statusBarMode` | `"above"` | `"above"` places the status bar in its own strip; `"overlay"` draws it over full-screen safe-area apps                                                                                                       |
| `platform`      | `"ios"`   | `"ios"` or `"android"` status bar icon style                                                                                                                                                                 |
| `time`          | `"9:30"`  | The status bar's clock (`"9:41"` for store previews)                                                                                                                                                         |
| `battery`       | 80        | Battery percentage, 0 to 100 (`100` for store previews)                                                                                                                                                      |
| `camera`        | `"hole"`  | A phone's cutout: `"hole"` or `"pill"`. A tablet's camera sits in its bezel                                                                                                                                  |
| `homeIndicator` | true      | The bar along the screen's bottom edge, dark over a light page and light over a dark one                                                                                                                     |

A device on a take whose short side is over 600 CSS px (a phone) or 1100 (a tablet) renders with a warning naming the take's viewport.

## cursor

| Key           | Default     | Notes                                                                                                                                                                                                     |
| ------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `variant`     | none        | Override the mouse cursor shape (`"arrow"`, `"pointer"`, `"ibeam"`, `"grab"`, `"grabbing"`) with velocity tilt and press animation                                                                        |
| `enabled`     | true        | false hides the drawn cursor                                                                                                                                                                              |
| `size`        | `"default"` | `small` 24, `default` 36, `large` 48, `xl` 64, or px at 1080p. Scales with the output height                                                                                                              |
| `style`       | `"auto"`    | `"touch"` for a take recorded with `viewport.hasTouch`, `"arrow"` otherwise. `"dot"`, or `"touch"`: a grey disc ringed in white that appears where a tap lands, follows a drag, and fades where it lifted |
| `color`       | `"#ffffff"` | The dot's colour                                                                                                                                                                                          |
| `clickRipple` | true        | An expanding ring on each click                                                                                                                                                                           |
| `clickScale`  | true        | The cursor shrinks while the button is held                                                                                                                                                               |

## zoom

The camera moves are planned from the event log, so these change on render. Explicit `s.zoom()` steps stay where the scenario put them, unless an edit in `edits` moves them.

| Key            | Default    | Notes                                                                                                                                                                                              |
| -------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spring`       | none       | `true`, `"snappy"`, `"smooth"`, `"gentle"`, or `{ preset?, stiffness?, damping?, mass? }`: damped harmonic spring physics across Skia and Metal                                                    |
| `auto`         | false      | `true` or the options below. Group clicks and typing, hold on nearby controls and pan between more distant ones                                                                                    |
| `autoScale`    | 1.55       | Default scale for automatic zooms                                                                                                                                                                  |
| `autoHold`     | 1400       | ms to hold after the last action                                                                                                                                                                   |
| `autoLead`     | 600        | ms before a click the automatic zoom starts                                                                                                                                                        |
| `duration`     | 700        | ms of a camera move                                                                                                                                                                                |
| `easing`       | `"smooth"` | `linear`, `smooth`, `snappy`, `spring`, `easeOut`, `easeIn`, or `[x1, y1, x2, y2]`                                                                                                                 |
| `maxScale`     | 3          | Caps every zoom                                                                                                                                                                                    |
| `margin`       | 0.12       | Fraction of the viewport kept around a zoom target                                                                                                                                                 |
| `followCursor` | true       | Pan to keep the cursor in view while an automatic zoom is on. An `s.zoom()` holds still on its target, unless it passes `{ follow: true }`, and then pans only as far as keeps the target in frame |

`zoom.auto: true` and `--auto-zoom` use the defaults. An object enables the same planner with any of these overrides.

| Key                    | Default                                | Notes                                                                                                                                   |
| ---------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `scale`                | `zoom.autoScale`                       | Desired magnification, at least 1. Fits the control and padding when layout data exists. Capped at 1.35 below 600 CSS px viewport width |
| `dwell`                | `zoom.autoHold / 1000`                 | Seconds to hold after the last action                                                                                                   |
| `minGap`               | 0.8                                    | Seconds after the hold during which another action joins the same zoom                                                                  |
| `padding`              | Smaller of 32 and 4% of viewport width | CSS px around the target                                                                                                                |
| `onClicks`, `onTyping` | true, true                             | Enable either trigger independently                                                                                                     |

A cut ends a group. Manual zooms take precedence. Recorded `s.autoZoom(true)` and `s.autoZoom(false)` switch the planner on or off from that point.

## edits

A list of edits to the take's zooms, captions, spotlights and callouts, numbered and timed as the render's `zooms`, `captions`, `spotlights` and `callouts` lists show them. Each edit names one kind: a number changes the take's own, anything else adds one. Times are seconds into the video without edits, the clock the lists and `screenplay frame` use, as a number or a string (`"4.2s"`). Boxes are viewport CSS pixels. An element is `{ role, name, nth? }`, found in the take's layout log at the edit's start. The list replaces the saved one whole; `[]` drops it. Builds before its release called it `camera`, and a look that still does is refused with `camera is now called "edits"`: rename the key and keep the list.

When and how long, for every kind:

| Key                          | Does                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| `at: s`                      | Starts it then                                                                                         |
| `step: n` or `step: "words"` | Starts it at a step of the render's `timeline`: its number, a mark's name, or words of the step's name |
| `until: s`                   | Ends it then. A zoom starts moving out; a spotlight or callout fades                                   |
| `hold: s`                    | Ends it `s` seconds of video after its start. Instead of `until`                                       |

| Edit                                                                                      | Does                                                                                                                                                  |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ cut: true, step \| at, hold \| until }`                                                | Cuts a span out of the video at render time (discarding sound/say/caption/key/click cues inside it)                                                   |
| `{ freeze: true, step \| at, hold }`                                                      | Freezes on the frame at `at`/`step` for `hold` seconds (extending active captions across the freeze)                                                  |
| `{ speed: N, step \| at, hold \| until, ramp? }`                                          | Plays a span at `N`x speed (`> 1` faster, `< 1` slower), with optional `ramp` ease-in/out in seconds                                                  |
| `{ zoom: n, remove: true }`                                                               | Takes zoom n out. An automatic zoom is left out by turning automatic zooming off around its clicks                                                    |
| `{ zoom: n, box: { x, y, width, height } }`                                               | Frames the box instead, with `zoom.margin` around it, up to `zoom.maxScale`. An automatic zoom becomes one that holds still                           |
| `{ zoom: n, box: { role, name } }`                                                        | Frames the element instead, as `s.zoom()` does: what of it is drawn, with `zoom.margin`; one too big to fit gets `zoom.autoScale` on its centre       |
| `{ zoom: n, scale: s }`                                                                   | Zooms to `s` (1 or more) on the same centre. With `box`, on the box's centre                                                                          |
| `{ zoom: n, at, until }`                                                                  | Moves it. Either end alone moves only that end; `step` and `hold` work too                                                                            |
| `{ zoom: { role, name }, step \| at, hold \| until }`                                     | Adds a zoom onto the element. `scale` is optional                                                                                                     |
| `{ zoom: { x, y, width, height }, … }` or `{ at, until, box }`                            | Adds a zoom onto the box                                                                                                                              |
| `{ caption: n, remove: true }`                                                            | Takes caption n out, with the `s.caption(null)` that cleared it                                                                                       |
| `{ caption: n, text: "…" }`                                                               | Changes its words                                                                                                                                     |
| `{ caption: n, at, until }`                                                               | Moves it. Without an end it keeps its hold or reading time                                                                                            |
| `{ caption: "…", step \| at }`                                                            | Adds a caption. Without `until` or `hold` it stays its reading time, or until the next caption                                                        |
| `{ spotlight: n, remove: true }`                                                          | Takes spotlight n out, with the moves after its element and its `spotlightOff()`                                                                      |
| `{ spotlight: n, box: { role, name } }`                                                   | Lights the element instead, following it through the layout log as it moves. A box lights the box                                                     |
| `{ spotlight: n, at, until }`                                                             | Moves it. Without a box it follows its element as the take did                                                                                        |
| `{ spotlight: { role, name } \| { x, y, width, height }, step \| at, hold \| until }`     | Adds a spotlight                                                                                                                                      |
| `{ callout: n, remove: true }`                                                            | Takes callout n out, with the moves of its element and its `calloutOff()`                                                                             |
| `{ callout: n, text: "…" }`                                                               | Changes its label's words                                                                                                                             |
| `{ callout: n, style: "box" \| "arrow", side: "top" \| "bottom" \| "left" \| "right" }`   | Changes how it points, or puts its label on that side, kept whenever it fits                                                                          |
| `{ callout: n, box: { role, name } }`                                                     | Points at the element instead, following it through the layout log as it moves. A box stays put                                                       |
| `{ callout: n, at, until }`                                                               | Moves it. Without an end it goes off where it did: at its `calloutOff()`, or with the take                                                            |
| `{ callout: { role, name } \| { x, y, width, height }, text, step \| at, hold \| until }` | Adds a callout. `style` and `side` are optional. On an element, its label goes with the element when the log no longer has it, and comes back with it |

In a take recorded in chapters, every edit names its chapter, by name or number: `{ chapter: "Promote a preview", zoom: 1, remove: true }`. Zooms, captions, spotlights and callouts are numbered within the chapter, and `at` and `until` count seconds into it, without title cards, as the render's `zooms` list gives them with each zoom's `chapter`. An edit without `chapter` there, or with one in a single take, is refused.

A render refuses an edit that names one the take lacks, changes one twice, changes nothing, gives a key its kind doesn't take (`style` on a zoom), adds a callout without `text`, ends before it starts, runs past the end, boxes something off the page, overlaps a manual zoom or another spotlight, keeps a zoom past the moment the next one took over from it, keeps a caption past the next one, or names an element the layout log doesn't have at that moment. It names the edit (`edits[1]`) and draws nothing; for an element, it lists the closest names on screen then and when the element is on screen. A take recorded without a layout log (`layout.jsonl`) takes boxes only.

Boxes, times and numbering:

- A box is the element itself, edge to edge, because the camera adds `zoom.margin` around it. For a thin element (a progress bar, one line of text) the width sets the scale, capped at `zoom.maxScale`, and the view never leaves the page, so a small box near an edge sits off-centre.
- `until` is when the camera starts moving out, and moving in takes `zoom.duration` (0.7 s), so a zoom held N seconds has `until` = `at` + 0.7 + N. Inside a time-lapse listed in `timeline`, use `until` = `at` + N: the render plays the moves in real time on top, so the video grows by about 1.4 s (one added zoom made a 10.5 s take 12.2 s).
- Two zooms, or two spotlights, can't overlap, because each would end the other early. A zoom may start while the one before it moves out. An automatic zoom gives way to a manual one. A caption replaces the one on screen, so an added caption ends the one before it. Callouts may overlap: their labels keep apart.
- Callout steps (`callout`, `calloutOff`) are in the `callouts` list, not the `timeline`, as zoom, caption and spotlight steps are.
- Changing `zoom.auto`, `autoHold` or `autoLead` can renumber the automatic zooms: set those first, then the edits.
- To check a zoom inside a time-lapse with `frame --at`, use `at` + 0.1 s: `frame` follows the take's clock, on which a camera move inside a time-lapse takes a fraction of a second.

`npx screenplay frame <take> --at <seconds> [-o file.png]` (and `--chapter <name|n>` in a take recorded in chapters, where `--at` counts within the chapter) writes the page as captured at that moment, at its CSS size, with a grid every 50 px (labelled every 100), what the video shows dashed in cyan, the spotlight dashed in yellow, and the cursor in a yellow ring. It prints `{ image, at, page, camera, elements, zooms, captions, spotlights, timeline }`, where `camera` is the box and scale on screen then, with the `zoom` or `edit` it belongs to, through the move back out, or null when the camera is all the way out, and `elements` lists the named elements on screen then from the layout log, as `group "Live deployment" 295,223 566x70` (what of it is drawn). The default file is `<take>/frame-<at>s.png`.

## idleTrim

| Key             | Default | Notes                                                                      |
| --------------- | ------- | -------------------------------------------------------------------------- |
| `enabled`       | true    | Applies only to waits wrapped in `s.trim()` or given `edit: "trim"`        |
| `threshold`     | 1500    | ms; shorter idle stretches are left alone                                  |
| `keep`          | 600     | ms a trimmed stretch is cut down to                                        |
| `protectCamera` | true    | Never cut inside a zoom, or speed one up in a time-lapse or a loading span |

## loading

How the render plays the loading spans a take logged: the time a spinner, a skeleton, an `aria-busy` element or a progress bar with no value (or below its maximum) was on screen. The page watches for them on every frame it draws, so a load that starts and ends between two steps is logged too. An indicator at opacity 0, hidden, with no size or off screen doesn't count. `false` plays every span in real time, and is saved with the look like any other key. A take recorded before this release has no spans and renders as it did.

| Key           | Default | Notes                                                                                                                                                                   |
| ------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `speed`       | 4       | How many times faster a span plays. 1 or less plays it in real time                                                                                                     |
| `minDuration` | 1000    | ms of the take; a shorter span plays in real time                                                                                                                       |
| `ramp`        | 250     | ms of video the pace takes to rise from real time to `speed` as the span starts, and to fall back as it ends. A span too short for both peaks lower. 0 switches at once |

A camera move inside a span plays in real time (with `idleTrim.protectCamera`), and the pace eases down to it and back up after. A wait the scenario edits itself (`s.lapse`, `s.trim`, `s.keep`, `s.hold`, or an `edit` option) keeps its own edit where it overlaps a span. Captions hold for video time, as they do in a time-lapse. The render logs `Sped up N loading spans 4x: …`, and its `timeline` lists each span as `loading x4 (.spinner)` with its `until`.

## keys

| Key        | Default       | Notes                                                                                                                                                                                                                                                  |
| ---------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mode`     | `"shortcuts"` | `shortcuts`: chords and special keys from `press()`. `all`: typed text too. `manual`: only steps with `showKeys: true`. `off`. While anything is redacted, none shows typed text or a key that types a character, such as `"KeyS"` or `"Shift+Digit1"` |
| `hold`     | 1200          | ms a shortcut stays after its last key                                                                                                                                                                                                                 |
| `gap`      | 900           | ms; typed characters closer than this join one pill                                                                                                                                                                                                    |
| `platform` | `"mac"`       | ⌘ ⌥ ⌃ ⇧, or `"windows"` for Ctrl, Alt, Win                                                                                                                                                                                                             |
| `position` | `"bottom"`    | or `"top"`                                                                                                                                                                                                                                             |
| `offset`   | 0.1           | Distance from the edge, as a fraction of output height                                                                                                                                                                                                 |
| `fontSize` | 34            | px at 1080p                                                                                                                                                                                                                                            |

## captions

The text comes from `s.caption()` steps in the scenario. These set how it looks.

| Key        | Default    | Notes                                                                         |
| ---------- | ---------- | ----------------------------------------------------------------------------- |
| `style`    | `"pill"`   | `"pill"` (default static pill) or `"kinetic"` (word-by-word accent highlight) |
| `fontSize` | 36         | px at 1080p                                                                   |
| `position` | `"bottom"` | or `"top"`                                                                    |
| `offset`   | 0.06       | Distance from the edge, as a fraction of output height                        |
| `maxWidth` | 0.72       | Widest a caption gets, as a fraction of output width, before it wraps         |

## callouts

The labels come from `s.callout()` steps in the scenario, and edits change them (see `edits`). These set how every one looks. `callouts: false` renders the video without any, for labels added in an editor later; it is saved with the look, and `callouts: {}` or any setting brings them back.

A label without a `side` goes where it covers the least of the page: the named elements in the take's layout log other than its own and those holding it (in a dialog, only the dialog's), and, for what the log doesn't name, how busy the source frame is under it. It keeps that side while it fits, so it doesn't jump as its element moves, and it stays off the other labels, the caption and the key pill. A take recorded without `layout.jsonl` takes the first side with room, top, bottom, right, left.

| Key        | Default        | Notes                                                                                                                                                |
| ---------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `style`    | `"arrow"`      | An arrow from the label to the element, or `"box"`: a box round the element with the label on its edge. A step's own `style` wins                    |
| `color`    | `theme.accent` | The arrow's or the box's colour. Unset, the theme's `accent`, which defaults to `"#ffb020"`. The label's surface, text and corners come from `theme` |
| `fontSize` | 28             | px at 1080p                                                                                                                                          |

## theme

One brand for every overlay: callouts, captions, key pills, title cards and the window bar's address. Every key is optional, and an overlay's own key wins over it (`callouts.color` over `accent`). Saved with the look like any other.

| Key       | Default                                              | Notes                                                                                                                                                                                                                                                                                                                                          |
| --------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `font`    | the bundled Inter                                    | A `.ttf`, `.otf`, `.woff` or `.woff2` file for every overlay's text. Relative: from the scenario's folder in a scenario's config, and from the folder screenplay runs in for `--config`, a daemon's `--config` and the SDK. Saved absolute in `manifest.json`, so a later render finds it from any folder; a moved font needs `--config` again |
| `accent`  | `"#ffb020"`                                          | The callout's arrow or box                                                                                                                                                                                                                                                                                                                     |
| `surface` | each label's dark glass, about `rgba(14,14,18,0.84)` | Behind a callout's, a caption's and the key pill's text. Any CSS colour; one with alpha lets the page show through                                                                                                                                                                                                                             |
| `text`    | `"#ffffff"`                                          | The labels' text. A key cap is this colour at 14% with an outline at 18%, so it shows on a light surface too                                                                                                                                                                                                                                   |
| `radius`  | round ends                                           | The labels' corner radius, px at 1080p, at most half the label's height. `0` is square. A key cap and a callout's box are never rounder                                                                                                                                                                                                        |

The font is checked before a frame is drawn. The render fails, naming `theme.font` and the path, when the file is missing, isn't a font, or lacks a letter or digit the take's overlays show. A symbol it lacks (`⌘`, `⇧`, an emoji) is drawn in Inter, with a warning. Overlays ask for weight 500 (card subtitles, the address), 600 (captions, callouts, keys) and 700 (card titles): a variable font draws each from its weight axis, and a file with one weight draws all three in that weight, never a faked bold. A colour that isn't CSS fails, naming its key. Label `text` under 4.5:1 contrast on its `surface` (a see-through surface judged over a white page and a black one) adds a warning and still renders.

Title cards take `font` and keep white text, because they sit on `frame.background`, not on a label surface.

## redact

What is hidden comes from the take: the config's `redact` targets and `s.redact()` steps, recorded with where each element was on every frame. These set how it is hidden, and add boxes.

| Key      | Default  | Notes                                                                                                                                                                                                                                                    |
| -------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `style`  | `"blur"` | or `"pixelate"`, or `"solid"` (the box's average colour). A step's own `style` wins                                                                                                                                                                      |
| `amount` | 12       | Blur radius or block size, CSS px. Never less than a third of the hidden box's height                                                                                                                                                                    |
| `boxes`  | none     | `[{ box: { x, y, width, height }, from?, until? }]`: boxes of the page, in CSS px as `screenplay frame` draws them, hidden from `from` to `until` seconds into the video (default the whole video). The list replaces the saved one whole; `[]` drops it |

`"redact": false` renders without any redaction, to check what it covers. It is never saved as the look, so the next render hides everything again. `screenplay frame` images hide what the video hides.

## cards

| Key        | Default  | Notes                                                                                                                                                                          |
| ---------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `entrance` | `"fade"` | `"fade"` (default whole-card fade), `"spring"`, or `"slide-up"` staggered entrance for title, subtitle, and CTA elements                                                       |
| `intro`    | none     | `{ title, subtitle?, duration?, logo?, ctaLabel?, ctaUrl?, badge?, align? }` before the first frame, fading into the video. `duration` defaults to 2400 ms. `false` removes it |
| `outro`    | none     | The same shape, after the last frame, fading in over it                                                                                                                        |

## chapters

How a take recorded in chapters joins them. Each chapter is planned on its own clock, then the chapters play in order. The intro card opens the first chapter and the outro closes the last.

| Key          | Default                         | Notes                                                                                                |
| ------------ | ------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `transition` | `"cut"`                         | `"cut"`, `"card"`, `"fade"`, or live frame-overlapping `"whip-pan"`, `"slide"`, and `"zoom-through"` |
| `duration`   | 2400 for a card, 500 for a fade | ms, fades included. A card takes at least 1200                                                       |

`progressBar` defaults to `false`. `true` draws one segment per chapter, or one for the whole video on a single take. An object accepts `position` (`"bottom"` or `"top"`), `height` (4, scaled with the page), `color` (the configured `theme.accent` or white), `trackColor` (`"rgba(255,255,255,0.22)"`) and `labels` (`false`, set `true` for the active chapter name).

The render writes `chapters.txt` next to the first file (`<name>-chapters.txt` for a file not named `output.*`): YouTube's chapter list, `0:00 Name`, at each chapter's start in the video, a card counted with the chapter it names. With fewer than 3 chapters, or one shorter than 10 s, it writes none and says why. A chapter that failed or was never recorded is left out of the video, with a warning.

## audio

| Key           | Default | Notes                                                                                                                                   |
| ------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `music`       | none    | A file looped to the video's length. Relative paths are read from the folder `render` runs in, then the take folder. `false` removes it |
| `musicVolume` | 0.35    | 0 to 1                                                                                                                                  |
| `fadeIn`      | 600     | ms                                                                                                                                      |
| `fadeOut`     | 1800    | ms, over the end                                                                                                                        |
| `clicks`      | false   | `true` or `{ style, volume }`. `"subtle"` defaults to 0.35, `"crisp"` to 0.45                                                           |
| `keys`        | false   | `true` or `{ style, volume }`. `"soft"` defaults to 0.22, `"mechanical"` to 0.32                                                        |

`audio.clicks` and `audio.keys` synthesize sounds at render time without audio assets. `true` selects subtle clicks or soft keys. They follow the edited timeline, skip trimmed events and leave instant text insertion silent. The top-level `keys` setting controls only the on-screen overlay.

`s.sound(file, { volume })` cues are recorded in the scenario and mix on top of the music.

## voiceover

Speech made on this machine at render time from the take's captions and `s.say()` lines, mixed into an MP4's or WebM's audio. Default `false`. `true` or an object turns it on; an object merges into the saved one, and `true` keeps it. Nothing is sent anywhere.

| Key        | Default           | Notes                                                                                                                                                                                                                                                                                                                                                       |
| ---------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `voice`    | the engine's      | A name `say -v '?'` lists, or what a command's `{voice}` gets                                                                                                                                                                                                                                                                                               |
| `rate`     | the engine's      | Words per minute, 50 to 600: `say -r`, or a command's `{rate}`                                                                                                                                                                                                                                                                                              |
| `command`  | none: macOS `say` | A local text-to-speech command, as one string split the way a shell splits words, or a list of words. Run without a shell. `{out}` (required) is the file it writes, in any format ffmpeg reads; `{text}` is the line as one argument, and without it the line goes to stdin; `{voice}` and `{rate}` need those keys set. A leading `~/` is the home folder |
| `volume`   | 1                 | The speech's, 0 to 4                                                                                                                                                                                                                                                                                                                                        |
| `captions` | `true`            | Speak each caption's words. `false` speaks only the `s.say()` lines                                                                                                                                                                                                                                                                                         |

A line starts when its caption or `s.say()` happens. When it would still be speaking as the next line starts, the next action begins (the cursor moves, a click, a key, a scroll, a new page) or the take ends, the video holds still on that frame until the line ends and 250 ms more; a hold that would fall inside a camera move comes before the move. A spoken caption stays up until its line ends, even past `s.caption(null)`. The music ducks to 0.3 of its volume from 150 ms before each line to 400 ms after it.

Clips are cached in `<take>/voiceover/<hash>.wav` (48 kHz mono), by engine, voice, rate, command and words; `volume` and `captions` don't change a clip. A GIF or WebP output leaves the voiceover out and plays without its holds; subtitle files are timed as the voiced video plays. The lists a render prints and `screenplay frame --at` keep the take's clock without the holds; `durationMs` is the voiced video's length.

## Capture keys

These are read while recording, so changing them means recording again: `viewport` (`width` 1920, `height` 1080, `deviceScaleFactor` 2, `isMobile` false, `hasTouch` false; `--viewport phone` is 390x844 at 3x with both on, `--viewport tablet` 820x1180 at 2x), `capture` (`format` `"jpeg"`, `quality` 92, `mode` `"screencast"` or `"deterministic"`, `fps` 60, the frames a second of page time a deterministic take draws), `motion` (cursor speed, typing pace, click hold) and `browser`. For 4K output, record with `output` 3840x2160 and `deviceScaleFactor: 3`.
