# Look config

Every key `screenplay render` can change on an existing take, with its 0.3.0 default from `src/config.ts`. Pass them in a scenario's config, with `--config '{…}'`, or with the flags below. Nested objects merge into the defaults and into the take's saved look.

## Contents

- [render flags](#render-flags)
- [output](#output)
- [frame](#frame)
- [cursor](#cursor)
- [zoom](#zoom)
- [idleTrim](#idletrim)
- [keys](#keys)
- [captions](#captions)
- [cards](#cards)
- [audio](#audio)
- [Capture keys](#capture-keys)

## render flags

`npx screenplay render <take-dir>` takes:

| Flag | Does |
|---|---|
| `--config '{…}'`, `-c` | Any look keys, as JSON |
| `--width px`, `--height px`, `--fps n` | `output.width`, `output.height`, `output.fps` |
| `-o, --out file` | The video file. Default `<take>/output.<format>`, replaced on every render |
| `--reset-look` | Drop the look saved by earlier renders and start from the recorded config |
| `--no-contact-sheet` | Skip `<video>-keyframes.jpg` |

`render` also lists `--viewport`, `--dpr`, `--state`, `--profile`, `--chromium` and `--headed`, which it shares with `record`. They are capture settings and change nothing in a render. It prints `{ video, keyframes, durationMs }`.

Each render resolves its config as: defaults, then the recorded `config` in `manifest.json`, then the saved `renderConfig` (unless `--reset-look`), then its flags. It saves the merged look keys back as `renderConfig`.

## output

| Key | Default | Notes |
|---|---|---|
| `width`, `height` | 1920, 1080 | Both even. Independent of the capture size |
| `fps` | 60 | |
| `format` | `"mp4"` | H.264. `"webm"` is VP9. Both are tagged BT.709 |
| `crf` | 18 | Lower is better quality and larger. Ignored when lossless |
| `lossless` | false | x264 `-qp 0` (High 4:4:4 Predictive) or lossless VP9. A master for an editor: Safari and QuickTime can't open the H.264 one |
| `workers` | CPU count minus 2, at most 6 | Parallel Skia render workers |
| `motionBlur.enabled` | true | Blurs fast camera and cursor moves |
| `motionBlur.samples` | 16 | Most sub-frames averaged per frame. Slow moves use fewer |
| `motionBlur.shutter` | 0.35 | Fraction of a frame the shutter is open. 0.5 is a film camera's 180 degrees |

## frame

| Key | Default | Notes |
|---|---|---|
| `padding` | 96 | Output px around the page |
| `background` | `"linear-gradient(135deg, #1e1b4b 0%, #4c1d95 50%, #be185d 100%)"` | A CSS colour or gradient, or `{ image: "bg.png", fit: "cover" \| "contain" }` |
| `borderRadius` | 16 | Output px |
| `shadow` | `{ blur: 60, offsetY: 24, color: "rgba(0,0,0,0.45)" }` | `false` removes it. A partial object keeps the other defaults |
| `window` | false | `"macos"` (traffic lights), `"minimal"` (a plain bar), or `{ style, dark, url }`: `dark` false, `url` true (the page's address in the bar) |
| `fit` | `"contain"` | `"fill"` crops the page to fill the output and pans to follow the cursor, for 9:16 and 1:1 cuts of a 16:9 take. During an `s.zoom()` it holds on the zoom's target |

## cursor

| Key | Default | Notes |
|---|---|---|
| `enabled` | true | false hides the drawn cursor |
| `size` | `"default"` | `small` 24, `default` 36, `large` 48, `xl` 64, or px at 1080p. Scales with the output height |
| `style` | `"arrow"` | or `"dot"` |
| `color` | `"#ffffff"` | The dot's colour |
| `clickRipple` | true | An expanding ring on each click |
| `clickScale` | true | The cursor shrinks while the button is held |

## zoom

The camera moves are planned from the event log, so these change on render. Explicit `s.zoom()` steps stay where the scenario put them.

| Key | Default | Notes |
|---|---|---|
| `auto` | true | Zoom toward clicks and typing |
| `autoScale` | 1.6 | Scale of an automatic zoom |
| `autoHold` | 1500 | ms an automatic zoom stays after the last interaction |
| `autoLead` | 600 | ms before a click the automatic zoom starts |
| `duration` | 700 | ms of a camera move |
| `easing` | `"smooth"` | `linear`, `smooth`, `snappy`, `spring`, `easeOut`, `easeIn`, or `[x1, y1, x2, y2]` |
| `maxScale` | 3 | Caps every zoom |
| `margin` | 0.12 | Fraction of the viewport kept around a zoom target |
| `followCursor` | true | Pan to keep the cursor in view while an automatic zoom is on. An `s.zoom()` holds still on its target, unless it passes `{ follow: true }`, and then pans only as far as keeps the target in frame |

## idleTrim

| Key | Default | Notes |
|---|---|---|
| `enabled` | true | Applies only to waits wrapped in `s.trim()` or given `edit: "trim"` |
| `threshold` | 1500 | ms; shorter idle stretches are left alone |
| `keep` | 600 | ms a trimmed stretch is cut down to |
| `protectCamera` | true | Never cut inside a zoom, or speed one up in a time-lapse |

## keys

| Key | Default | Notes |
|---|---|---|
| `mode` | `"shortcuts"` | `shortcuts`: chords and special keys from `press()`. `all`: typed text too. `manual`: only steps with `showKeys: true`. `off` |
| `hold` | 1200 | ms a shortcut stays after its last key |
| `gap` | 900 | ms; typed characters closer than this join one pill |
| `platform` | `"mac"` | ⌘ ⌥ ⌃ ⇧, or `"windows"` for Ctrl, Alt, Win |
| `position` | `"bottom"` | or `"top"` |
| `offset` | 0.1 | Distance from the edge, as a fraction of output height |
| `fontSize` | 34 | px at 1080p |

## captions

The text comes from `s.caption()` steps in the scenario. These set how it looks.

| Key | Default | Notes |
|---|---|---|
| `fontSize` | 36 | px at 1080p |
| `position` | `"bottom"` | or `"top"` |
| `offset` | 0.06 | Distance from the edge, as a fraction of output height |
| `maxWidth` | 0.72 | Widest a caption gets, as a fraction of output width, before it wraps |

## cards

| Key | Default | Notes |
|---|---|---|
| `intro` | none | `{ title, subtitle?, duration? }` before the first frame, over the frame background, fading into the video. `false` removes one |
| `outro` | none | The same, after the last frame, fading in over it |
| `duration` | 2400 | ms on screen, fade included |

## audio

| Key | Default | Notes |
|---|---|---|
| `music` | none | A file looped to the video's length. Relative paths are read from the folder `render` runs in, then the take folder. `false` removes it |
| `musicVolume` | 0.35 | 0 to 1 |
| `fadeIn` | 600 | ms |
| `fadeOut` | 1800 | ms, over the end |

`s.sound(file, { volume })` cues are recorded in the scenario and mix on top of the music.

## Capture keys

These are read while recording, so changing them means recording again: `viewport` (`width` 1920, `height` 1080, `deviceScaleFactor` 2), `capture` (`format` `"jpeg"`, `quality` 92), `motion` (cursor speed, typing pace, click hold) and `browser`. For 4K output, record with `output` 3840x2160 and `deviceScaleFactor: 3`.
