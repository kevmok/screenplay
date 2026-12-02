---
name: screenplay-look
description: Restyle and re-output screenplay takes without recording again. Covers `screenplay render <take>` with other config, quick drafts (--draft) for trying a look, the look a take saves and --reset-look, several files from one render, presets for where the video goes (a README GIF, a GitHub attachment under 10 MB, 16:9, 9:16 for Shorts, Reels and TikTok, 1:1, 4:5 for Instagram and LinkedIn), GIFs, animated WebPs, gifski, subtitle files (WebVTT, SRT) and file-size limits, the frame (background, padding, browser window, a phone or tablet device frame, shadow, fit), cursor, key overlay, caption and callout style, redaction style and boxes that hide private data on a finished take, intro and outro title cards, a music bed, a local voiceover that speaks the captions (macOS say or a local TTS command such as Piper, never a cloud voice), output size and fps, 4K capture at a higher device scale, deterministic capture that keeps every frame of a heavy page or a Linux machine without a GPU, lossless masters for an editor, motion blur, how fast loading spinners play, and edits that remove, move, retime, reword or add a zoom, caption or spotlight on a finished take, onto an element by its role and name or onto a box, with screenplay frame to look at a moment. Use when a screenplay recording needs a different background, window, cursor, cards, music, narration or spoken captions, size, aspect ratio or format, a GIF or WebP, subtitles of the captions, a social or vertical cut, a file under a size limit, a sharper or lossless file, a loading spinner that plays too fast or too slow, a zoom, caption or spotlight the user says is wrong, a name or figure left showing in a take, or when choosing those settings before a take. Recording a take is the screenplay skill; changing its steps, or the zooms, captions and spotlights of takes still to record, is the screenplay-scenarios skill. Editing footage in a video editor is outside both.
---

# screenplay looks

A take keeps its raw frames and an event log (`manifest.json`), and the cursor, camera, frame and overlays are drawn from them at render time. Every look key with its default is in `references/look-config.md`.

GIFs, WebPs, gifski, subtitle files, presets, a repeated `-o`, `output.maxBytes`, camera edits, the voiceover, `screenplay frame` and `--draft` need the release after 0.3.0, and edits that name an element need a take recorded with it. Run `npx screenplay --version` first. On 0.3.0, render one MP4 or WebM per command and convert a GIF outside screenplay.

## Render or record again

```
What do you want to change?
├── Background, padding, corners, shadow, browser window, device frame, fit
│   cursor, key overlay, caption and callout style, title cards, music
│   output size, fps, aspect ratio, format (MP4, WebM, GIF, WebP), subtitles, size limit,
│   quality, lossless, motion blur, automatic zoom settings, how trimmed waits are cut,
│   how fast loading spinners play
│   → render the take again (output, frame, cursor, zoom, idleTrim, loading, keys,
│     captions, callouts, cards, audio)
├── Spoken narration of the captions, another voice or speed → render with voiceover (Voiceover, below)
├── A zoom, caption or spotlight: in the wrong place, at the wrong moment, the wrong
│   words, not wanted, or one a moment lacks
│   → render with edits (Fix a zoom, caption or spotlight, below)
├── Private data showing, or the redaction's style → render with redact (Hide private data, below)
├── The capture: viewport size, device scale (sharpness, 4K), capture mode (frames dropped),
│   browser settings, cursor speed and typing pace (motion)
│   → record again with the new config
└── What happens on the page: a step, a callout, a sound cue, a pause, and the zooms,
    captions and spotlights of takes still to record
    → edit the scenario, then record again (the screenplay-scenarios skill)
```

Rendering takes seconds. Never record again for something on the first two branches.

## Draft, then render

`--draft` writes `<take>/draft.mp4` and `draft-keyframes.jpg`: half the video's size, at most 30 fps, no motion blur, encoded with x264's fastest preset. The 10.6 s hero example drafts in 0.6 s against 3.7 s for its video, so a draft per change costs under a second.

```
What is this render for?
├── Trying a look the user hasn't settled: background, padding, window, cursor, keys,
│   caption style, cards, a camera edit, a vertical or square crop
│   → --draft, with the look in --config. One draft per change; read draft-keyframes.jpg
├── The look is settled, or the file will be watched, attached or shipped
│   → the full render, with the --config of the draft the user chose
└── Judging what a draft leaves out: motion blur, how sharp text is, 4K, a GIF's colours,
    a file's size or size limit, a lossless master
    → the full render, because a draft has none of these
```

- **A draft never saves the look**, so ten tries leave the take's look as it was. The full render with the chosen `--config` is what saves it. Never skip that render: without it, the next plain render goes back to the old look.
- **A draft keeps the video's timing**: every zoom, caption, card and cut starts and ends when it does in the video. So check when a camera edit starts and ends on a draft (Fix a zoom, caption or spotlight, below).
- **A draft is one MP4.** It takes one `-o` (an `.mp4`) or one `--preset` at most. `--draft --preset vertical` drafts the vertical cut at 540x960, which is the quickest way to see what a crop cuts off. For a GIF, draft its look as an MP4, then render the GIF once, because its colours and size only show in the GIF.
- **`record --draft`** (`screenplay_record {file, draft: true}`) renders a draft instead of the video. Use it only when the look will change after the take. A take whose look is settled records without it, because the full render it still needs would cost the draft's time on top.

## Which file

Ask where the video will be watched, then pick from this tree. Each leaf is a preset; `references/look-config.md` lists what each one sets.

```
Where will it be watched?
├── Inline in a README, issue or pull request, playing with no click → walk "GIF or WebP?" (below)
├── Attached to a GitHub issue or pull request, with sound or over 20 s
│   → --preset github: an MP4, 1920x1080 at 30 fps, under the 10 MB a free plan attaches
├── YouTube, X, a website, a slide
│   → the default MP4, or --preset landscape when the take's saved look is another shape
├── Shorts, Reels, TikTok, Stories → a take recorded at a phone size: --preset phone (9:16 on a
│   phone's screen); any other take: --preset vertical (9:16). Walk "Which vertical?" first
├── Instagram or LinkedIn feeds → --preset portrait (4:5), because both are watched on phones
├── A feed that shows squares → --preset square (1:1)
└── An editor, for cuts or a voice recorded by a person → a lossless master (Masters, below)
```

The take has captions and the video goes to YouTube, LinkedIn, a website's `<video>` or a translator → also write subtitles (Subtitles, below).

When the user names several places, give each its own file in one render (next section). Never pick one shape for all of them: a 16:9 video in a 9:16 feed plays as a letterbox a third of the screen high.

## Render a take

```bash
npx screenplay render <take> -o <take>/demo.mp4 --preset readme --preset vertical
```

- **Each `-o` and each `--preset` is one file**, all from one command. `--preset name` writes `<take>/<name>.<format>`; `--preset name=path/file.mp4` names the file. With neither, the render writes the scenario's `outputs` list, or `<take>/output.<format>`, replacing the last one.
- **The extension picks the format:** `.mp4`, `.webm`, `.gif` or `.webp`, and `.vtt` or `.srt` writes the captions as subtitles. `-o x.gif` needs no config.
- **The take remembers its look, and a preset is never part of it.** A render saves its `--config` and `--width`/`--height`/`--fps` in `manifest.json` as `renderConfig`, and the next render starts from the recorded config, then that look, then its own flags. A preset sits on top of all of them for the keys it sets, and only for its own file. So after `--preset vertical`, a plain render is still 16:9.
- **Several files that differ in more than shape** (a dark and a light background, a master and a shareable file) → one render each, each with `--reset-look`, its whole look and its own `-o`. A render merges its flags into the saved look and never removes one, so without the reset the second file inherits the first file's look. The last of those renders leaves its look saved for every later plain render, so run the take's main look last.
- **Check the keyframe sheet of every file** the JSON lists (`keyframes`, or each entry of `outputs`), because a vertical or square cut can crop away what the 16:9 sheet shows. Files drawn alike, such as an MP4 and a WebM of one look, share one sheet.
- `record` takes `--preset` too, and the MCP `screenplay_record` takes `{ presets: [...] }`. Both write the take's own video first, then one file per preset. To make a scenario always write the same files, put them in its config: `outputs: [{}, { preset: "readme", file: "docs/media/demo.gif" }]` (`{}` is the default file).

## GIFs and WebPs

```
GIF or WebP?
├── Readers may open it in Safari 15 or older, an email, or anywhere outside a browser
│   → --preset readme (GIF). Safari before 16 shows only a WebP's first frame, and a GIF
│     plays everywhere an image shows
├── A README, issue, pull request or web page in current browsers
│   → --preset webp. On the 10.6 s hero take the WebP is 1.5 MB against 5.2 MB for the
│     GIF, at higher fidelity (SSIM 0.989 against 0.986), so a take up to about 60 s
│     fits GitHub's 10 MB at full size where a GIF fits about 20 s
└── The user asks for a GIF by name → a GIF. Ask whether gifski is wanted (gifski, below)
```

Render both in one command when unsure (`--preset readme --preset webp`): they share one drawing, so the second file costs about 2 s of encoding.

- **gifski** (`output.gif.encoder: "gifski"`) gives a GIF a palette per frame: on the hero take 5.9 MB at SSIM 0.996, against 5.2 MB at 0.986 from ffmpeg, whose ordered dithering leaves a dot pattern on dark gradients. Use it for a GIF whose background is a gradient or a photo, or when the user calls the GIF grainy. Run `gifski --version` first; without it the render fails with `brew install gifski`. Never install gifski without asking the user, because it is a system package. Never set it in a scenario's config that CI renders, because CI has no gifski and ffmpeg stays the default for that reason. gifski ignores `gif.colors`.
- **WebP settings** are `output.webp`: `size` (960), `fps` (20, at most 50), `quality` (85), `lossless`, `loop`. Keep `quality` at 80 or above: at 75 the hero take's gradient shows blocks (SSIM 0.980), and 90 buys 0.003 SSIM for 20% more bytes. Never set `lossless` for a README: the hero take came out 6.5 MB, larger than the GIF. A WebP needs the ffmpeg screenplay installs; with `FFMPEG_PATH` pointing at an ffmpeg without libwebp (Homebrew's), the render fails before drawing. Unset `FFMPEG_PATH`.
- The defaults are 960 px on the longer side, 20 fps, one 256-colour palette for the whole GIF, looping, and no sound: music and sound cues are left out. `output.gif` changes `size`, `fps` (at most 50, because browsers play a faster GIF in slow motion), `colors` and `loop`: `--config '{"output":{"gif":{"fps":30}}}'`. Never use `--fps` for a GIF: it sets the video's rate, does nothing to the GIF, and is saved for the next MP4. A smoother GIF is also a bigger one, so under the 10 MB limit a long take falls back to a lower rate anyway.
- **A GIF costs about 0.5 MB a second** at the defaults, a WebP about 0.15 MB (the 10.6 s hero take is 5.2 MB as a GIF, 1.5 MB as a WebP and 2.9 MB as a 1080p MP4). Plan README GIFs at 5 to 15 s. Before rendering a GIF of a take over 15 s, tell the user it will come out under 720 px or 12.5 fps to fit 10 MB, and offer a shorter take or an MP4.
- **Record a GIF's take with a 1280x720 viewport**: `viewport: { width: 1280, height: 720, deviceScaleFactor: 2 }` in the scenario's config, or `record --viewport 1280x720`. At 960 px, 14 px text from a 1920-wide page is drawn about 6 px tall and blurs; from a 1280-wide page it is about 9 px. The viewport is capture, so an existing take can't change it.
- **Every GIF and WebP is held to 10 MB**, GitHub's image limit: one that comes out larger is made again at a lower frame rate and size until it fits, without drawing the frames again. `output.maxBytes` (`"5MB"`, `"800KB"` or bytes; decimal units) sets another limit. `maxBytes: false` lifts it, only for a GIF that is never shown on GitHub, such as one on your own site. Read the result in the JSON:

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

- The size ladder is the same for a WebP and a gifski GIF, and so is the tree above: read its size and fps the same way.
- `output.maxBytes` in `--config` is saved with the look, so it applies to every later file of that take, `false` included. To limit one file, use a preset that sets it (`readme`, `github`) instead.

## Subtitles

- `-o <take>/captions.vtt` (or `.srt`) writes the captions alone, in under a second, without drawing a frame. `output.subtitles: ["vtt", "srt"]` in `--config` writes them next to every video of that render (`demo.mp4` and `demo.vtt`), and is saved with the look like any `output` key.
- **WebVTT for the web** (a `<track>` in a `<video>`, and most upload forms); **SRT** only when a form or an editor refuses VTT. Both hold the same cues.
- Cues start where a caption starts fading in and end where it has faded out, on the clock of the file they go with. A caption reworded or moved with a `camera` edit is in the subtitles as edited, so pass the same `camera` list to the subtitle render as to the video's. Write subtitles in the same render as the video they belong to, or with the same look: a different `fps` or cards change the clock.
- The captions are already drawn into the video. A player that shows the subtitle file as well shows each caption twice, so hand the file to the platform as captions viewers turn on, never as forced subtitles.
- A take with no `s.caption()` steps writes no subtitle file and the render warns; captions are scenario steps (the screenplay-scenarios skill).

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

## Browser window, device frame or fill crop

```
What size was the take recorded at? (manifest.json "viewport")
├── A phone's (short side 600 CSS px or less, as --viewport phone records)
│   ├── 9:16 → --preset phone: the phone fills a 1080x1920 frame
│   └── 16:9 → frame.device "phone" at 1920x1080: the phone stands in the middle
├── A tablet's (--viewport tablet) → frame.device "tablet", 1080x1920 for an upright page,
│   1920x1080 for one on its side
└── A desktop's
    ├── 16:9 → window "macos" when the video visits more than one page, else the bare page
    └── 9:16, 1:1, 4:5 → the fill crop of Vertical, square and portrait cuts. Never a device
```

- **Never put a device on a desktop take.** Its screen shows the desktop layout shrunk until the text is unreadable, and the render warns with the take's viewport. The viewport is capture: record again with `--viewport phone` (the screenplay-scenarios skill).
- **`fit: "fill"` draws no device**, as it draws no window, and the render says so. A preset that sets fill (`vertical`, `square`, `portrait`) drops the device for its file; use `--preset phone` for a phone take's 9:16 file.
- **A device replaces the window** and ignores `borderRadius`. `padding` is the gap between the body and the frame's edge, and `shadow` falls behind the body.
- **The camera zooms on the screen and the body stays still**, so a zoom never pushes the phone out of the frame. The status bar, camera cutout and home indicator stay too.
- **Dark body by default**, because the black bezel outlines the screen against a white page. `{ "color": "light" }` (silver rim, white bezel) only to match a brand or a light background, where the dark body is the heaviest thing in the frame.
- **Keep the status bar** (`statusBar: true`). It sits above the page in the colour of the page's top edge, and holds the camera cutout, so without it the cutout covers the page's header. Turn it off only for a page that leaves room for a status bar itself (an installed web app with `env(safe-area-inset-top)` padding). A phone on its side has none.
- **Leave `cursor.style` at `auto`**: a take recorded with touch gets a touch indicator that shows only while a tap is down. An arrow on a phone's screen tells the viewer it is a desktop browser pretending.
- **A phone take's GIF is 9:16**: at the default `gif.size` 960 it is 540x960. In a README, show it 320 px wide with `<img src="…" width="320">`, because a full-width 9:16 GIF fills two screens.

## Fix a zoom, caption or spotlight

When the user says a zoom, caption or spotlight is wrong, fix it with a render-time edit. Never record again for it: the frames hold the whole page, and the take's layout log (`layout.jsonl`) says where every named element on screen was after each step. Always these three steps:

1. **Look.** `npx screenplay frame <take> --at <seconds>` at the moment the user means.
2. **Edit.** One entry in the look's `camera` list for each change (the tree below).
3. **Render again**, then check each edit (Check the edits, below).

`frame` writes `<take>/frame-<at>s.png`, the page as captured with a grid in CSS pixels, what the video shows dashed in cyan, the spotlight dashed in yellow and the cursor in a yellow ring, and prints the lists every render prints too:

- **`zooms`, `captions`, `spotlights`**: each numbered (`zoom: 2`, `caption: 1`, `spotlight: 3`), with `at` and `until` in seconds into the video. A zoom has the `box` the view shows and its `scale`, a spotlight the `box` it lights, a caption its `text`. With edits on, an edited one names its `edit`, a removed one says `removed: true`, and an added one comes last, without a number.
- **`timeline`**: the take's steps, numbered on the same clock (`{ "step": 2, "at": 4.32, "name": "click role=button name=\"Promote to production\"" }`), and its time-lapses, trimmed waits and sped-up loading spans (`loading x4 (.spinner)`), unnumbered, with their `until`.
- **`elements`** (frame only): every named element on screen at that moment, as an edit names it, with its box: `group "Live deployment" 295,223 566x70`. A take without a layout log has none.

```
What is wrong?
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
└── A spotlight
    ├── lights the wrong thing     → { "spotlight": 2, "box": { "role": "region", "name": "Preview deployments" } }
    ├── wrong moment or length     → { "spotlight": 2, "at": 5, "until": 7.4 }
    ├── shouldn't be there         → { "spotlight": 2, "remove": true }
    └── missing                    → { "spotlight": { "role": "group", "name": "Build results" }, "at": 5.2, "until": 7.5 }
```

```bash
npx screenplay frame <take> --at 8
npx screenplay render <take> --config '{"camera":[{"zoom":2,"remove":true},{"zoom":{"role":"group","name":"Live deployment"},"at":8,"until":10.5}]}'
```

- **Name an element, never a box, when `frame` lists `elements`.** A named zoom is fitted the way `s.zoom()` fits one, onto what of the element is drawn, and a named spotlight follows its element when it moves, as a recorded one does. A box is a measurement you can get wrong. Copy the role and name from `elements` exactly, with its `nth` when it has one. A box is for a take without a layout log, or for part of an element.
- **Start at a `step` when the moment is a step** of the timeline (its number, a mark's name, or words of it, such as `"step": "Promote to production"`), because the step's time is exact. Use `at` for a moment inside a wait.
- **`hold` is seconds of video, in an edit.** `s.caption()`'s hold is ms; an edit's is not. A zoom or spotlight added needs `until` or `hold`; a caption added without one stays its reading time (900 ms plus 320 ms a word).
- **An element the render can't find fails it**, with the closest names on screen then and the moment it is on screen, if ever: `there is no dialog "Promote…" on screen at 9.0 s. It is on screen at 3.5 s.` Take a name from that list, or move the edit to the moment it gives. Record again only when the element is never on screen.
- **A take recorded before the layout log** (0.3.0 and earlier, or without `layout.jsonl` in its folder) takes only boxes, and a named edit says so. Read the box from `frame` (next list), or record again when the user wants the edit by name.

Boxes, times and the list:

- **Read a box from `screenplay frame`, never guess one.** Box the element itself, edge to edge, within 10 px, because the camera adds `zoom.margin` around it. For a thin element (a progress bar, one line of text), the width sets the scale. It caps the scale at `zoom.maxScale` (3), and the view never leaves the page, so a small box near an edge sits off-centre in the view.
- **A zoom the user wants for N seconds** gets `until` = `at` + 0.7 + N: `until` is when the camera starts moving out, and it takes 0.7 s (`zoom.duration`) to move in. Never set `until` less than 1.5 s after `at`, or the camera never holds still. Inside a time-lapse in `timeline`, use `until` = `at` + N: the render adds the moves in real time on top, so the video grows by about 1.4 s.
- **Times are on the take's own clock**, without edits or voiceover: the clock the lists and `frame --at` use, which stays the same however many edits are on. An edited video can run longer than that clock, because a zoom added inside a time-lapse plays its moves in real time (one added zoom made a 10.5 s take 12.2 s), and a voiceover holds the video still for its lines. So read times from the JSON, never from an edited or voiced video's keyframe sheet.
- **`camera` replaces the whole saved list**, because a render merges objects but replaces lists. Pass every edit the take should keep in each render, and `"camera": []` to drop them all.
- **In a take recorded in chapters, name the chapter in every edit**: `{ "chapter": 2, "zoom": 1, "remove": true }`. Zooms are numbered and timed within their chapter, as `zooms` lists them with `chapter`, so an edit stays on its zoom when another chapter is recorded again. `screenplay frame <take> --chapter 2 --at 4.5` reads a box in that chapter.
- Two zooms, or two spotlights, can't overlap, because each would end the other early. A zoom may start while the one before it moves out (after its `until`). The render names any two that overlap; remove or move one in the same render. An automatic zoom gives way to a manual one. A caption replaces the one on screen, so an added caption ends the caption before it; one given an `until` the next caption would cut short fails.
- An edited `auto` zoom holds still on its box, like an `s.zoom()`: it no longer pans with the cursor.
- Changing `zoom.auto`, `autoHold` or `autoLead` renumbers the automatic zooms. Set those first, then the edits.

**Check the edits.** Run `screenplay frame --at` in the middle of each zoom's hold (`at` + 0.7 s or later; inside a time-lapse, `at` + 0.1 s) and of each spotlight: the cyan box is what the video shows then, the yellow box what is lit. `frame` follows the take's clock, so inside a time-lapse a camera move takes a fraction of a second on it. Captions show only on the keyframe sheet, which has about one tile a second and blurs camera moves. Then look over the keyframe sheet for the video as a whole.

## Hide private data

Any real person's or customer's data on screen gets hidden before the video leaves the machine: names, emails, account numbers, balances, P&L figures. Always, because a video is copied and kept where no one can take it back.

```
What is showing that must not?
├── An element the take followed: its redaction is too weak, or the wrong style
│   → "redact": { "style": "solid" } or a higher "amount"
├── Something the take never redacted → hide a box of the page at render time:
│   "redact": { "boxes": [{ "box": { "x", "y", "width", "height" }, "from": 2, "until": 9 }] }
│   read off `screenplay frame <take> --at <s>`. Only while it stays put: a box
│   does not follow a scroll, so for anything that moves, add the target to the
│   scenario's redact and record again (the screenplay-scenarios skill)
└── Not sure what is covered → render once with "redact": false to a file of its
    own (-o check.mp4), look, and delete that file. It is never saved as the look.
```

- **Box the text with 10 px to spare on each side**, because the grid is read by eye and a box 2 px short leaves the edge of a letter. Give it `from` 0.5 s before the first frame the data shows and `until` 0.5 s after the last, read with `frame --at` at both ends.
- **`solid` for figures whose size is private** (balances, P&L): a blur keeps the width of the digits, which shows the order of magnitude. Blur, the default, suits names and emails.
- **Never share the take folder.** `frames/` holds the raw capture and `layout.jsonl` the names of the elements on screen, both unredacted; the videos, GIFs, sheets and `frame` images are redacted.

## Loading spinners

A take logs when a loading indicator was on screen, and the render plays each span of 1 s or more 4x faster, easing into and out of the pace, because a spinner tells the viewer "working" in a fraction of a second and seconds of it read as the video stalling. The render log says `Sped up N loading spans 4x: …` when it did.

```
How does the sped-up spinner look?
├── Fine → leave it
├── It still sits there too long → "loading": { "speed": 8 }
├── It whips by so fast the result looks like a jump → "loading": { "speed": 2 }
├── The pace change is visible as a lurch → "loading": { "ramp": 400 }
├── The loading is the point of the beat (a build the viewer watches) → "loading": false,
│   or s.keep(() => …) around that wait in the scenario and record again, to keep the
│   speed-up everywhere else (the screenplay-scenarios skill)
└── It lasts over 5 s → s.lapse(factor, …) or s.trim(…) around the wait in the scenario
    (the screenplay-scenarios skill): at 4x a 20 s build is still 5 s of spinner
```

- **Keep `speed` at 8 or less.** At 60 fps a spinner turning once in 0.8 s moves 60° a frame at 8x; past that its turns blur into flicker rather than speed.
- **A spinner under 1 s plays in real time on purpose** (`minDuration`), because speeding it up saves a few hundred ms and makes the page look like it skipped. Lower `minDuration` only when a take has many of them back to back.
- **A wait the scenario edited keeps its edit**: `s.lapse`, `s.trim` and `s.keep` win over `loading`, so nothing is sped up twice.

## Frame, cursor, keys and captions

- **Window** `"macos"` when the video visits more than one page, because the address in its bar tells the viewer where they are. Otherwise leave it off: the bar takes 4% of the height.
- **No frame** (the page edge to edge): `padding: 0, borderRadius: 0, shadow: false`.
- **Cursor** `large` for any video watched on a phone, because the default 36 px at 1080p is a speck on a phone screen. The cut presets already set it.
- **Keys** `platform: "windows"` when the app's users are on Windows, so the overlay reads Ctrl and Alt, not ⌘ and ⌥.
- **Captions** `position: "top"` when the action sits in the bottom third of the page, because a bottom caption covers it. Caption text is a scenario step, not a look.
- **Callouts** `color` matches the brand's accent when the user names one; otherwise leave the amber, which reads on light and dark pages. `fontSize` 34 or more for a video watched on a phone, because 28 px at 1080p is about 8 px tall there. Callout text is a scenario step, not a look.

## Title cards and music

```json
{
  "cards": { "intro": { "title": "Acme", "subtitle": "Deploys in seconds" }, "outro": { "title": "Try it at acme.dev" } },
  "audio": { "music": "bed.mp3", "musicVolume": 0.35 }
}
```

- A title has five words or fewer and a subtitle one line, because a card is on screen for 2.4 s (`intro.duration`). `"intro": false` removes a card an earlier look added.
- Keep `musicVolume` at 0.35 or lower under a voice, so the voice stays on top. Under screenplay's own voiceover the music also ducks to 0.3 of that while each line speaks. A relative music path is read from the folder `render` runs in, then from the take folder.
- A take recorded in chapters takes `"chapters": { "transition": "card" }` for a card naming each chapter, `"fade"` for a 500 ms crossfade, or `"cut"`, the default. Keep a chapter name to five words, for the same 2.4 s on screen. The intro card opens the first chapter, so a card before chapter 1 is the intro's job. The render writes `chapters.txt`, the YouTube chapter list, next to the video; the screenplay-scenarios skill covers chapters.

## Voiceover

A voiceover speaks the take's captions, and its `s.say()` lines, at render time, on this machine. Turn it on only when the user asks for narration, a voiceover or spoken captions, because it lengthens the video and puts a voice on it they did not choose.

```
Which engine?
├── macOS → --voiceover, and --voice <name> from `say -v '?'` (Samantha, Daniel, Karen…). Built in
├── Linux, Windows, CI, or a better voice than say's → voiceover.command, a local TTS that writes {out}:
│   "piper --model ~/voices/en_US-amy-medium.onnx --output_file {out}" or "espeak-ng -w {out}".
│   Ask the user which one is installed and where its voice model is
└── Neither → tell the user. A voiceover render fails there, naming both
```

```bash
npx screenplay render <take> --voiceover --voice Samantha
npx screenplay render <take> -c '{"voiceover":{"command":"piper --model ~/voices/en_US-amy-medium.onnx --output_file {out}","rate":190}}'
```

- **Never send captions or narration to a cloud TTS or an API**, even when the user has a key, because a take's words describe their unreleased product and voiceover is local by design. Never install an engine or download a voice model either: name the step and let the user do it. For a cloud or human voice, render a lossless master and voice it in an editor (Masters, below).
- **Never wrap the command in `sh -c` or `bash -c`.** screenplay runs it without a shell and hands it the line as data: on stdin, or as one argument where it says `{text}`. Through a shell, a caption with a quote or a `$(` in it would run as a command. Prefer stdin, because a line starting with `-` is never read as a flag there.
- **A voiced video runs longer.** A line that needs more time than the take leaves before the next line or action holds the video still on that frame, with its caption up, until the line ends. Read `durationMs`. To speak over action instead of a still frame, the scenario waits after the caption (`s.wait()`; the screenplay-scenarios skill), and the take is recorded again.
- **`rate` is words per minute**, 170 to 200 for a demo, because faster than 200 is hard to follow over a moving screen. `say`'s own is about 175.
- **Speak only the narration** with `"captions": false`: then only `s.say()` lines are spoken, for a take whose captions are labels, not sentences.
- **The voiceover is saved with the look**, like any other key. `-c '{"voiceover":false}'` turns it off for later renders too. `volume` (default 1) is the speech's.
- **Clips are cached** in `<take>/voiceover/`, named by a hash of the engine, voice, rate, command and words, so a second render speaks nothing, and a caption reworded by an edit speaks only that line. Delete the folder after changing a voice model at the same path, because the path is all the hash sees.
- **A GIF or WebP leaves the voiceover out**, plays without the holds, and the render says so once. Ship an MP4 or WebM for a voiced video. Subtitle files (`.vtt`, `.srt`) are timed as the voiced video plays, holds included, so they match the MP4 beside them.
- **Listen before shipping.** A TTS mispronounces product names; respell one in the caption (an edit: `{ "caption": 2, "text": "…" }`), or narrate it differently with `s.say()` and `"captions": false`.

## Sharpness and 4K

- Capture runs at the device scale: the default 1920x1080 viewport at `deviceScaleFactor: 2` records 3840x2160 frames, which keeps a zoom sharp in a 1080p video.
- **For 4K output,** record again with `output: { width: 3840, height: 2160 }` and `--dpr 3` (`viewport.deviceScaleFactor: 3`), so zooms still have pixels to show. Device scale is capture, so a render alone can't raise it. A session runs at the scale it started with (2x by default), so a 3x take in a 2x session runs in a fresh browser. That take logs in only if the scenario logs in itself, as exported scenarios do.
- Off macOS, headless Chromium composites in software and a 2x capture of a scrolling page drops to about 40 fps. Record with deterministic capture (next section) to keep every frame, or capture at `--dpr 1.5` to keep 60.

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
│       the hero take at 2560x1440 and caught a WebGL page at 5.5 fps; deterministic capture kept
│       a frame for every 1/60 s of both.
└── Linux, and the page only changes when the cursor acts on it (forms, menus, dialogs)
    → "screencast". It records in real time, and a page that holds still between steps loses
      nothing to it.
```

- **Tell the user how long a deterministic take records before it starts.** In a Linux container on 18 cores it took 1.4 times the take's length for the hero take (1280x720 at 2x), 4.3 times for a canvas page redrawn every frame at 1920x1080 at 2x, and 11 times for a WebGL scene drawn in software at the same size. Chromium draws one frame at a time and the take waits for each. The record log's `Deterministic capture: … frames for …s of page time, drawn in …s` line says what a take held.
- **Set `capture.fps: 30` when every file of the take is 30 fps or less** (`--preset github`, a GIF). It draws half the frames: the WebGL take recorded in 49.6 s instead of 65.4 s. 60 is the default because the default video is 60 fps.
- **Give a deterministic scenario its own login** (`explore.setup` or `browser.storageState`). It launches its own browser and never uses the session's tab, because begin-frame control is set as Chromium starts and as a tab is made. Exported scenarios already log in themselves.
- **A deterministic take that warns "Chromium drew … frames without an image" gets recorded again once.** The video holds the frame before at those moments, which shows as stutter. Chromium says a frame's image can fail, such as while a new page starts; none of the seven deterministic takes measured for this mode warned. If the second take warns too, record with `"screencast"`, because the page is one Chromium can't draw images of.
- **Wait on role and text targets in a deterministic take, never on a CSS selector.** `s.waitFor({ text: … }, { timeout: 60000 })` counts 60 s of the page's time, as the video does. A CSS-selector `waitFor`, `waitForURL` and `goto` count the wall clock, which runs ahead of page time while frames are slow, so their timeout ends early.

## Masters and motion blur

- **`output.lossless: true`** encodes without loss for a master handed to an editor. It is several times larger (a 10 s 1080x1920 take went from 1.8 MB to 12.9 MB), and its H.264 profile doesn't open in Safari or QuickTime, so never send a lossless file as the shareable video. It takes no `maxBytes`. Render the master on its own with `--reset-look` and its own `-o`, then give the next shareable render `--reset-look` too, because the saved look now has lossless on.
- **Motion blur** is on: fast zooms and cursor moves blur like a camera's shutter. Turn it off with `output.motionBlur.enabled: false` for a still-frame export, or when UI text must stay crisp during camera moves.

## Reference

`references/look-config.md`: every look key, its default and what it does, the presets, and the render flags.
