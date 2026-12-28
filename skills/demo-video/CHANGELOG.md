# Changelog

What each version of the demo-video skill changed. `VERSION` holds the current one. Setup stamps it on every toolkit file it copies, so a workspace's `_shared/.toolkit.json` shows the version it came from.

## 0.5.0

- Updated skill descriptions and sibling skill routing for screenplay 0.8: `capture-human`, `dev`, `heal`, Playwright bridge, worktree auto-sessions, MCP 2026 resources, 3D lifted UI layers (`s.lift`), PTY terminal and code/diff surfaces, multi-actor stages, live multi-app director, auto-PII and HAR fixtures, checkpoints, mobile simulators, brand kits, smart vertical reflow, multi-language matrix renders, interactive HTML tours, MDX guides, A/B `compare`, Preview Studio Pro and `--web` Studio, `promote-edits`, store presets, data templates, and Plugin ABI v1.

## 0.4.2

- Updated recording and review guidance for screenplay 0.7.0's fast capture by default (`capture.pacing: "fast"`), post-capture temporal edits (`cut`, `freeze`, `speed`), instant `preview-sheet` visual QA, and the default MCP studio tools (`screenplay_preview_sheet`, `screenplay_edits`, `screenplay_frame`, `screenplay_render`, `screenplay_record { fromSession: true }`).

## 0.4.1

The skill describes the newest screenplay, as the three screenplay skills do, and pins no screenplay version.

- **A new workspace installs the newest screenplay.** The template's `package.json` leaves `screenplay-video` out, and the install step is `npm install --save-dev screenplay-video@latest`, which adds a `^` range of the version it installed to the workspace's `package.json`, writes the lockfile, and installs Playwright with it. A second machine runs `npm ci` from that lockfile, as before. Screenplay's releases no longer change the template.
- **The machine check compares screenplay with npm's latest.** `setup.mjs --machine` asks npm for `screenplay-video`'s latest version, and lists an older install as a fix: `npm i -D screenplay-video@latest, then npx screenplay session stop`. Offline, or when npm doesn't answer in a few seconds, it shows the installed version and passes, so the check never fails for the network. A workspace without screenplay in its `package.json` gets the install command instead of `npm ci`.
- **The template check ignores the `screenplay-video` line** that the install step adds to `package.json`, so a fresh workspace's `package.json` doesn't show as different from the template.
- **The notes for screenplay 0.3.0 are gone.** House style and Record no longer say what to do without the look's `edits` or scenario redaction, since every screenplay this skill installs has both.

An existing workspace needs nothing. Its `package.json` and lockfile keep the screenplay it installed, and the machine check says when a newer one is out. No toolkit file changed, so a check lists none to copy, and `--apply` only stamps the manifest with 0.4.1.

## 0.4.0

The skill lives in the screenplay repository, beside the three screenplay skills, and installs with them: `npx skills add kevmok/screenplay`.

- **The screenplay skills replace the copy inside this one.** The copy of the screenplay skill that this one carried, as of screenplay 0.2.0, is gone. The references link to the `screenplay`, `screenplay-scenarios`, and `screenplay-look` skills, which must be installed beside this one ([SKILL.md](SKILL.md#the-screenplay-skills)). `setup.mjs` checks for them on every run, `--machine` included, and prints the `npx skills add` command for any that's missing.
- **The workspace installs the current screenplay.** The template's `package.json` installs `screenplay-video` `^0.3.0` and needs Node 22.19, as screenplay does. It is the one place the skill keeps either version: `setup.mjs --machine` reads both from it and lists an older screenplay as a fix, with the command that updates it, and each screenplay release sets the template's range to itself.
- **Recording follows current screenplay.** A take is recorded and reviewed by the screenplay skill, with a dry run first only where screenplay-scenarios says so, because a take now reviews itself. Framing is fixed with the look's `edits` rather than in `manifest.json`, and private data known before a take is redacted in the scenario, so a zoom never uncovers it.
- **The house look sets `"loading": false`.** screenplay's render now plays loading spinners 4x faster, and those stretches would carry no "Sped up" badge, so the edit keeps speeding up waits itself.
- The toolkit files are formatted by the screenplay repository's formatter, so the first check of a workspace set up by 0.3.0 lists each as `update`. A file changed in the workspace still shows as `edited` or `both` and keeps the workspace's copy.

To move a workspace from 0.3.0:

1. Install the three screenplay skills beside this one, if the check asks for them.
2. In `videos/package.json`, set `"screenplay-video": "^0.3.0"` and `"node": ">=22.19"`, run `npm install`, then `npx screenplay session stop`. Setup never changes an existing template file, so this is by hand; `setup.mjs --machine` says when it's left.
3. Check and apply the toolkit updates by [references/setup.md](references/setup.md#update-the-toolkit). `_shared/look.json` is among them.
