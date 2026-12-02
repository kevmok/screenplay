# Voiceover

Add the user's voice after the no-voiceover cut is approved, so the picture sets the pacing. Their taste file says who records and mixes it. When they mix it in their own editor, this step ends with the approved talk track and the no-voiceover cut handed to them.

A human recording is the default. When the user asks for an AI voice instead, as a scratch track to check timing or a voiced cut in a clone of their own voice, write the talk track by step 1, then follow [voiceover-ai.md](voiceover-ai.md) in place of step 2.

The talk track, `plan/voiceover.md`, has one format wherever it's first written, at plan time, with the no-voiceover cut, or here: one paragraph per scene, one or two easy cuts, delivery notes, and recording steps. Step 1 gives each part.

## 1. Write the talk track

Write `plan/voiceover.md` as one continuous talk track by [script-writing.md](script-writing.md), including its slop pass. Start from the approved script's narration.

- Write one paragraph per scene.
- Use the user's own phrasing, word for word, wherever they have given it.
- Keep the on-screen captions as short summaries that share the voiceover's key words. The voiceover tells the story; the captions label it.
- Budget about 150 words a minute. The picture stretches to fit the read, within the runtime limit. Name one or two easy cuts in case the read runs long.
- Add delivery notes and recording steps: a quiet room, 5 seconds of silence first, two or three full reads, and WAV at 48 kHz, 24-bit, mono when possible.

Done when the user approves the script.

## 2. Fit the picture to the read

The user saves their takes in `audio/`.

1. Transcribe them with word times, and pick the best read of each scene. Use the `transcribe-media` skill if it's installed; without it, a local Whisper model with word timestamps, such as `faster-whisper`, works.
2. From the video folder, measure the chosen take's loudness, then write a copy normalized to about -16 LUFS integrated, for web playback, into the edit project:

   ```bash
   ffmpeg -i audio/<take>.wav -af loudnorm=I=-16:TP=-1.5:LRA=11:print_format=summary -f null -
   ffmpeg -y -i audio/<take>.wav -af loudnorm=I=-16:TP=-1.5:LRA=11 -ar 48000 edit/assets/audio/voiceover.wav
   ```

3. Place `assets/audio/voiceover.wav` on the root timeline at each scene's cue.
4. Stretch or trim the picture to the read, with longer holds on still moments and slower lapses. Rebuild the footage, then retime the captions and cuts to the words.
5. Render, check frames at every scene, and check that each caption appears with its words.

Done when the voiced render passes those checks and the user approves it.
