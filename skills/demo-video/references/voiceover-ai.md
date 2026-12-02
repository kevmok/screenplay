# AI voiceover

An optional voiceover generated with ElevenLabs from the video's talk track. A human recording stays the default ([voiceover.md](voiceover.md)); take this path only when the user asks for it or their taste file allows it. It serves two cases:

- **Scratch track:** a quick voice to check the picture's timing before the user records their own.
- **Voiced cut:** a published video narrated by a clone of the user's own voice, when they don't record.

The picture is fitted to the voice, never the voice to the picture. Every step below keeps that.

## The gate

- **By ear.** Nothing AI-voiced goes public until the user listens to it and approves it. Record the approval on the dashboard in their own words, with the date, as for any checkpoint. An approval covers the takes the user heard: a regenerated scene needs another listen. In an autonomous run, the taste file can't stand in for this approval, so the voiced cut waits for the user's ear.
- **Whose voice.** A clone of the user's own voice, or, for a scratch track, a stock voice from ElevenLabs' library.
- **Disclosure.** Follow each platform's current rules, and the user's employer's, before publishing. As of 2026-09-30:
  - [YouTube's disclosure rules](https://support.google.com/youtube/answer/14328491) list "cloning one's own voice to create voice overs or dubs" as a use that needs no label. Realistic content that makes a real person seem to say what they didn't say does need one.
  - [ElevenLabs' Prohibited Use Policy](https://elevenlabs.io/use-policy) bans using a voice to deceive people about whether it was AI-generated.
  - So add a plain line to the description, such as "Narrated with an AI clone of my voice," unless the user's rules ask for more.
- **Names.** End an AI-voiced export's name with `-ai-scratch` or `-ai-vo`, such as `<series>-<slug>-ai-vo.mp4`, so it can't be mistaken for the user's own read.

## 1. Set up once

1. **Account.** The user needs an ElevenLabs account. Paid plans include a commercial license. The Creator plan or above allows the 192 kbps MP3 the recipe uses; WAV needs Pro.
2. **Voice.** For a voiced cut, the user makes a clone of their own voice in ElevenLabs:
   - A **professional clone** trains on at least 30 minutes of their audio, and 2 to 3 hours is best. It takes a few hours to train, and ElevenLabs verifies that the voice is theirs. It is trained for each model separately; the voice's page in My Voices shows which models it's trained on.
   - An **instant clone** needs 1 to 2 minutes of audio and is ready at once.
   - Either way, record the training audio in the style the videos need: relaxed demo narration, one style throughout, in a quiet room. The clone copies the audio's pace, loudness, and flaws.
3. **Key.** The user creates an API key with Text to Speech access. A credit limit on the key adds a guard beside the script's budget. They save it from their own terminal as `ELEVENLABS_API_KEY` in `_shared/auth/local/elevenlabs.env`, by `_shared/auth/secrets.md`.
4. **Config.** Add the voice's ID to `config.local.json`. It's the only required key; the rest default to the recipe below, and `config.example.json`'s `_readme` explains each one.

   ```json
   "voiceover": {
     "elevenlabs": {
       "voiceId": "<your ElevenLabs voice ID>"
     }
   }
   ```

Done when `node _shared/voiceover/generate.mjs <series>/<slug> --dry-run`, from the videos workspace, prints the voice and "Key file: present".

## 2. Pick the settings by ear

The defaults are one user's recipe, picked from listening tests. Before a first full video, find the user's own:

1. Pick one scene of 30 to 45 words.
2. Generate 3 or 4 samples of it, each changing one thing from the defaults: stability (lower is livelier, higher is steadier), similarity (higher is closer to the voice, less natural), the style tag on or off, or another model the clone is trained on. Run `generate.mjs <series>/<slug> --only <scene>` after each config change, and copy `audio/ai-vo/scene-NN.mp3` to `audio/ai-vo/samples/<what changed>.mp3` so the user can compare them. [Cost](#cost) gives the rates.
3. Ask the user which sounds most like them. Judge by ear, not by spec: in the example user's tests, the model the clone was trained on lost to one it wasn't.

Done when the user picks a sample in their own words and `config.local.json` holds its settings. Record the pick in the taste file's AI voiceover line.

## 3. Prepare the talk track

Start from the approved talk track, `plan/voiceover.md`, written by [voiceover.md](voiceover.md) step 1. The same file serves a human read. The generator reads its ` ```text ` block, one scene per `SCENE N: TITLE (starts at M:SS, …)` header.

- **Asides.** Wrap a quick aside in double parentheses, such as `((That's the one I want.))`. Don't add a spoken speed-up line to have something to mark: the "Sped up" badge carries it ([script-writing.md](script-writing.md)). The generator puts the aside tag before it and never sends the parentheses. For a talk track that should stay unmarked, list each aside sentence, word for word, in `voiceover.elevenlabs.asides` instead.
- **Pronunciations.** Add `voiceover.elevenlabs.pronunciations` for any word the voice gets wrong, such as `{ "CMDB": "C M D B" }`. They change only the text sent; captions and the word check use the script. Eleven v4 expands some abbreviations: it read "midnight PT" as "midnight Pacific time" in 3 of 3 takes, and "midnight P T" fixed it (2026-10-06). The list is one for every video, so a new respelling changes the text sent for any other video with that word, and its next run regenerates those scenes.
- **Pace.** Leave the words as approved. The voice reads at its own pace, often faster than the 150 words a minute the talk track budgets (the example user's clone reads about 175), and step 5 fits the picture to it.

Done when the dry run's text for every scene reads right: each aside tagged, each respelling applied.

## 4. Generate

From the videos workspace:

```sh
node _shared/voiceover/generate.mjs <series>/<slug> --dry-run   # the text it will send, and its size
node _shared/voiceover/generate.mjs <series>/<slug>             # every scene
node _shared/voiceover/generate.mjs <series>/<slug> --reroll 4  # a new take of scene 4, with the next seed
```

- It writes `audio/ai-vo/scene-NN.mp3` and `scene-NN.alignment.json` (the character timings) for each scene, and `run.json`, which records the settings and each scene's seed, request ID, and cost.
- An unchanged scene comes from the cache in `audio/ai-vo/takes/` and costs nothing. Changing a scene's text also changes its neighbors' requests, so the report lists them as stale. A plain run regenerates them too: a one-scene edit costs three takes, three re-voices, and a new listen to each. `--only <scene>` keeps the neighbors' takes the user already heard, and the report keeps listing them as stale.
- `--budget` caps a run's credits, 3,000 by default, and it stops before a request would pass the cap.
- With `uv`, it transcribes each new take with faster-whisper and lists words that differ from the script. Fix a real difference with a pronunciation or a reroll.
- Generate a whole video in one sitting with one recipe: models change over time, and the report warns when takes mix settings.
- **A new recipe.** `run.json` keeps each scene's reroll count across a recipe change, so a scene rerolled under the old recipe starts the new one at a later seed. Set each `reroll` back to 0 before the new recipe's first pass.
- **Cutting a scene** renumbers the later ones. Takes are cached by their request, so an unchanged scene with unchanged neighbors comes from the cache under its new number; but `run.json` keys each reroll count by number, so move the counts with their scenes first. The old last scene's `scene-NN.*` files stay in `audio/ai-vo/`. `generate.mjs` drops that scene from `run.json`, and `revoice.mjs` then skips its clip, so run `generate.mjs` first and move the files aside. Renumber the fit list by hand too: `fit.mjs plan` stops on one whose scenes don't match the talk track.
- The header of `_shared/voiceover/generate.mjs` gives every option and config key.

Then listen to every scene, or have the user listen, and reroll a scene that sounds wrong. A reroll fixes about half of bad takes; after about three, reword the line instead. Reroll a take that ends in a short noise burst after a long silence, too (14 to 30 ms after 0.4 to 0.85 s): `fit.mjs` and `mix.mjs` read its speech as running to the clip's end, so `plan` asks for more picture and flags the clip as running into the next.

Done when every scene has a current take (no "Not generated yet" line, and a "Stale" line only for a neighbor kept by `--only` because the user already heard it), each word-check difference is fixed or explained, and, for a voiced cut, the user approves the takes by ear.

### Re-voice through a trained clone (optional)

A professional clone is trained per model. When the livelier model isn't one the clone is trained on, its takes can sound higher and lose the user's accent, while the trained model sounds like them but flat. Re-voicing keeps the lively take's delivery in the trained voice: `_shared/voiceover/revoice.mjs <series>/<slug>` lowers each take by `voiceover.revoice.preShift` and sends it through ElevenLabs speech-to-speech to the trained clone. Run it after every `generate.mjs` run and before `fit.mjs apply`. It keeps each clip's timing and alignment, caches its results, and costs about 11 credits per second of speech; its header gives the options. One user's recipe (2026-10-06): v4 takes by the recipe below, a pre-shift of 0.84 (about 3 semitones down), then `eleven_multilingual_sts_v2` to their trained clone at stability 0.5, similarity 1.0. Check the voice's trained models with `GET /v1/voices/<id>` (`fine_tuning.state`) before choosing.

What re-voicing did across that user's videos on 2026-10-06:

- **Cost.** 1,282 to 1,656 credits for 2 to 2.5 minutes of speech, against about 160 to 360 for the v4 takes. A reroll costs its v4 take plus the re-voice: 59 and 297 credits for one long scene.
- **Words.** It can blur a short word the v4 take said clearly: "needs the login" became "needs to log in", "plans" became "plants", and "at" became "up". `generate.mjs`'s word check runs before the re-voice, and `mix.mjs`'s only on the export, so transcribe each re-voiced clip with faster-whisper's `small.en` and `medium.en`. Each model misses a different word or two, so a word both hear wrong is the real miss; fix it with `--reroll` and a re-voice. A phantom phrase `small.en` hears in a clip's trailing near-silence ("We'll be right back") is harmless, since the mix trims each clip to its speech.
- **Timing.** Each clip's length moved by 0.005 to 0.053 s, so a fit made for the v4 takes held, and only scenes whose words changed needed a refit. Still, `apply` moved speech ends by up to 0.08 s and pinned cues by up to 0.04 s, so apply again and render a new picture. A re-voiced clip can lose its leading silence; `fit.mjs` then measures the speech from the clip's start, and the alignment still lines up.
- **Level.** The re-voiced track peaks higher. `mix.mjs` lowered the level to −19.5 to −19.8 LUFS to keep limiting at 2.5 dB or less, and the loudness range rose from about 3 to about 6 LU.

## 5. Fit the picture to the voice

The scripts do the mechanics, and you make each scene's editing call, as an editor would. The approved no-voiceover cut in `edit/` stays as it is; the voiced cut is `edit-ai-vo/`, re-timed by a fit list. `fit.mjs` always reads `edit/`, so to change both cuts, such as cutting a beat, change `edit/` and refit, after snapshotting `edit/` and `edit-ai-vo/` when the old cuts must stay buildable. From the videos workspace:

```sh
node _shared/voiceover/fit.mjs plan <series>/<slug>            # each scene's slot against its voice, and a draft fit list
node _shared/voiceover/fit.mjs plan <series>/<slug> --stills   # also the still stretches in each take, where a cut can't jump
node _shared/voiceover/fit.mjs apply <series>/<slug>           # writes edit-ai-vo/ from edit/ and the fit list
node <series>/<slug>/edit-ai-vo/scripts/build-footage.mjs
```

1. **Plan.** For each scene, `plan` prints the slot `edit/` gives it, the voice's speech, what the scene needs with a 0.3 s lead-in and a 0.5 s tail, and the seconds to add or cut. It labels each segment a hold, a sped stretch, a wait under a "Sped up" badge, or an action. The first run writes a draft `edit-ai-vo/scripts/fit-list.json`, with each scene's start and no edits.
2. **Write the fit list.** Give each scene the segment edits that make its slot fit its voice. The header of `_shared/voiceover/fit.mjs` gives the format: spans that hold a frame, trim a stretch, set a speed, or crossfade a join, and pins that tie a cue to the voice. Make each call by the house style's camera and badge rules ([house-style.md](house-style.md)), the series rules, and these:
   - **Add time where the picture is still.** Lengthen a hold on a frozen prompt or an answer to read, add a short hold before a zoom, or slow a lapse that's already sped, such as planning at 2.5x instead of 5x. Slow a camera move to 0.75x only when nothing else fits.
   - **Cut time where nothing moves.** Trim a still stretch inside a segment, shorten a hold, or replace a zoom-out and the page change after it with a 0.25 s crossfade between the two views. Cut a wait, or speed it more.
   - **Keep actions at 1x:** typing the viewer reads, clicks, and camera moves. A cut never lands inside a cursor or camera move. `--stills` lists candidate stretches; check each by [edit.md's cut rules](edit.md#build-the-footage) before cutting inside one.
   - **Badges.** Every stretch faster than 1x keeps a "Sped up" badge. Drop the badge of a wait you cut (`"b-s4": "drop"` under the scene's `cues`). Captions never mention speed. `plan` counts a sped segment as badged when a badge overlaps it by 0.3 s, so pin each badge's start to its segment's start. It sees speed only in the edit list's `speed` and `dur`: a wait the take itself sped up (an idle event with an `edit` factor in the take's `manifest.json`) shows as an action, so check those badges by hand.
   - **Scene starts.** Start a scene where its voice belongs. A voice can start on the lapse before its card, `{ "seg": "replanning", "take": 13.1 }`, when the scene before needs no more of it.
   - **Pins.** A cue follows its picture moment by default. Pin it to the voice where the picture is frozen, such as each callout on a frozen prompt 0.15 s before its words, or where its picture moment no longer meets its words. An `"edge": "end"` pin on a scene's last word lands late, since the alignment stretches that word into the trailing silence (0.45 s once); pin to the word's start plus an offset.
   - **Markers.** When a marker's old end falls in trimmed footage, it moves to the next join, which can be a crossfade or a camera move, and seven markers once sat over the wrong text. Pin each marker's end to clear the next crossfade or camera move by [edit.md's marker rule](edit.md#layer-the-story), such as `{ "seg": "<next new segment>", "offset": -0.25 }`. Where the move sits inside a segment, split the segment there into two contiguous spans to give the pin a point; the join is seamless.
   - **Footage edit/ never showed.** A span that reaches past the take's old range shows frames no privacy check has read. apply flags it; check those frames.
3. **Preview.** Run `plan` after each change. With a fit list, it also prints each scene's new slot and tail, the new segments, each cue's window with the words under it, and the flags: a tail under 0.25 s or over the tail plus 0.5 s, a clip that runs into the next one, a stretch faster than 1x with no badge, a cue cut to almost nothing, and footage `edit/` never showed.
4. **Apply.** `apply` copies what `edit-ai-vo/` lacks from `edit/`, subfolders included, so a backup or old version kept in `edit/` lands in `edit-ai-vo/` too. Then it writes the edit list, `timeline.json`, `overlays.json` with `compositions/overlays.html`, `index.html`, `time-map.json`, and `voice-placement.json`. Change the fit list and apply again, rather than editing those files. `index.html` is rewritten from `edit/`'s on every apply, so put back its title and comment naming the AI-voiced cut each time. A hand-written overlay layer isn't re-timed: apply prints each clip's new `data-start` and `data-duration`, pins included, and you move them and their GSAP times by hand.
5. **Footage.** Build it with `edit-ai-vo/scripts/build-footage.mjs`.
6. **Dashboard.** Add the fit to it, one row per scene: the old slot, the voice, the new slot, and what changed, from each scene's `fit` line.

Calls three fit lists made: one holds the payoff and the prompt, trims a long stretch with crossfades, and speeds typing under one badge; one slows a lapse and drops a badge with its wait; one moves scene starts onto lapses.

Done when apply reports no flag you haven't checked and accepted, each scene's tail is 0.25 to 1 s, and the footage is built.

## 6. Render and mix

1. **Render the picture** from `edit-ai-vo/`, by [edit.md](edit.md#layer-the-story)'s commands, to `renders/picture.mp4`:

   ```sh
   npx --yes hyperframes lint .
   npx --yes hyperframes render --fps=60 --quality=high --video-frame-format=png --output=renders/picture.mp4 .
   ```

2. **Mix**, from the videos workspace:

   ```sh
   node _shared/voiceover/mix.mjs <series>/<slug>
   ```

   It builds the voice track from the clips where `voice-placement.json` puts them, each trimmed to its speech plus 80 ms with 10 ms fades, and never sped up, slowed, or compressed. It sets the level with one steady gain and a true-peak limiter, adds the voice to a copy of the picture as AAC at 192 kbps, 48 kHz stereo, and writes `exports/<series>-<slug>-ai-vo.mp4` with an SRT beside it: one cue per sentence, with the script's words at the voice's word times. Then it transcribes the export and checks every script word. It never overwrites an export without `--replace`; its header gives every option.

3. **Level.** The defaults are -19 LUFS integrated, a -2.0 dBTP ceiling, and at most 2.5 dB of limiting on any peak, measured in the final dual-mono layout. When the target needs more limiting, mix lowers the level 0.25 LU at a time and says so: a quieter voice keeps its dynamics. `voiceover.mix.lufs`, `voiceover.mix.truePeak`, and `voiceover.mix.maxLimitDb` in `config.local.json` change them. AAC can land over the ceiling: about 0.1 dB on v4 takes, and up to 0.4 dB (−1.6 dBTP) on re-voiced ones (2026-10-06).

Done when the export and its SRT are in `exports/`, and mix reports the level and the word check.

## 7. Check the render

1. **Frames and privacy:** by [edit.md's Check the render](edit.md#check-the-render), including every frame for any privacy check the dashboard asks for, and the footage apply flagged.
2. **Sync:** contact sheets at each scene's voice start and middle (`speechStart` and `speechEnd` in `voice-placement.json`), and at every zoom and caption. Each lands within about half a second of its words.
3. **Words:** mix's word check hears every script word, in order. Listen to each difference it reports; a transcript can mishear a name.

Then play the user the cut. Done when all three checks pass and the user approves the cut by ear, in their own words.

## The recipe, and why

These defaults came from one user's listening tests on 2026-09-30.

| Setting          | Default                                                                       | Why                                                                                                                             |
| ---------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Requests         | One per scene, with the neighboring scenes as `previous_text` and `next_text` | Carries the delivery across scenes, places each clip exactly, and makes a retry cheap. One long request read noticeably faster. |
| `model`          | `eleven_v4`                                                                   | It sounded most like the user, over the Multilingual v2 model the clone was trained on                                          |
| `voiceSettings`  | stability 0.65, similarity 0.8                                                | Steadier across many short clips, and close to the voice. v4 has only these two settings.                                       |
| `seed`           | 4242                                                                          | Makes a take repeatable, as far as ElevenLabs can; a reroll moves to the next seed                                              |
| `styleTag`       | `[relaxed, conversational, measured pace]`, before each scene                 | Audio tags steer delivery on Eleven v3 and v4. They aren't spoken, but they're billed.                                          |
| `asideTag`       | `[short pause] [lighter, quick aside]`, before each aside                     | Lightens a quick aside, as a person would                                                                                       |
| Speed            | Never set                                                                     | v4 ignores it, and a sped-up voice didn't sound like the user                                                                   |
| `outputFormat`   | `mp3_44100_192`                                                               | The best the Creator plan allows                                                                                                |
| After generation | No compression or dynamic loudness                                            | Keeps the voice's dynamics                                                                                                      |

Hyperframes bundles an ElevenLabs path too, but it hard-codes Multilingual v2 at 128 kbps and sends no settings, seed, or context, so the generator calls the API itself.

## Cost

ElevenLabs bills credits per character sent. Tags count; the neighboring scenes' context text doesn't. Each response's `character-cost` header gives its cost, and `run.json` adds them up. The dry run estimates a run from the model's last take's rate, or at 1 credit per character when there's none, so a first pass on a new model reads high; the run itself uses each response's rate.

For example, a 326-word talk track in 10 scenes sends about 2,200 characters with its tags. On 2026-09-30, Eleven v4 cost about 0.12 credits per character at its launch price, which ends October 12, so a full pass was about 270 credits. Multilingual v2 cost about 0.44 per character, about 960 for the same pass. The Creator plan had 131,000 credits a month. Check the current price in the header of each response; don't rely on these numbers.

## Lessons from the first test

The first AI-voiced test of that video failed by ear. Each failure became a rule above:

- **A sped-up voice.** Scenes were regenerated faster, up to 1.1 times, to fit a picture cut for a slower read, and the voice didn't sound like the user. Never change the voice's speed.
- **Compression.** The track was leveled with dynamic loudness normalization, which compresses the voice's dynamics. Use one steady gain and, if needed, a peak limiter.
- **A voice on a picture timed for a slower read.** The picture was cut for 150 words a minute, and the clone reads about 175, so some scenes ended in long silences while others ran past their picture. Re-time the picture to the voice.
- **One long request.** The whole talk track in one v4 request, with the same tags, ran at about 194 words a minute; scene by scene with context, it ran at about 174. Generate one scene per request.

The approved cut used the same talk track: one request per scene, tags, no speed change, the picture re-timed to the voice, and a steady gain with light limiting.
