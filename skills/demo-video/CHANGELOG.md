# Changelog

What each version of the demo-video skill changed. `VERSION` holds the current one. Setup stamps it on every toolkit file it copies, so a workspace's `_shared/.toolkit.json` shows the version it came from.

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
