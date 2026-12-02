# Demo videos

Screen-recorded product demos, one folder per video at `<series>/<slug>/`. Each video's `README.md` is its dashboard, and [ideas.md](ideas.md) holds the ideas that don't have a folder yet. Agents start at [AGENTS.md](AGENTS.md) and the `demo-video` skill.

| Series | Video | Status |
| ------ | ----- | ------ |

## Shared

| Path                    | What                                                                                                                                                           |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config.example.json`   | Every setting, with placeholders. Copy it to `config.local.json`, which Git ignores, and fill it in.                                                           |
| `_shared/`              | The toolkit, copied from the `demo-video` skill's scripts. `.toolkit.json` records which version each file came from.                                          |
| `_shared/auth/`         | `npm run signin`. Sign-in state and secrets stay in `auth/local/`, out of Git; [secrets.md](_shared/auth/secrets.md) lists the secrets files.                  |
| `_shared/edit/starter/` | The edit starter each video's `edit/` is copied from                                                                                                           |
| `brand/`                | Your brand, when you have one: `tokens.css` (colors and typefaces) and `fonts.css`. Each new edit copies it. Without it, edits use the starter's neutral look. |
| `_series/`              | Copied to start a new series, with its goal, shared setup, rules, and video list                                                                               |
| `_template/`            | Copied to start a new video                                                                                                                                    |
