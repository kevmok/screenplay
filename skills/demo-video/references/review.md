# Review

Turn the takes into an edit plan, and bring the plan in line with what the takes show.

## 1. Look at every usable take

Start with the keyframe sheet screenplay writes next to each output, named after it: `output-keyframes.jpg` for `output.mp4`, and `output-v2-keyframes.jpg` for `output-v2.mp4`. For exact cut points, pull frames at candidate times:

```bash
ffmpeg -v error -y -ss 16.4 -i recordings/<take>/output.mp4 -frames:v 1 "${TMPDIR:-/tmp}/frame-16.4.png"
```

To see a stretch at a glance, build a contact sheet from the videos workspace. `--times` takes a list of seconds instead of a step:

```bash
uv run _shared/tools/contact-sheet.py <series>/<slug>/record/recordings/<take>/output.mp4 "${TMPDIR:-/tmp}/<take>-sheet.jpg" --every 2
```

For each take, note where each script beat starts and ends, the sped-up sections, glitches to cut, and anything stray on screen, such as a tooltip or a cursor over text.

## 2. Run the privacy pass

List everything private on screen, with its time range: names, emails, tenant or org names, tokens, IDs, notifications, and other people's data. The user decides for each item whether to keep, blur, or crop it; recommend by their taste file and [house-style.md](house-style.md#privacy). Keep each decision in the dashboard's open items until the edit applies it.

When the dashboard's open items ask for a privacy check (prep's fourth demo question), build the list with the toolkit's privacy check, the skill's `scripts/tools/privacy-check.py`, which setup copies to `_shared/tools/`. It reads the text in the frames with macOS text recognition and flags emails, URLs, and hostnames with their times. By default it ignores sample hosts, such as `localhost` in a code sample and `example.com`; `--ignore` adds more. `--pattern config` adds the user's own email and app hosts from `config.local.json`, which it flags even at a sample host, and its header lists the other options. From the workspace:

```bash
python3 _shared/tools/privacy-check.py <series>/<slug>/record/recordings/<take>/output.mp4 --pattern email --pattern url --pattern host --pattern config
```

- Run it on each take here. Run it again on the final render before the user sees it, with `--fps` set to the render's frame rate: a blur that misses one frame hides between sampled frames.
- Look at every flagged frame. Text recognition misreads motion, crossfades, and icons.
- A public host the video shows on purpose, such as the page's own install URL, flags every frame it's in. Read one flagged frame to confirm it's that host, then run the check again with `--ignore <host>`, such as `--ignore 'raw\.githubusercontent\.com'`, here and on the final render. Log each ignored host, and the frame that confirmed it, as a privacy decision in `video-plan.md`, and in the app's note for the next video.
- Off macOS, it exits 3 and checks nothing. Say so on the dashboard, and check the render by eye.

## 3. Write the edit list

Add a "Recorded takes and edit list" section to `plan/shot-plan.md`. List each take's output file and its blur boxes, then one row per segment: the take, its in and out points in the take's own time, the speed, the transition, and the segment's time in the final video. The Edit step copies it into `edit/scripts/edit-list.json`, the footage builder's input, in the format in the header of the skill's `scripts/footage/build.mjs` ([edit.md](edit.md#the-contract)). The starter's [edit list](../templates/edit/scripts/edit-list.json) is the model: two takes, one blur box, and a segment of each kind (a hold, a crossfade, a squeezed wait, and a sped-up stretch).

## 4. Conform the plan to the takes

Update `script.md`, `shot-plan.md`, and `video-plan.md` to describe what the takes show: counts, labels, names, removed beats, and lines that no longer match the screen. Record each change as a decision in `video-plan.md`, and mark each approval it affects as needing reapproval.

Done when every script beat maps to a take and time range, every privacy item has a decision, any privacy check the dashboard asks for has run on every take, and the plan matches the takes.
