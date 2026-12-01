---
name: screenplay-look
description: Restyle and re-output screenplay takes without recording again. Covers `screenplay render <take>` with other config, the look a take saves and --reset-look, the frame (background, padding, browser window, shadow, fit), cursor, key overlay, caption style, intro and outro title cards, a music bed, output size and fps, vertical and square cuts, 4K capture at a higher device scale, lossless masters for an editor, and motion blur. Use when a screenplay recording needs a different background, window, cursor, cards, music, size or aspect ratio, a social cut, a sharper or lossless file, or when choosing those settings before a take. Recording a take is the screenplay skill; changing its steps, zooms, spotlights or captions is the screenplay-scenarios skill. Editing footage in a video editor is outside both.
---

# screenplay looks

A take keeps its raw frames and an event log (`manifest.json`), and the cursor, camera, frame and overlays are drawn from them at render time. So the look of a take can change as often as needed without recording again. Every look key with its default is in `references/look-config.md`.

## Render or record again

```
What do you want to change?
├── Background, padding, corners, shadow, browser window, fit
│   cursor, key overlay, caption style, title cards, music
│   output size, fps, format, quality, lossless, motion blur
│   automatic zoom settings, how trimmed waits are cut
│   → render the take again (output, frame, cursor, zoom, idleTrim, keys,
│     captions, cards, audio)
├── The capture: viewport size, device scale (sharpness, 4K), browser settings,
│   cursor speed and typing pace (motion)
│   → record again with the new config
└── What happens: a zoom, spotlight, caption text, sound cue, a pause
    → edit the scenario, then record again (the screenplay-scenarios skill)
```

Rendering takes seconds. Never record again for something on the first branch.

## Render a take

```bash
npx screenplay render recordings/demo-<time> --config '{"frame":{"background":"#0b0b0f","window":"macos"}}'
```

- **Without `-o`, a render replaces `output.mp4`** and its `output-keyframes.jpg`. Give every variant its own file: `-o recordings/demo-<time>/dark.mp4`. The keyframe sheet is named after the video (`dark-keyframes.jpg`).
- **The take remembers its look.** A render saves its look settings in `manifest.json` as `renderConfig`. The next render starts from the recorded config, then that saved look, then its own flags. So a render without flags repeats the last look.
- **For several outputs from one take, render each with `--reset-look`, its whole look and its own `-o`.** A render merges its flags into the saved look and never removes one, so after a vertical cut a plain `render` is vertical too. `--reset-look` starts again from the recorded config.
- Check every render on its keyframe sheet, about one frame a second of the finished video.
- Over the SDK: `renderRecording({ recordingDir, outFile, config, resetLook })`.

## The frame

- **Background:** a CSS colour, a gradient, or `{ image: "bg.png", fit: "cover" }` (or `"contain"`). The default is a purple-to-pink gradient. A relative image path is read from the folder `render` runs in and saved as absolute.
- **Padding** (96 output px) and **borderRadius** (16). `padding: 0` with `borderRadius: 0` and `shadow: false` gives a full-bleed page with no frame.
- **Shadow:** `{ blur: 60, offsetY: 24, color: "rgba(0,0,0,0.45)" }`, or `false`. A partial object keeps the other two defaults.
- **Window:** `"macos"` draws a browser window with traffic lights and the page's address in its bar, `"minimal"` a plain bar, and `{ style, dark: true, url: false }` tunes it. Use a window when the video shows more than one page, because the address bar tells the viewer where they are.

## Cursor, keys and captions

- **Cursor:** `size` is `small` (24), `default` (36), `large` (48), `xl` (64) or a pixel height at 1080p, and it scales with the output. `style: "dot"` with `color` draws a dot. `clickRipple` and `clickScale` are on. `enabled: false` hides it. Pick `large` for a vertical cut or a video watched on a phone.
- **Key overlay:** `keys.mode` is `shortcuts` (chords and special keys from `press()`), `all` (typed text too), `manual` or `off`. `platform: "windows"` writes Ctrl and Alt instead of ⌘ and ⌥.
- **Captions:** `captions.fontSize` (36 at 1080p), `position` (`bottom` or `top`), `offset` and `maxWidth`. Move captions to `top` when the action sits at the bottom of the page. Caption text is a scenario step, not a look.
- Captions and title cards use Inter, which ships with the package, so they look the same on every machine.

## Title cards and music

```json
{
  "cards": { "intro": { "title": "Acme", "subtitle": "Deploys in seconds" }, "outro": { "title": "Try it at acme.dev" } },
  "audio": { "music": "bed.mp3", "musicVolume": 0.35 }
}
```

- An intro plays over the frame background and fades into the video; an outro fades in over the last frame. Each lasts `duration` ms (2400 by default). Keep a title to five words or fewer and a subtitle to one line, because a card is on screen for 2.4 s. `false` removes a card that an earlier look added.
- The music bed loops to the video's length, fades in over `fadeIn` (600 ms) and out over `fadeOut` (1800 ms). `s.sound()` cues from the scenario mix on top. Keep `musicVolume` at 0.35 or lower under a voiceover added later in an editor.
- A relative music path is read from the folder `render` runs in, then from the take folder.

## Size, fps and cuts

- `--width`, `--height` and `--fps` set the output; both sides must be even. The default is 1920x1080 at 60 fps. `output.format: "webm"` writes VP9; `crf` (18) trades size for quality, lower is better.
- **A vertical or square cut of a 16:9 take:** `frame.fit: "fill"` crops the page to fill the output and pans to follow the cursor. During an `s.zoom()` it holds on the zoom's target, centred when the target is wider than the crop.
  ```bash
  npx screenplay render <take> --reset-look --width 1080 --height 1920 --config '{"frame":{"fit":"fill"},"cursor":{"size":"large"}}' -o <take>/vertical.mp4
  ```
  Square is `--width 1080 --height 1080`. A fill cut shows only a column around the cursor, or around a zoom's target, so text wider than the column is cut off, and the first frame frames the viewport's centre, where the cursor starts. Check the keyframe sheet for both.

```
Which vertical?
├── The action sits in one narrow area (a form, a sidebar, a button) → fill cut of the 16:9 take
└── The action spreads across the width, or the app has a mobile layout
    → record a separate take with a portrait viewport, such as
      --viewport 540x960 --width 1080 --height 1920. The app lays itself out
      for the narrow screen and the whole page fits the frame.
```

## Sharpness and 4K

- Capture runs at the device scale: the default 1920x1080 viewport at `deviceScaleFactor: 2` records 3840x2160 frames, which keeps a zoom sharp in a 1080p video.
- **For 4K output,** record again with `output: { width: 3840, height: 2160 }` and `--dpr 3` (`viewport.deviceScaleFactor: 3`), so zooms still have pixels to show. Device scale is capture, so render alone can't raise it. A session runs at the scale it started with (2x by default), so a 3x take in a 2x session runs in a fresh browser. That take logs in only if the scenario logs in itself, as exported scenarios do.
- Off macOS, headless Chromium composites in software and a 2x capture of a scrolling page drops to about 40 fps. Capture at `--dpr 1.5` to keep 60.

## Masters and motion blur

- **`output.lossless: true`** encodes without loss (x264 at `-qp 0`, or lossless VP9 with `format: "webm"`) for a master handed to an editor. It is several times larger: a 10 s 1080x1920 test take went from 1.8 MB to 12.9 MB. Its H.264 profile (High 4:4:4 Predictive) doesn't open in Safari or QuickTime, so never send a lossless file as the shareable video. Render the master with its own `-o`. The saved look then has lossless on, so give the next shareable render `--reset-look`, or `"lossless": false` in its config.
- **Motion blur** is on: fast zooms and cursor moves blur like a camera's shutter, and frames where nothing moves fast cost nothing extra. Turn it off with `output.motionBlur.enabled: false` for a still-frame export or when UI text must stay crisp during camera moves. `samples` (16) and `shutter` (0.35) tune it.

## Reference

`references/look-config.md`: every look key, its default and what it does.
