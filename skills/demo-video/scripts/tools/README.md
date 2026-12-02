# Review and edit tools

Run each tool from the videos workspace. Each file starts with its usage.

| Tool               | What it does                                                                                                                                                                                                                                                                                                                    | Run with                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `privacy-check.py` | Reads the text in a video's frames with macOS Vision (`ocr.swift`) and flags emails, URLs, and hostnames, with times, ignoring sample hosts such as `localhost` and `example.com`. `--pattern config` adds your own email and app hosts from `config.local.json`. Exits 1 when it flags anything, and 3 when it isn't on macOS. | `python3`; needs ffmpeg and Xcode's `swiftc` |
| `contact-sheet.py` | Builds a grid of frames from a video at given times or at a fixed step.                                                                                                                                                                                                                                                         | `uv run`; needs ffmpeg                       |
| `overlays.py`      | Writes an edit's `compositions/overlays.html` (captions, badges, markers, callouts, and app chips) from a JSON cue file, such as `<series>/<slug>/edit/overlays.json`.                                                                                                                                                          | `python3`                                    |
| `measure-lines.py` | Measures lines of text in a frame, to place marker boxes for `overlays.py`.                                                                                                                                                                                                                                                     | `uv run`; ffmpeg for `--at`                  |

The footage builder, `../footage/build.mjs`, cuts the takes into an edit's base footage from its edit list.

The privacy check compiles `ocr.swift` into `.cache/` on its first run. Git ignores that folder.
