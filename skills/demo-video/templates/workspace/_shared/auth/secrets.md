# Secrets

Secrets live in `_shared/auth/local/<name>.env`, one file per app, as `KEY=value` lines. Git ignores `local/`. Scripts read a file with `secrets("<name>")` from `_shared/config.mjs`, which never prints a value.

The user creates each file from their own editor or terminal, never through an agent chat. Agents refer to a file and its keys by name only, and check that a file exists with `ls`, never by reading it.

```sh
umask 077                                  # the file is readable by its owner only
$EDITOR _shared/auth/local/<app>.env  # or any editor
```

A line may start with `export`, a value may be quoted, and other lines, such as `# comments`, are skipped.

## Files

| File             | Keys                 | Needed for                                                                                             | Where the values come from                                                                                                   |
| ---------------- | -------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `elevenlabs.env` | `ELEVENLABS_API_KEY` | The optional AI voiceover, through `_shared/voiceover/generate.mjs`                                    | An API key with Text to Speech access, created in the user's own ElevenLabs account. A credit limit on the key adds a guard. |
| `<app>.env`      | The app's own keys   | An app a video records: an account a seed script signs in with, or an API key a take types into a form | The app's admin, or the app. The app's note names the file and its keys, and the video's `record/brief.md` repeats them.     |

Add a row for each file an app or an add-on needs, so this table stays the one list of what `local/` holds. An app's URL isn't a secret: it goes in `config.local.json`.

## Written by scripts

`npm run signin` also writes to `local/`. Leave these files to it, and never share them: each one holds a live sign-in.

| File                | What                                                                      |
| ------------------- | ------------------------------------------------------------------------- |
| `state.json`        | The saved sign-in screenplay loads: cookies, local storage, and IndexedDB |
| `page-data.json`    | The saved page data signin merges on its next run                         |
| `failed-<site>.png` | A screenshot of the page a failed sign-in ended on                        |
