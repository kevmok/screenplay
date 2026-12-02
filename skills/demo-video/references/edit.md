# Edit

Cut the takes into the video. Every edit starts from the same contract, the toolkit's output, and then works at one of three levels:

1. **The starter**, the default: tweak a copy of the skill's slim Hyperframes starter, which carries the house look in the user's brand.
2. **A personal starter:** config `editStarter` names the user's own starter folder, and the scaffold copies it instead.
3. **Another editor:** hand the contract to Premiere Pro, DaVinci Resolve, or any editor, and skip Hyperframes.

The level follows config `editStarter` and the Look section of the user's taste file. Where both are silent, use the starter. Every level ends with [Check the render](#check-the-render) and [Review rounds](#review-rounds).

## The contract

Four files in the video's `edit/` folder, whatever edits them:

| File                      | What it holds                                                                                                                                                                                                                                                                                                                                                                                             | Written by                                          |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `scripts/edit-list.json`  | The edit list. `takes` maps each take's name to its video, from `../record/recordings/`. `blurs` gives each take's boxes, `[x, y, width, height, from, to]` in the take's pixels and seconds. `segments` lists what plays, in order: `id`, `take`, `in`, `out`, and optionally `speed`, `dur`, `hold`, `fade`, and `note`. The footage builder's header, `_shared/footage/build.mjs`, is the full format. | You, from the shot plan's edit list                 |
| `assets/footage/base.mp4` | The base footage: every segment cut, sped up, frozen, and crossfaded, with the blurs baked in, at 60 fps                                                                                                                                                                                                                                                                                                  | The footage builder                                 |
| `timeline.json`           | `{ duration, segments: [{ id, take, start, end, takeIn, takeOut, note }] }`: each segment's place in the footage, in seconds. A crossfaded segment starts where its fade begins. These are the scene times every overlay hangs on.                                                                                                                                                                        | The footage builder                                 |
| `overlays.json`           | The captions list, as cues in seconds of the final video: `pill` for a caption, `badge` for a "Sped up" badge, `chip` for the app's name at a scene change, `mark` for a highlight box, and `callout` for a numbered note. The overlay generator's header, `_shared/tools/overlays.py`, is the full format.                                                                                               | You, from the script's captions and `timeline.json` |

The sped-up stretches are the segments with `speed` or `dur`, plus waits the take already speeds up, which Review notes for each take. Each one gets a `badge` cue, so `overlays.json` lists them all.

## Set up the edit

From the videos workspace:

```bash
node _shared/edit/new-edit.mjs <series>/<slug>
```

It copies the starter into the video's `edit/` and sets the title from the dashboard's heading (`--title` sets another). It refuses when `edit/` already exists. The starter is the toolkit's copy in `_shared/edit/starter/`, which setup copies from the skill's [templates/edit/](../templates/edit/), or the folder config `editStarter` names. Then it copies the workspace's brand over the copy's `brand/`, by [The brand](#the-brand), prints which brand the edit got, and prints what the brand check finds. The copy's `README.md` says how the edit is built.

At level 3, set up the edit the same way and leave its Hyperframes files unused.

Done when `edit/` exists with the starter's files.

## The brand

The starter's shapes, sizes, and positions are the house look. Its colors and typefaces are the brand, and the brand is the user's to set.

A brand is a folder with `tokens.css` and `fonts.css`. `tokens.css` gives one value to each role, and the starter's `styles.css` reads each role by name:

| Role                                                | What it colors or sets                                                                                                          |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `--paper`, `--ink`                                  | The caption and callout background, and their text and borders                                                                  |
| `--accent`                                          | The background of a strong caption and of the callout numbers, under `--ink` text. Also the chip's dot and the end card's rule. |
| `--marker`                                          | The highlight over recorded text                                                                                                |
| `--badge`                                           | The background of the "Sped up" badge, under `--ink` text                                                                       |
| `--chip-bg`, `--chip-fg`                            | The app chip                                                                                                                    |
| `--endcard-bg`, `--endcard-fg`                      | The end card                                                                                                                    |
| `--stage`                                           | Behind the footage                                                                                                              |
| `--font-sans`, `--font-display`, `--display-weight` | The caption typeface, and the typeface and weight of the end card's product name                                                |

```text
Which brand does a new edit get?
├── Config `brandFolder` names a folder → that folder
├── The workspace has `brand/`           → that folder
└── Neither                              → the starter's own `brand/`, the neutral look
```

- **An add-on can carry a brand.** Setup creates it as `brand/` in the workspace.
- **An edit keeps its own copy.** Changing the workspace's brand changes new edits only. To change an existing edit, copy the brand folder over that edit's `brand/`, then render again.
- **The brand sets colors and typefaces, nothing else.** A logo, another end card, or other overlay shapes are a personal starter, at level 2.

### Make the user's brand

1. Copy `_shared/edit/starter/brand/` to `brand/` in the workspace.
2. Set each role in `brand/tokens.css` from the user's brand guide, by this table. Change the values and keep the names.

   | Role                                                | Take from the guide                                                                                                                 |
   | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
   | `--ink`, `--chip-bg`, `--endcard-fg`                | Its text color. When it names none, its darkest color.                                                                              |
   | `--paper`, `--chip-fg`, `--endcard-bg`              | Its background color. When it names none, its lightest color.                                                                       |
   | `--accent`                                          | Its primary color, when `--ink` text reads on it. When the primary is too dark for that, the guide's lighter tint of it.            |
   | `--marker`                                          | Its highlight color. When it names none, its lightest tint of the primary. Never a dark color: the recorded text must show through. |
   | `--badge`                                           | A secondary or tint color that `--ink` text reads on                                                                                |
   | `--stage`                                           | Keep black                                                                                                                          |
   | `--font-sans`, `--font-display`, `--display-weight` | Its typefaces, added by the comment in `fonts.css`                                                                                  |

   Use only colors the guide gives. Where it gives none that fits a role, keep the neutral value. A color you made up reads as a decision the user made.

3. Check it, from the workspace: `node _shared/edit/check-brand.mjs`. It lists each role the styles read that `tokens.css` lacks, and each text pair under 4.5:1 contrast, the bar for a caption read at a glance on a phone. Fix each finding with another of the guide's colors, or keep the neutral value for that role.
4. Show the user the result as one row per role: the role, what it colors, the value, and where the value came from, with each role you kept neutral. Ask once:

   > This is how your brand maps onto the captions and the end card. Do you want to change any row?

   A brand guide is written for pages, not for text over video, so the mapping is the user's to approve.

5. On the first render, look at one frame with a highlight: the text under `--marker` must still be readable.

Done when the check prints no finding, or the user accepted each one, and the user approved the mapping.

## Build the footage

1. Write `edit/scripts/edit-list.json` from the shot plan's edit list, in place of the starter's examples. Give each item the privacy pass marked for blurring a box for every camera position, since a box that doesn't follow a zoom leaks. Keep the boxes few: the builder crops and blurs every box on every frame of its take, so hundreds make it crawl. One box per term per camera position kept a busy take to 50 boxes (2026-10-06).
2. Print the timeline without encoding, and check it against the shot plan: `node <series>/<slug>/edit/scripts/build-footage.mjs --plan`.
3. Build it with the same command, without `--plan`. It writes `assets/footage/base.mp4` and `timeline.json`, and takes a few minutes for a 2-minute video. `--out <folder>` writes both somewhere else, for a rebuild that keeps the current footage.

The footage builder replaced per-video ffmpeg scripts (`build-footage.sh`). Fix segments and blurs in the edit list, then rebuild.

Cut inside a take only where nothing moves:

- A still-stretch list, such as `fit.mjs plan --stills` (ffmpeg freezedetect), ignores the cursor, so a reported still stretch can hold a cursor move. Check the take's `manifest.json` mouse events, and look at each straight cut at full resolution, two frames either side; at contact-sheet tile sizes a 20 px cursor jump is easy to miss.
- Find cut points on the take's frames, not its manifest's event times: late in a long take, the events ran 0.1 to 0.13 s ahead of the file.
- Start a crossfade's incoming shot after its camera move settles, or the move shows under the blend.

Done when `timeline.json` matches the shot plan's segments.

## Layer the story

At levels 1 and 2, in the edit folder:

- Set the four times in `index.html` from `timeline.json`, as its comment says: the footage's length, the end card's start half a second before the footage ends, and the root's length, the end card's length after that.
- The end card lasts 7 seconds. A short video can take a shorter one, by the taste file's pacing. Its length sits in seven places, changed together: the four `data-duration` values and the `tl.set` time in `compositions/endcard.html`, and the root's `data-duration` and `tl.set` time in `index.html`.
- Write the cues in `overlays.json`, in place of the starter's examples. Take scene times from `timeline.json`, and measure marker boxes on frames of `base.mp4` with `_shared/tools/measure-lines.py`. Then `python3 <series>/<slug>/edit/scripts/build-overlays.py` writes `compositions/overlays.html` with `_shared/tools/overlays.py`.
- Place each caption where it leaves the scene's control or text in view.
- Start each marker once its zoom settles, and end it so its 0.22 s fade-out finishes before the next camera move or crossfade, or it sweeps over moving text. To check, compare the pixels under each marker's box on `base.mp4` every 0.1 s, from its start to the end of its fade.
- Mark every sped-up stretch with a "Sped up" badge. Captions state what happens on screen, and the badge is the only mention of speed.
- Put the product's name and one closing line in `compositions/endcard.html`.
- Take every color and typeface from the brand's roles ([The brand](#the-brand)). Never write a color into `styles.css` or a composition: one brand folder then restyles every video.

Run the Hyperframes CLI from the edit folder. It comes from npx:

```bash
npx --yes hyperframes lint .
npx --yes hyperframes snapshot --at=5,20,40 --describe=false .
npx --yes hyperframes render --fps=60 --quality=high --video-frame-format=png --output=../exports/<series>-<slug>-<cut>.mp4 .
```

Lint reports `missing_local_asset` until `base.mp4` exists. Its `timeline_track_too_dense` warnings on the overlay layer are expected.

Keep the process that starts a render alive until the render ends: run it in the foreground, with a timeout long enough for it. A render started with `nohup … &` from a shell that then exited cancelled itself (`render_cancelled_parent_exited`).

Under heavy load, such as several renders at once, a render can fail in frame extraction (`VIDEO_EXTRACTION_FAILED; ffmpeg_timeout`) at ffmpeg's 5-minute limit, or sit at "Creating capture session." On 2026-10-06, at load averages of 380 to 470, these settings got renders through in 18 to 36 minutes:

```bash
FFMPEG_PROCESS_TIMEOUT_MS=3600000 npx --yes hyperframes render --fps=60 --quality=high --video-frame-format=png \
  --protocol-timeout=3600000 --player-ready-timeout=600000 --browser-timeout=900 \
  --output=../exports/<series>-<slug>-<cut>.mp4 .
```

The extraction failure is marked retryable, and the same command once passed on a second try. A render that sat 20 minutes at "Creating capture session" passed when killed and run again.

These Hyperframes rules have each broken a render:

- The root composition needs a numeric `data-duration` that covers the whole timeline.
- Build scope selectors from parts, such as `"[data-composition-" + "id='overlays'] "`. The render compiler edits every literal `data-composition-id="…"`, even inside a script, and snapshots don't show the damage.
- Use plain tints over video. The renderer ignores `mix-blend-mode` over video frames.
- Keep literal placeholder tags, such as `<slug>`, out of HTML comments before the root composition. The parser can read them as markup.
- Keep `brand/` and `assets/` as real folders inside the edit: the preview server serves nothing outside the project. A font file goes inline in `brand/fonts.css`, as a data URI, and never under `assets/`, since Hyperframes reserves the `/assets` URL path. A hosted font, imported by URL in `fonts.css`, also works, and needs the network at every render.
- Keep one `index.html` in the edit's root. Lint fails with `multiple_root_compositions` when a copy, such as `index.v2.html`, sits beside it; keep old versions in a subfolder, renamed to `.txt`.

Done when lint reports 0 errors and the render is in `exports/`.

## A personal starter

At level 2, set `editStarter` in `config.local.json` to the starter's folder, relative to the workspace or absolute. The scaffold copies that folder instead of the toolkit's. It needs an `index.html`, and it leaves out `.DS_Store`, generated media, and caches, so a finished edit can serve as one.

To make one, copy `_shared/edit/starter/`, or an edit the user likes, to a folder outside the video folders, and change it. Keep the contract's paths, so the footage builder, the overlay generator, and the checks still fit. Keep `brand/tokens.css` too: the scaffold copies the workspace's brand over the starter's `brand/` whenever the workspace has one.

## Another editor

At level 3, build the footage and write `overlays.json` as above, since the cues are the timed captions list. Then hand over the contract: `base.mp4`, `timeline.json`, `overlays.json`, and `scripts/edit-list.json`. In the editor, put `base.mp4` on one track at 60 fps, add each caption, badge, and chip at its cue's times, and export to `exports/<series>-<slug>-<cut>.mp4`.

Done when the export is in `exports/`.

## Check the render

Snapshots can pass while the render fails, so check frames from the rendered MP4 at every beat, one frame at a time or on a contact sheet:

```bash
ffmpeg -v error -y -ss 22.5 -i <series>/<slug>/exports/<file>.mp4 -frames:v 1 "${TMPDIR:-/tmp}/check-22.5.png"
uv run _shared/tools/contact-sheet.py <series>/<slug>/exports/<file>.mp4 "${TMPDIR:-/tmp}/sheet.jpg" --times 0.5,9.5,35
```

When the dashboard's open items ask for a privacy check, run it on the final render before the user sees it. Read every frame, with `--fps` at the render's frame rate: a blur that misses one frame hides between sampled frames. [review.md](review.md#2-run-the-privacy-pass) covers reading the report and what happens off macOS.

```bash
python3 _shared/tools/privacy-check.py <series>/<slug>/exports/<file>.mp4 --fps 60 --pattern email --pattern url --pattern host --pattern config
```

Fix a leak with a blur box in the edit list, then rebuild the footage and render again. Keep a take's boxes to dozens, not hundreds: one box per element per camera position. On 2026-10-06 ffmpeg failed on a take with about 1,000 boxes, and hundreds made the footage builder crawl.

- The check isn't repeatable. Two renders of the same footage, differing only in caption times, had 67 and then 41 frames flagged, with different misreads at the same moments. Compare config hits and real matches, not flag counts.
- To find every frame that shows some text, such as a chat message you're cutting, add `--pattern "<a phrase of it>"`. Each hit gives the frame's time and the text's box in pixels, which a blur box can copy.

## Review rounds

Show the user each render with its path and length. Apply their notes, render again, check the frames again, and log what changed on the dashboard. Keep one file per cut in `exports/`, and replace it each round; an autonomous run writes each round to a new file instead ([autonomous-run.md](autonomous-run.md#5-protect-finished-work)).

Done when the render passes a frame check at every beat, any privacy check the dashboard asks for is clean on every frame, and the user approves the cut.
