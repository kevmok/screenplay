# Prep

Make the takes predictable before recording starts. Prep turns the approved shot plan into a brief that the recorder can follow without asking the user anything.

## 1. Read the app notes

Read the notes for each app the shot plan records: the user's own in the workspace's `_shared/apps/`, the skill's in [apps/](apps/), and an add-on's in its `references/apps/`. For an app with no note, start `_shared/apps/<app>.md` in the workspace and fill it in as you learn: access, page data, targets, behavior, cleanup, and test runs. New facts about an app the skill or an add-on has a note for go in a workspace note of the same name. They start in the workspace because updating a skill replaces its folder. Then offer each new note or fact to the note's own repo as a pull request, so the next user gets it. For a public page, a short note is enough, like [github.md](apps/github.md).

Done when every app in the shot plan has a note.

## 2. Write the brief

Fill in `record/brief.md` from the shot plan, the plan's demo-safety checkpoint, and the app notes:

- **Surfaces:** the exact URL, account, sign-in site, and assistant or workspace for each screen. A plugin can behave differently in a custom assistant than in the main one, so name the exact one.
- **Inputs:** every prompt and question, word for word.
- **Starting state:** the data the demo needs, and anything left from earlier runs that must be gone.
- **Secrets:** names only.
- **Side effects and reset:** what each run creates or changes, and how to undo it.
- **Known behavior:** long waits, answers that vary, and glitches.
- **Take dependencies:** takes that need another take's result.

Then answer the four demo questions. The app notes often answer them for their app:

1. **Side effects.** Does the demo create or change things in the product that need cleaning up, or that need protecting once recorded? List each in the brief's side effects and reset, with the app note's cleanup method. Step 5 cleans up before the takes, and the Record step protects what the usable take created.
2. **Seeded data.** Does the demo need data in place before it starts? Write a seed script for this video that puts its own tag on every record, so its reset touches only its own data; the app's note shows the pattern, when it has a Demo data section. Name the seed and reset commands in the brief's starting state.
3. **Test run.** Does the demo need a test run before recording? It does when the result varies, takes long, or feeds a later take. Step 4 runs it.
4. **Privacy check.** Should the final render get a privacy check? The toolkit's privacy check, `<workspace>/_shared/tools/privacy-check.py`, reads the text in the frames and flags emails, URLs, and hostnames. It runs on macOS only. Record the answer in the dashboard's open items; [review.md](review.md#2-run-the-privacy-pass) runs it.

Collect every missing fact and every unanswered question from the user in one message now, so recording never stops to ask. In an autonomous run, the taste file and the app notes answer them instead.

Done when every section of the brief and every demo question has an answer or "none".

## 3. Sign in

On a machine that hasn't recorded yet, set up the workspace by [setup.md](setup.md) first (`npm ci` where the workspace has a lockfile, or `npm install --save-dev screenplay-video@latest` where it has none, then `npx screenplay setup`).

The brief's surfaces name the sign-in site of each screen. A video whose surfaces are all public pages needs no sign-in ([sign-in.md](sign-in.md#public-pages)), and this step is done.

Otherwise, from the workspace, run `npm run signin -- --only "<site name>[,<site name>]"` with the brief's sites. It signs screenplay in to those sites in `signin.sites` in `config.local.json`, from the Chrome profile in `browser.chromeProfile`, proves each one loads in a headless browser, and keeps the other sites' saved sign-in. [sign-in.md](sign-in.md) explains how it works, each site's fields, and the alternatives.

- For a new app, add its site to `signin.sites` first, by [Add a site](sign-in.md#add-a-site).
- The first run makes macOS ask for access to "Chrome Safe Storage"; the user clicks Always Allow.
- When it reports that Chrome isn't signed in, tell the user the site and the Chrome profile. They sign in once in that profile, and screenplay borrows the sign-in.
- Run it right before each recording session, and again whenever a take hits a sign-in page.

Done when every site the brief names prints "signed in", or the brief names none.

## 4. Run the pre-flight check

Run the exact inputs in the exact surface once, and confirm the result is what the script needs. The user can run it by hand in their browser, or you can run it headless, with the app note's test harness where it has one.

When the demo needs a test run, this is it. Take it through every stage the takes depend on, and check the result where the take uses it: a result that looks finished where it was made can still fail where it's used. A run with side effects needs the user's go-ahead, and afterward the brief's cleanup.

Record the date, surface, and result in the brief. When the result differs from the script, settle the change with the user before writing takes.

Done when the brief records a pre-flight result that matches the script.

## 5. Reset the environment

Bring each surface to the brief's starting state: run the video's reset, and delete what earlier runs created by the app note's cleanup method. When the reset needs the user, ask once and name exactly what to delete.

Done when the starting state holds.
