# Setup

Set up the user's machine and videos workspace from this skill, or update an existing workspace from a newer copy of the skill. `scripts/setup.mjs` does the work; it runs from the skill folder with plain Node and changes nothing in a workspace it already set up unless you pass `--apply`.

`/demo-video setup` runs this whole reference, on a new machine or an old one, with or without a workspace:

1. [Check the machine](#check-the-machine) and fix what it lists.
2. Walk [First run](#first-run) in order. Skip a step only when its "Done when" already holds, and say which steps you skipped. A run on a machine that is already set up therefore ends at once, with the check's "Ready".
3. Stop and tell the user the machine is ready. Start no video: `setup` asks for a working machine, not for a video.

## Check the machine

```sh
node <skill>/scripts/setup.mjs videos --machine
```

Run it from the user's repo. It checks that the three screenplay skills are installed beside this one (SKILL.md, [The screenplay skills](../SKILL.md#the-screenplay-skills)), every tool below, and the workspace's machine state (the toolkit, screenplay, Chromium, `config.local.json`, Chrome and the saved sign-in when the config has sites, the taste file, and the voice guide), then lists the fixes in the order to run them. It changes nothing, and it exits 1 while a fix is left.

- **No Node, or `node` is older than 22.19:** the check can't run. Check `node --version`, and give the user the install lines for a new Mac in one message: `xcode-select --install`, then [Homebrew](https://brew.sh)'s install line, then `brew install node ffmpeg uv`.
- **A screenplay skill is missing:** the check prints the `npx skills add kevmok/screenplay` command with a `--skill` for each missing one. It installs skills where the user keeps them, so give it to the user like a tool fix. Until it runs, the Record step's links lead nowhere.
- **Installs are the user's.** Send each tool fix in one message, as commands they paste into their own terminal: `xcode-select --install` opens a dialog, and Homebrew's installer asks for their password. Run the workspace fixes yourself, except `npm run signin`, which the user starts, since macOS asks them for Keychain access.
- **Run the check again after every fix.** Done when it prints "Ready", or each line still marked ✗ is one the user chose to leave, with the step it blocks named to them.

| Tool                          | Needed for                                                                                                                                                                                                                                   | Install on a Mac                                    |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Xcode's command line tools    | `python3` and `swiftc`, which the privacy check compiles its macOS Vision text reader with. Homebrew needs them too.                                                                                                                         | `xcode-select --install`                            |
| Node 22.19 or later, with npm | Everything: setup, screenplay, and the toolkit scripts                                                                                                                                                                                       | `brew install node`                                 |
| ffmpeg and ffprobe            | The footage builder, the contact sheet, and the privacy check. screenplay brings its own copy for recording.                                                                                                                                 | `brew install ffmpeg`                               |
| `uv`                          | Required. Review's contact sheet runs on every take, and `uv run` installs its Pillow on the fly, so the user never manages a Python environment. It also runs `measure-lines.py`, and the AI voiceover's word check through faster-whisper. | `brew install uv`                                   |
| Google Chrome                 | Only for apps that need a sign-in: `npm run signin` copies Chrome's sessions through the Keychain. Elsewhere, sign in by an alternative in [sign-in.md](sign-in.md).                                                                         | [google.com/chrome](https://www.google.com/chrome/) |

Off macOS, `npm run signin` and the privacy check can't run: sign in by an alternative in [sign-in.md](sign-in.md), and check privacy by eye on the contact sheets.

Three downloads come on first use, about 1 GB in all, so on a slow network start them before the user needs them: the install brings screenplay and Playwright, `npx screenplay setup` downloads Chromium (about 590 MB), and the first `npx --yes hyperframes` command downloads the Hyperframes CLI. A voiceover the user records needs a Whisper model for its transcript and subtitles, by [voiceover.md](voiceover.md); `uv run --with faster-whisper` fetches one on demand.

## First run

1. **Choose the folder.** The workspace is `videos/` at the root of the user's own repo; every path in this skill assumes that name. Ask once only when the repo already has a `videos/` folder for something else. Done when you have the path.
2. **Run setup** from the user's repo:

   ```sh
   node <skill>/scripts/setup.mjs videos
   ```

   `<skill>` is this skill's folder. Setup creates the workspace from `templates/workspace/`, copies the toolkit (`scripts/` into `_shared/`, and `templates/edit/` into `_shared/edit/starter/`), records each file's version in `_shared/.toolkit.json`, and creates `_shared/auth/local/`. It creates only missing files and lists every existing file it kept. When the user has an add-on for the product they record, name its folder in the same command, by [Add-ons](#add-ons). Done when it prints "Created the videos workspace", or the workspace already has `_shared/.toolkit.json`, as a cloned one does. A workspace that has one gets [Update the toolkit](#update-the-toolkit) instead, when the skill is newer.

3. **Install** from `videos/`:

   ```sh
   npm install --save-dev screenplay-video@latest
   npx screenplay setup
   ```

   The first command installs the newest screenplay, the npm package `screenplay-video`, with the template's other packages, such as Playwright. The template names no screenplay version, because this skill describes the newest one, so npm writes a `^` range of the version it installed into `package.json`, and the exact version into `package-lock.json`. `npx screenplay setup` downloads Chromium, checks ffmpeg, and proves a headless browser starts. On another machine with the workspace's lockfile, run `npm ci` instead, so it gets the same screenplay. Done when `npx screenplay --version` prints a version and `screenplay setup` prints "Ready." The machine check compares the installed screenplay with npm's latest and gives the update command when a newer one is out.

4. **Fill in the config.** Copy `config.example.json` to `config.local.json`. Its `_readme` explains every key. Collect the user's values in one message: their name, their work email, their Chrome profile, and the URL of each app they'll record that needs a sign-in. Then:
   - Add one `signin.sites` entry for each app they record now and can already sign in to, by [Add a site](sign-in.md#add-a-site). An app they have no access to yet stays out until they do, and public-page videos work meanwhile. A user who records only public pages keeps the list empty: `"sites": []`.
   - Leave `demoTag` empty unless they share a demo environment with someone who seeds the same demo data.
   - Leave `brandFolder` and `editStarter` out. Step 7 sets the brand, and [edit.md](edit.md#a-personal-starter) covers a starter of their own.
   - Leave `personal.tasteFile` and `personal.voiceFile` as they are until step 7.
   - With an add-on, run its own setup steps now, before step 5: `references/setup.md` in the add-on's folder. They add its config keys, its sign-in sites, and its secrets rows, which steps 5 and 6 need.

   Done when no key the user's apps read still holds a `<placeholder>`, and `npm run signin -- --help` prints their Chrome profile and sites, or "none" for public pages only.

5. **Secrets.** `_shared/auth/secrets.md` lists each secrets file, its keys, and where the values come from. Tell the user which files their apps need and the keys in each; they create the files from their own terminal. Done when each needed file exists (check with `ls _shared/auth/local/`, never by reading it).
6. **Sign in** by [sign-in.md](sign-in.md).
   - **Public pages only,** with `signin.sites` empty: skip this step. There's nothing to sign in to and no state file to write. `_shared/base.ts` loads a saved sign-in only when `_shared/auth/local/state.json` exists, so every take starts signed out, which is all a public page needs. `npm run signin` says so and exits without reading Chrome.
   - **Signed-in apps:** on a first run the user starts `npm run signin` themselves, since it can open their Chrome and macOS asks them for Keychain access. A site they'll record later can wait: `npm run signin -- --only "<site name>"` signs in just the ones they need now.

   Done when every site they record now prints "signed in", or the workspace has no sites.

7. **Personal files and brand.** Write the taste file and the voice guide, and set the brand, by [personal-files.md](personal-files.md). Done when each path in the config points at a file that exists, or the user skipped that file, and the brand is the user's own, an add-on's, or the neutral look they chose to keep.

The workspace is ready once all seven steps are done and the machine check prints "Ready". `README.md` is the video index and `ideas.md` the idea backlog. A new video starts as a copy of `_template/`, and a new series as a copy of `_series/`, from SKILL.md's Start or resume. Committing the workspace, lockfile included, is the user's call.

## Add-ons

An add-on is a folder that carries what one product or one team needs on top of this skill: app notes, toolkit scripts, a brand, and worked examples. This skill names no product, so that material lives in an add-on. An add-on is usually a skill of its own, installed beside this one.

Name the add-on's folder when you run setup, on the first run or any later one:

```sh
node <skill>/scripts/setup.mjs videos --add-on <add-on folder>          # a first run, or a check
node <skill>/scripts/setup.mjs videos --add-on <add-on folder> --apply  # add it to a workspace that exists
```

| In the add-on          | What setup does with it                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `VERSION`              | Stamps it on the add-on's files in `_shared/.toolkit.json`. Required.                                                     |
| `scripts/`             | Copies it into `_shared/`, tracked like the skill's own scripts                                                           |
| `templates/workspace/` | Creates each file the workspace lacks, such as `brand/`. It never replaces a file.                                        |
| `references/apps/`     | Nothing. Ideate and Prep read the notes in place.                                                                         |
| `references/setup.md`  | Nothing. Follow its steps right after step 4 of the first run: the add-on's config keys, sign-in sites, and secrets rows. |
| `examples/`            | Nothing. Read them in place.                                                                                              |

- Name every add-on the workspace uses on every setup run. The manifest records an add-on's name and never its path, since a path differs from one machine to the next, so a run that leaves an add-on out skips its files and says so.
- An add-on only adds. Setup stops when one of its files would land where the skill or another add-on already puts one.

Done when setup prints the add-on's name and version, and the add-on's own setup steps are done.

## Update the toolkit

Run this after the user replaces the skill with a newer copy, or when a toolkit script in the workspace looks different from the skill's.

1. **Check**, from the user's repo:

   ```sh
   node <skill>/scripts/setup.mjs videos
   ```

   Add `--add-on <folder>` for each add-on the workspace uses, here and in step 3. It prints the skill's and the workspace's toolkit versions, one line per file that isn't current, and a diff for each difference. It changes nothing. The states:

   | State     | Meaning                                                    | `--apply`                              |
   | --------- | ---------------------------------------------------------- | -------------------------------------- |
   | `new`     | New in the skill                                           | Copies it                              |
   | `update`  | Changed in the skill; the workspace copy is untouched      | Copies it                              |
   | `matches` | The workspace already has the skill's version              | Records it in the manifest             |
   | `edited`  | Changed in the workspace                                   | Keeps it                               |
   | `both`    | Changed in the skill and in the workspace                  | Keeps it                               |
   | `clash`   | The workspace has its own file where the skill now has one | Keeps it                               |
   | `deleted` | Deleted from the workspace                                 | Leaves it deleted                      |
   | `removed` | No longer in the skill or the add-ons named                | Stops tracking it, and leaves the file |

   The template section lists template files missing from the workspace, which `--apply` creates, and files that differ from the skill's template, such as `package.json`, `.gitignore`, and `config.example.json`. The `screenplay-video` line that the install step adds to `package.json` isn't a difference. Setup never changes an existing template file: merge what the user wants by hand, such as a new key from the example into `config.local.json`.

   Done when you've read every diff.

2. **Review with the user.** Summarize the updates, starting from the skill's [CHANGELOG.md](../CHANGELOG.md) entries since the workspace's version, and ask about each `edited`, `both`, and `clash` file. A local edit worth keeping belongs in the skill: offer it as a pull request to the skill, then take the skill's version.
3. **Apply** what the user approved:

   ```sh
   node <skill>/scripts/setup.mjs videos --apply                      # every update and new file
   node <skill>/scripts/setup.mjs videos --apply --only _shared/edit/ # only paths under one folder; repeatable
   node <skill>/scripts/setup.mjs videos --apply --force --only <path>  # also replace an edited, both, clash, or deleted file
   ```

   Use `--force` only on the files the user agreed to replace, by pairing it with `--only`. Setup updates `_shared/.toolkit.json` for every file it copies or records.

4. **Check again.** Done when the check lists only the files the user chose to keep, and prints "Nothing to apply".

After an update, run `npx screenplay session stop` if a screenplay session is running, and rebuild one video's footage into a temp folder to confirm it still builds.
