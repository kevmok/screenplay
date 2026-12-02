# videos Agent Context

Screen-recorded demo videos, one folder per video at `<series>/<slug>/`. Load the `demo-video` skill for work here; it owns the steps, the folder layout, and the dashboard.

- Read the video's `README.md`, its dashboard, first. Update it when a step ends.
- Before any rehearsal, dry run, or take, the saved sign-in must be current for each site the take opens, which the video's `record/brief.md` names: `npm run signin -- --only "<site name>"` in this folder. A take of public pages needs none. In an autonomous run, the user runs it.
- `_shared/` holds copies of the skill's scripts, and `_shared/.toolkit.json` records their version. Change a toolkit script in the skill, then update the copies with the skill's setup reference.
- Git gets text, plus the brand files each `edit/` carries. `.gitignore` covers media, sign-in state, secrets, and `config.local.json`; confirm with `git status` before committing.
