# Script writing

How to write every line the user will say or a viewer will read for a demo video: the script's narration, the voiceover talk track, on-screen captions, and post text. Read the user's voice guide first, at config `personal.voiceFile` ([personal-files.md](personal-files.md) covers a missing one). Where the voice guide and this file disagree, the voice guide wins.

## The talk track

Write the narration the way the user talks a colleague through their screen: a coherent story in full sentences, first person, where each beat says what's happening and why.

The examples below come from a video of a contact importer.

- **Give the background a viewer needs.** When the product does something, say why. "The importer reads the file, but it also needs to know which column holds the email, so it asks me to pick one." A beat that depends on an earlier one points back to it: the duplicates are matched on "the email column I picked" from the question beat.
- **Connect the beats.** Each paragraph picks up from the last with a connecting word or a reason ("So," "Once I confirm," "Next," "Back in the contact list"). Vary the connectors, so three paragraphs in a row don't open the same way.
- **Let the badge carry the edit.** The "Sped up" badge already tells the viewer a wait was skipped, so the voice doesn't announce it. Over a sped-up stretch, say what the product is doing: "Then it checks every row against the contacts I already have." Never use a stock speed-up line such as "I'm speeding this part up so we don't have to wait": repeated across a series, it sounds canned (one user, 2026-10-06: "it sounds the same every time").
- **Describe what the product gives the user, in their terms.** "The importer gives me a preview I can review, so I can make sure the columns match what I want."
- **Keep sentences whole.** Clipped fragments and colon reveals ("It asks me one thing: which column") leave odd pauses when read aloud. Lists after a colon are fine.
- **End each beat on its concrete fact.** The number, the name, the state on screen.

## The slop pass

Run [slop-pass/slop-pass.md](slop-pass/slop-pass.md) in edit mode on every draft of narration, voiceover, captions, and post text, and check the result against [slop-pass/eval.md](slop-pass/eval.md), before showing the user. The pass's "What changed" notes are for you: keep them out of the script. Then read the draft aloud in your head at speaking pace and smooth any line that makes you pause or sounds like a slogan.

Where the user's voice guide or taste file asks for something the slop pass cuts, the user wins: a phrase they use on purpose, such as a signature opener, or a summary ending their taste file asks for. Keep it, and log each kept pattern as a decision in `plan/video-plan.md`, so the eval's flag reads as a choice. Every other pattern in the pass still applies.

### Example: one user's edits

One user's edits on a first script show the bar. The lines are retold on the contact importer:

| Draft line                                        | What the user wanted                                                                                                                                                                                    |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "The last duplicate is the one nobody misses."    | Cut. A kicker line with no fact in it.                                                                                                                                                                  |
| "It asks me one thing, which column."             | The reason first: the importer needs to know where the emails are, so it asks for the column.                                                                                                           |
| "Then it checks the rows, and I've sped that up." | "Then it checks every row against the contacts I already have." They first asked for a spoken speed-up line here. After hearing the same line in every video, they cut it: the "Sped up" badge says it. |
| "The preview is where I check its work."          | The importer gives them a preview they can review to make sure it's what they want.                                                                                                                     |
| "The API key goes into this form, not the chat."  | The importer lets them enter the key securely in this form, for the connection from the question beat.                                                                                                  |

## Captions

Captions label what the narration says, using its key words, in one short line each. They carry the story when the video plays muted, so each one stands on its own.

Done when the draft passes the slop pass and every beat reads as part of one story.
