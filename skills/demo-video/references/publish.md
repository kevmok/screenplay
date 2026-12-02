# Publish

Make each channel's version, write its post text, and check everything before it goes out.

## 1. Cut each channel's version

Take the channels, formats, and lengths from the plan's brief. Build each cut as its own render in `exports/`, named `<series>-<slug>-<cut>.mp4`.

- **Square or 4:5 for LinkedIn:** a new root composition that reframes the footage, with the hook in the first 3 seconds and captions burned in from the voiceover transcript. Keep text inside the platform's safe area.
- **Subtitles:** make an SRT from the voiceover, and check it against the script. Use the `transcribe-media` skill if it's installed; without it, a local Whisper model with SRT output, such as `faster-whisper`, works.

## 2. Write the post text

Draft each channel's text in `exports/publish.md`, in the user's voice; read their voice guide first, at config `personal.voiceFile`. Follow any channel guide their taste file names, such as one for LinkedIn. Every claim in the text needs a source among the plan's facts and claims. Mark anything that still needs confirmation.

## 3. Run the final checks

Tick each check in `exports/publish.md`:

- Claims match the plan's verified claims.
- The privacy decisions are applied.
- Resolution, frame rate, duration, and loudness are measured with `ffprobe` and `loudnorm`.
- The user approved each file and each text.

## 4. Hand off

The user uploads and posts unless they ask you to. Record each published link and date in `exports/publish.md`, and set the dashboard's status to published.

Done when each channel's file and post text pass the final checks, the user approves them, and each published link is recorded in `exports/publish.md`.
