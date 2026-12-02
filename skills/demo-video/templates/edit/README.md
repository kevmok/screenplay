# Edit

The video's Hyperframes project. The dashboard is the video's `README.md`, one folder up, and the demo-video skill's edit reference has the steps.

## How it's built

1. **Edit list.** `scripts/edit-list.json` lists the takes, the blur boxes, and the segments, and mirrors the edit list in `../plan/shot-plan.md`. The footage builder's header, `_shared/footage/build.mjs` in the videos workspace, documents the format.
2. **Footage.** `node scripts/build-footage.mjs` cuts the takes in `../record/recordings/` into `assets/footage/base.mp4` and writes `timeline.json`, each segment's start and end in the footage. `--plan` prints the timeline without building.
3. **Overlays.** `overlays.json` holds the captions, "Sped up" badges, app chips, markers, and callouts, in root-timeline seconds taken from `timeline.json`. `python3 scripts/build-overlays.py` writes `compositions/overlays.html` from it with `_shared/tools/overlays.py`.
4. **Hyperframes project.** `index.html` plays `base.mp4`, mounts the overlay layer at 0, and mounts `compositions/endcard.html` half a second before the footage ends. Its times follow `timeline.json`'s duration, as its comment says. `styles.css` holds the house look.
5. **Render**, from this folder, into `../exports/`:

   ```bash
   npx --yes hyperframes lint .
   npx --yes hyperframes render --fps=60 --quality=high --video-frame-format=png --output=../exports/<series>-<slug>-<cut>.mp4 .
   ```

The scripts expect the edit at `<videos workspace>/<series>/<slug>/edit/`.

## Brand files

`brand/tokens.css` holds every color and typeface the overlays and the end card use, and `brand/fonts.css` declares the typefaces. `styles.css` reads each value by name, so a brand changes the values and keeps the names.

The scaffold, `_shared/edit/new-edit.mjs`, copied them from the workspace's brand folder (`brand/` in the videos workspace, or config `brandFolder`), or kept the starter's neutral ones when the workspace has none. This edit keeps its own copy: change the files here to change this video only, and change the workspace's brand folder to change every new edit.

Keep a font file inline in `fonts.css`, as a base64 data URI: Hyperframes reserves the `/assets` URL path, so a font loaded by URL from there can render missing glyphs.
