---
name: screenplay-look
description: Restyle and re-output screenplay takes without recording again. Covers `screenplay render <take>` with other config, the look a take saves and --reset-look, several files from one render, presets for where the video goes (a README GIF, a GitHub attachment under 10 MB, 16:9, 9:16 for Shorts, Reels and TikTok, 1:1, 4:5 for Instagram and LinkedIn), GIFs and file-size limits, the frame (background, padding, browser window, shadow, fit), cursor, key overlay, caption style, intro and outro title cards, a music bed, output size and fps, 4K capture at a higher device scale, lossless masters for an editor, motion blur, and camera edits that remove, move, retarget or add a zoom on a finished take, with screenplay frame to read a box off the page. Use when a screenplay recording needs a different background, window, cursor, cards, music, size, aspect ratio or format, a GIF, a social or vertical cut, a file under a size limit, a sharper or lossless file, a zoom fixed or taken out, or when choosing those settings before a take. Recording a take is the screenplay skill; changing its steps, spotlights or captions, or the zooms of future takes, is the screenplay-scenarios skill. Editing footage in a video editor is outside both.
---

# screenplay looks

A take keeps its raw frames and an event log (`manifest.json`), and the cursor, camera, frame and overlays are drawn from them at render time. Every look key with its default is in `references/look-config.md`.

GIFs, presets, a repeated `-o`, `output.maxBytes`, camera edits and `screenplay frame` need the release after 0.3.0. Run `npx screenplay --version` first. On 0.3.0, render one MP4 or WebM per command and convert a GIF outside screenplay.

## Render or record again

```
What do you want to change?
├── Background, padding, corners, shadow, browser window, fit
│   cursor, key overlay, caption style, title cards, music
│   output size, fps, aspect ratio, format (MP4, WebM, GIF), size limit,
│   quality, lossless, motion blur, automatic zoom settings, how trimmed waits are cut
│   → render the take again (output, frame, cursor, zoom, idleTrim, keys,
│     captions, cards, audio)
├── A zoom: in the wrong place, at the wrong moment, too tight, or not wanted,
│   or a moment that needs one → render with camera edits (Fix a zoom, below)
├── The capture: viewport size, device scale (sharpness, 4K), browser settings,
│   cursor speed and typing pace (motion)
│   → record again with the new config
└── What happens: a spotlight, caption text, sound cue, a pause
    → edit the scenario, then record again (the screenplay-scenarios skill)
```

Rendering takes seconds. Never record again for something on the first two branches.

## Which file

Ask where the video will be watched, then pick from this tree. Each leaf is a preset; `references/look-config.md` lists what each one sets.

```
Where will it be watched?
├── Inline in a README, issue or pull request, playing with no click
│   → --preset readme: a GIF, 960 px at 20 fps, kept under GitHub's 10 MB image limit
├── Attached to a GitHub issue or pull request, with sound or over 20 s
│   → --preset github: an MP4, 1920x1080 at 30 fps, under the 10 MB a free plan attaches
├── YouTube, X, a website, a slide
│   → the default MP4, or --preset landscape when the take's saved look is another shape
├── Shorts, Reels, TikTok, Stories → --preset vertical (9:16). Walk "Which vertical?" first
├── Instagram or LinkedIn feeds → --preset portrait (4:5), because both are watched on phones
├── A feed that shows squares → --preset square (1:1)
└── An editor, for a voiceover or cuts → a lossless master (Masters, below)
```

When the user names several places, give each its own file in one render (next section). Never pick one shape for all of them: a 16:9 video in a 9:16 feed plays as a letterbox a third of the screen high.

## Render a take

```bash
npx screenplay render <take> -o <take>/demo.mp4 --preset readme --preset vertical
```

- **Each `-o` and each `--preset` is one file**, all from one command. `--preset name` writes `<take>/<name>.<format>`; `--preset name=path/file.mp4` names the file. With neither, the render writes the scenario's `outputs` list, or `<take>/output.<format>`, replacing the last one.
- **The extension picks the format:** `.mp4`, `.webm` or `.gif`. `-o x.gif` needs no config.
- **The take remembers its look, and a preset is never part of it.** A render saves its `--config` and `--width`/`--height`/`--fps` in `manifest.json` as `renderConfig`, and the next render starts from the recorded config, then that look, then its own flags. A preset sits on top of all of them for the keys it sets, and only for its own file. So after `--preset vertical`, a plain render is still 16:9.
- **Several files that differ in more than shape** (a dark and a light background, a master and a shareable file) → one render each, each with `--reset-look`, its whole look and its own `-o`. A render merges its flags into the saved look and never removes one, so without the reset the second file inherits the first file's look. The last of those renders leaves its look saved for every later plain render, so run the take's main look last.
- **Check the keyframe sheet of every file** the JSON lists (`keyframes`, or each entry of `outputs`), because a vertical or square cut can crop away what the 16:9 sheet shows. Files drawn alike, such as an MP4 and a WebM of one look, share one sheet.
- `record` takes `--preset` too, and the MCP `screenplay_record` takes `{ presets: [...] }`. Both write the take's own video first, then one file per preset. To make a scenario always write the same files, put them in its config: `outputs: [{}, { preset: "readme", file: "docs/media/demo.gif" }]` (`{}` is the default file).

## GIFs

- The defaults are 960 px on the longer side, 20 fps, one 256-colour palette for the whole GIF, looping, and no sound: music and sound cues are left out. `output.gif` changes `size`, `fps` (at most 50, because browsers play a faster GIF in slow motion), `colors` and `loop`: `--config '{"output":{"gif":{"fps":30}}}'`. Never use `--fps` for a GIF: it sets the video's rate, does nothing to the GIF, and is saved for the next MP4. A smoother GIF is also a bigger one, so under the 10 MB limit a long take falls back to a lower rate anyway.
- **A GIF costs about 0.5 MB a second** at the defaults (the 10.5 s hero take is 5.3 MB as a GIF and 2.9 MB as an MP4). Plan README GIFs at 5 to 15 s. Before rendering a GIF of a take over 15 s, tell the user it will come out under 720 px or 12.5 fps to fit 10 MB, and offer a shorter take or an MP4.
- **Record a GIF's take with a 1280x720 viewport**: `viewport: { width: 1280, height: 720, deviceScaleFactor: 2 }` in the scenario's config, or `record --viewport 1280x720`. At 960 px, 14 px text from a 1920-wide page is drawn about 6 px tall and blurs; from a 1280-wide page it is about 9 px. The viewport is capture, so an existing take can't change it.
- **Every GIF is held to 10 MB**, GitHub's image limit: one that comes out larger is made again at a lower frame rate and size until it fits, without drawing the frames again. `output.maxBytes` (`"5MB"`, `"800KB"` or bytes; decimal units) sets another limit. `maxBytes: false` lifts it, only for a GIF that is never shown on GitHub, such as one on your own site. Read the result in the JSON:

```
The GIF's entry in the JSON (size, fps, warnings)?
├── At or above 720 px wide and 12.5 fps → ship it
├── Below 720 px or 12.5 fps → the take is too long for a GIF: text below 720 px is too small to read,
│   and under 12.5 fps the cursor stutters. Either cut the scenario to under 15 s (fewer beats, or
│   s.trim / s.lapse around waits; the screenplay-scenarios skill) and record again, which a render
│   can't do, or ask the user whether an MP4 will do: --preset github. GitHub plays an MP4 in a
│   README only when it is uploaded through its editor, not committed to the repo
└── A warning says it is still over the limit → the smallest GIF it made is kept. Trim the take, or ship an MP4
```

- `output.maxBytes` in `--config` is saved with the look, so it applies to every later file of that take, `false` included. To limit one file, use a preset that sets it (`readme`, `github`) instead.

## Vertical, square and portrait cuts

`--preset vertical`, `square` and `portrait` crop the 16:9 page to the output's shape (`frame.fit: "fill"`) and pan to follow the cursor, with a `large` cursor. During an `s.zoom()` the crop holds on the zoom's target, centred when the target is wider than the crop. A fill cut has no window bar and no padding, whatever the look says.

```
Which vertical?
├── The action sits in one narrow area (a form, a sidebar, a button) → --preset vertical on the 16:9 take
└── The action spreads across the width, or the app has a mobile layout
    → record a separate take with a portrait viewport, such as
      --viewport 540x960 --width 1080 --height 1920. The app lays itself out
      for the narrow screen and the whole page fits the frame.
```

A fill cut shows only a column around the cursor, so text wider than the column is cut off, and its first frame shows the viewport's centre, where the cursor starts. Check its keyframe sheet for both.

## Fix a zoom

The frames hold the whole page, so a zoom can go anywhere on it at render time. Every render's JSON, and `screenplay frame`'s, lists the take's `zooms` and its `timeline`:

- **`zooms`**: each has a number, `at` and `until` in seconds into the video, the `box` of page the view shows (not the box an edit passed), its `scale`, and whether it came from `s.zoom()` (`manual`) or a click (`auto`). With edits on, each edited zoom names its `edit`, a removed one says `removed: true`, and an added one comes last, without a number.
- **`timeline`**: the take's steps on the same clock, such as `{ "at": 4.0, "step": "click role=button name=\"Promote to production\"" }`, and its time-lapses and trimmed waits with their `until`. Use it to find the moment for a zoom the take lacks.

Find the zoom the user means by its time, or the moment by its step, then:

```
What is wrong?
├── A zoom shouldn't be there    → { "zoom": 2, "remove": true }
├── It frames the wrong thing    → { "zoom": 2, "box": { "x", "y", "width", "height" } } (read the box below)
├── Too tight or too loose       → { "zoom": 2, "scale": 1.8 }. Lower shows more of the page;
│                                   "slightly" is 10 to 15% (2.07 → 1.8)
├── Too early, late, short, long → { "zoom": 2, "at": 4.0, "until": 6.5 }
└── A moment needs one it lacks  → { "at": 4.3, "until": 7.0, "box": { … } }: `at` 0.5 s before the
                                    first frame the thing is on screen (find it with frame --at,
                                    starting from the step that brings it), so the camera arrives
                                    as it happens
```

```bash
npx screenplay frame <take> --at 4.5
npx screenplay render <take> --config '{"camera":[{"zoom":2,"remove":true},{"at":4.3,"until":7.0,"box":{"x":1130,"y":478,"width":100,"height":28}}]}'
```

- **Read a box from `screenplay frame`, never guess one.** It writes `<take>/frame-<at>s.png`: the page as captured, uncropped, with a grid in CSS pixels (labelled every 100), what the video shows dashed in cyan, and the cursor in a yellow ring. Box the element itself, edge to edge. Within 10 px is close enough, because the camera adds `zoom.margin` around the box. For a thin element (a progress bar, one line of text), the width sets the scale. It caps the scale at `zoom.maxScale` (3), and the view never leaves the page, so a small box near an edge sits off-centre in the view.
- **A zoom the user wants for N seconds** gets `until` = `at` + 0.7 + N: `until` is when the camera starts moving out, and it takes 0.7 s (`zoom.duration`) to move in. Never set `until` less than 1.5 s after `at`, or the camera never holds still. Inside a time-lapse in `timeline`, use `until` = `at` + N: the render adds the moves in real time on top, so the video grows by about 1.4 s.
- **Times are on the take's own clock**, without camera edits: the clock `zooms`, `timeline` and `frame --at` use, which stays the same however many edits are on. An edited video can run longer than that clock, because a zoom added inside a time-lapse plays its moves in real time (one added zoom made a 10.5 s take 12.2 s). So read times from the JSON, never from an edited video's keyframe sheet.
- **`camera` replaces the whole saved list**, because a render merges objects but replaces lists. Pass every edit the take should keep in each render, and `"camera": []` to drop them all.
- Two zooms can't overlap, because each would end the other early. A zoom may start while the one before it moves out (after its `until`); the camera moves straight on. The render names any two that overlap; remove or move one in the same render. An automatic zoom gives way to a manual one.
- An edited `auto` zoom holds still on its box, like an `s.zoom()`: it no longer pans with the cursor.
- Changing `zoom.auto`, `autoHold` or `autoLead` renumbers the automatic zooms. Set those first, then the edits.
- **Record again** only to zoom onto something that wasn't on screen at that moment (scrolled away, not open yet), or to make a moment last longer than the take did: the frames have nothing else to show.

**Check each edit with `screenplay frame --at`** in the middle of its hold (`at` + 0.7 s or later; inside a time-lapse, `at` + 0.1 s): the cyan box is what the video shows then. `frame` follows the take's clock, so inside a time-lapse a camera move takes a fraction of a second on it. The keyframe sheet has about one tile a second and blurs camera moves, so a two-second zoom can show on only one sharp tile. Then look over the keyframe sheet for the video as a whole.

## Frame, cursor, keys and captions

- **Window** `"macos"` when the video visits more than one page, because the address in its bar tells the viewer where they are. Otherwise leave it off: the bar takes 4% of the height.
- **No frame** (the page edge to edge): `padding: 0, borderRadius: 0, shadow: false`.
- **Cursor** `large` for any video watched on a phone, because the default 36 px at 1080p is a speck on a phone screen. The cut presets already set it.
- **Keys** `platform: "windows"` when the app's users are on Windows, so the overlay reads Ctrl and Alt, not ⌘ and ⌥.
- **Captions** `position: "top"` when the action sits in the bottom third of the page, because a bottom caption covers it. Caption text is a scenario step, not a look.

## Title cards and music

```json
{
  "cards": { "intro": { "title": "Acme", "subtitle": "Deploys in seconds" }, "outro": { "title": "Try it at acme.dev" } },
  "audio": { "music": "bed.mp3", "musicVolume": 0.35 }
}
```

- A title has five words or fewer and a subtitle one line, because a card is on screen for 2.4 s (`intro.duration`). `"intro": false` removes a card an earlier look added.
- Keep `musicVolume` at 0.35 or lower when a voiceover goes on later in an editor, so the voice stays on top. A relative music path is read from the folder `render` runs in, then from the take folder.

## Sharpness and 4K

- Capture runs at the device scale: the default 1920x1080 viewport at `deviceScaleFactor: 2` records 3840x2160 frames, which keeps a zoom sharp in a 1080p video.
- **For 4K output,** record again with `output: { width: 3840, height: 2160 }` and `--dpr 3` (`viewport.deviceScaleFactor: 3`), so zooms still have pixels to show. Device scale is capture, so a render alone can't raise it. A session runs at the scale it started with (2x by default), so a 3x take in a 2x session runs in a fresh browser. That take logs in only if the scenario logs in itself, as exported scenarios do.
- Off macOS, headless Chromium composites in software and a 2x capture of a scrolling page drops to about 40 fps. Capture at `--dpr 1.5` to keep 60.

## Masters and motion blur

- **`output.lossless: true`** encodes without loss for a master handed to an editor. It is several times larger (a 10 s 1080x1920 take went from 1.8 MB to 12.9 MB), and its H.264 profile doesn't open in Safari or QuickTime, so never send a lossless file as the shareable video. It takes no `maxBytes`. Render the master on its own with `--reset-look` and its own `-o`, then give the next shareable render `--reset-look` too, because the saved look now has lossless on.
- **Motion blur** is on: fast zooms and cursor moves blur like a camera's shutter. Turn it off with `output.motionBlur.enabled: false` for a still-frame export, or when UI text must stay crisp during camera moves.

## Reference

`references/look-config.md`: every look key, its default and what it does, the presets, and the render flags.
