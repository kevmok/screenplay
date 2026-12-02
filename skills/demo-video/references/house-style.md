# House style

The team's default look for demo videos, so everyone's videos look alike. It's a default: where the user's taste file makes a different call, the taste file wins.

## Which call wins

1. The series README's rules. They bind every video in the series, whoever makes it.
2. The user's taste file, found through config `personal.tasteFile` (see [personal-files.md](personal-files.md)).
3. This file.

Where all three are silent, recommend a call and ask the user.

## Look

- White caption pills (see Captions).
- A dark app chip naming the product at each scene change.
- Highlight markers on the text that proves a point.
- A frozen frame with numbered callouts when the viewer must read dense text, like a prompt.
- Crossfades between scenes, and a plain end card.

The edit starter, [`templates/edit/`](../templates/edit/README.md), is the model: its `overlays.json` holds one cue of each kind. The look's colors and typefaces are the brand's, and the user sets them ([edit.md](edit.md#the-brand)).

## Camera

- Frame each zoom so the section's heading sits at the top of the frame.
- One zoom per reveal: a join never zooms in, cuts to full screen, and zooms in again.
- Carry the camera from one target to the next related one (the plan, then its Approve plan button), and zoom out after the action.
- Fix framing with an edit in the look's `edits` and a render, by screenplay-look's [Fix a zoom, caption, spotlight or callout](../../screenplay-look/SKILL.md#fix-a-zoom-caption-spotlight-or-callout), not by recording again. The take holds the whole page, so a render reframes it in seconds. screenplay 0.3.0 has no `edits`: there, edit the zoom in the take's `manifest.json` and render again.

## Captions

White pills, one short line each, with the same key words as the narration. Write them by [script-writing.md](script-writing.md#captions).

## Privacy

- Blur instance URLs and email addresses.
- Whether the user's own name stays on screen is their call, in their taste file. When it doesn't say, ask.

## Series rules

Each series keeps its rules in its README, `videos/<series>/README.md`. Read them before planning a video in the series. One series' rules, for example: no release stage in the narration, no speed or first-try claims, and a "Sped up" badge on every skipped wait. To change a series rule, change the series README.
