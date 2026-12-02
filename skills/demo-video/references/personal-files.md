# Personal files

Every user brings two files, and a brand when they have one:

- **Taste file:** the calls they make on demo videos. It overrides [house-style.md](house-style.md) where they choose.
- **Voice guide:** how they write and talk, for narration, captions, and post text.
- **Brand:** the colors and typefaces of the captions, badges, markers, and end card. Without one, edits use a neutral look.

All three live in the user's own repo, never in this skill, because the skill is shared and replaced on update. For a filled-in pair, see the samples, written for a made-up person: [a taste file](../examples/personal/sample-taste.md) and [a voice guide](../examples/personal/sample-voice.md).

## 1. Find the files

Read `config.local.json` in the videos workspace. `personal.tasteFile` and `personal.voiceFile` hold each file's path, relative to the workspace.

- When both paths are set and both files exist, read them. This reference is done.
- When a key is empty or its file is missing, ask whether the user already has that file somewhere, such as a style guide elsewhere in their repo. If they do, point the key at it. If they don't, run that file's interview below.
- When the workspace has no `config.local.json`, copy `config.example.json` beside it to `config.local.json` first.

Done when each key points at a file that exists, or is queued for an interview.

## 2. Interview for the taste file

Send all the questions in one numbered message, with the brackets as written: a bracket is the default, so "default" is a full answer to that question. A question with no bracket has no default. When the user answers "default" to one, or leaves it out, write nothing for it, and ask when that call comes up in a video. Follow up only on an answer that is unclear or that overrides a default.

1. **Demos you like.** Name one or two demos that work, yours or anyone's, and one that bored you. What makes a demo worth recording for you?
2. **Viewer and stakes.** Who usually watches, and what do they want done? What result should the video prove on screen?
3. **Story.** Open on the result, then show how it got there, or build up to it? Where does the proof go? When the product stumbles and recovers on camera, keep it or cut to the clean path?
4. **Idea sources.** Where should I look for ideas: a goals or priorities file, product memos or docs, community questions? Give paths or links.
5. **Format.** The usual length, and the channels (YouTube, LinkedIn, docs, community). Is there a guide for any channel's post text?
6. **Pacing.** How long should a sped-up wait last on screen? [3 to 5 seconds, with a "Sped up" badge] Brisk cuts, or longer holds on still moments?
7. **Look and camera.** Keep the house look and camera, or change something? [caption pills, app chip, highlight markers, crossfades, plain end card; one zoom per reveal] Do you have a brand to use: a brand guide, colors, or typefaces? [the brand already in the workspace's `brand/`, or a neutral look when there is none] Or your own edit starter?
8. **Privacy.** Can your name stay on screen? Beyond the house blurs [instance URLs and email addresses], what's always blurred: org or tenant names, customers, colleagues?
9. **Endings.** A plain summary line, a call to action, or a question to the viewer? Give a closing line you'd say.
10. **Approvals.** Do you review each checkpoint in detail, or take a strong recommendation and steer only where you disagree? Are one-word answers fine?
11. **Delegation.** What may I do without asking, such as seeding demo data, fixing a scenario, or re-rendering? What must I always ask first, beyond publishing, posting, and commits?
12. **Voiceover.** Do you voice videos yourself? If so, do you record and mix in your own editor (I hand over the no-voiceover cut and the talk track), or do I fit your audio in the edit? Or no voiceover?
13. **AI voice.** Would you use an AI clone of your own voice, as a scratch track to check timing or in a published video? If so, what must happen before it goes public, and how do you disclose it? [no AI voice; if yes, nothing public until you approve it by ear, and each platform's disclosure rules]
14. **Autonomous runs.** Would you ever pre-approve a whole run and let this file make your calls? What must still stop the run?

Done when every question has an answer or "default".

## 3. Interview for the voice guide

Send these in one numbered message:

1. **Audience.** Who reads your posts and watches your videos, and what do they already know?
2. **Tone.** Three words for how you sound. Name a writer or creator whose tone is close, if one comes to mind.
3. **Person.** "I" or "we"? Do you talk to the viewer as "you"?
4. **Punctuation.** Dashes, exclamation points, emoji, arrows, contractions, fragments: which do you use, and which never?
5. **Your words.** Words or phrases that sound like you.
6. **Banned words.** Words and phrases you never want in your copy.
7. **Sample sentences.** Write two or three sentences the way you'd open a demo video, and one sentence that sounds wrong for you.
8. **Past writing.** Point me to two to five pieces that sound most like you: posts, scripts, docs, or talk transcripts. Transcripts help most for narration, because it's spoken.

When they point to pieces, read two to five of them. For each, note how it opens and closes, sentence length, punctuation, recurring words, and how it handles trade-offs. Copy short real lines as samples. Where a piece and an answer disagree, ask which one wins.

If the `voice-analyzer` skill is installed, you can run it on the pieces for a fuller analysis, then condense its findings into the shape below. Without it, the interview and your notes on the pieces are enough.

A question the user has no answer for gets no section in the guide. When they answer none of the eight and name no writing, that is a skip, by [When the user skips](#when-the-user-skips).

Done when every question has an answer or "no answer", and each piece they named has been read.

## 4. Write the files

Write plain statements the agent can act on. Quote the user's own words where they gave them. Record only what they said or what their writing shows; leave out a section they didn't cover.

The taste file, by default `taste.md` in the videos workspace:

```markdown
# <Name>'s taste

<Whose calls these are, and when they were learned. The house style covers the rest.>

## Ideas and story

<Demos worth making, the usual viewer, the story shape, honest beats, and idea sources as paths or links.>

## Format

<Length, channels, and any channel guides.>

## Look

<Only what differs from or adds to the house style: pacing, camera, look, edit starter, and privacy, including whether their name stays on screen.>

## Words

<Endings, and lines they never want. General writing rules go in the voice guide.>

## Working style

<How they approve, what the agent may do without asking, who records and mixes the voiceover, whether an AI clone of their voice may be used and their gate for it, what always stops the agent, and whether they allow autonomous runs.>
```

The voice guide, where the user keeps writing guidance, or by default `voice.md` in the videos workspace:

```markdown
# <Name>'s voice guide

## Who I am and who I write for

## Tone

## Words to use, and words to cut

## Sentences and punctuation

## Samples

<Lines that sound right and lines that sound wrong, from their answers and their writing.>

## Quick test

<A checklist to run before showing a draft.>
```

A voice guide the user already has works in its own shape.

Show the user each file you wrote, with its path, and apply their edits.

Done when the user confirms each file you wrote. In an autonomous run, the interview answers are the user's part: write both files from them and continue, without waiting for a confirmation. The run's final report lists the files, and the user reviews them afterward ([autonomous-run.md](autonomous-run.md#7-write-the-final-report)).

## 5. Set the brand

[edit.md](edit.md#the-brand) lists the brand's roles and says how an edit gets it.

```text
Does the workspace already have `brand/`?   (an add-on can create one)
├── Yes → tell the user which brand it holds. Change it only when they ask.
└── No  → What did question 7 say about a brand?
    ├── Nothing, or "default" → write nothing. New edits use the starter's neutral look.
    ├── A brand guide, colors, or typefaces
    │     → make the brand by edit.md's "Make the user's brand": copy the starter's brand, map
    │       their colors to the roles by its table, run the check, and ask them to approve the mapping.
    └── Their own edit starter → set `editStarter` in step 6. It carries its own look.
```

Done when the user approved the brand's mapping, or kept an add-on's brand, or chose the neutral look.

## 6. Update the config

In `config.local.json`, set `personal.tasteFile` and `personal.voiceFile` to the files' paths, relative to the workspace. Set `personal.name` too, if it's empty; logs such as "delegated by <name> (autonomous run)" use it. If the user has their own edit starter, set `editStarter` to its folder, relative to the workspace, as [edit.md](edit.md#a-personal-starter) describes. Set `brandFolder` only when their brand folder isn't `brand/` in the workspace.

Done when both file keys resolve to files that exist.

## When the user skips

Write nothing for the file they skipped, and leave its config key as it is: the next session finds the file missing and offers the interview again, once. Until then, make each call by the house style, use the workspace's brand or the neutral look, and ask the user the rest at each checkpoint. Each answer they give there is an offer to start the file, by [Keep the files current](#keep-the-files-current). An autonomous run needs a taste file, so it waits until one exists.

## Keep the files current

When the user steers a call the taste file doesn't cover, or rewrites a line of narration, offer to add the lesson to their taste file or voice guide.
