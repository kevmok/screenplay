---
name: demo-video
description: Produce screen-recorded product demo videos end to end, one folder per video under videos/. Use when setting up a machine or a workspace for demo videos (/demo-video setup), brainstorming demo video ideas, planning a demo or release video (concept, launch package, script, storyboard, shot plan), starting or resuming a demo video, recording takes with screenplay, editing demo footage in Hyperframes, adding a voiceover, or cutting and publishing a demo.
---

# Demo video

Take a demo video from plan to published file. Videos live in the user's **videos workspace**, `videos/` in their repo, one folder per video at `videos/<series>/<slug>/`. The video's `README.md` is the **dashboard**: status, next step, step states, approvals, files, and open items.

## The screenplay skills

The takes are recorded with screenplay, the npm package `screenplay-video`, and its own three skills hold its commands and API: **screenplay** (rehearse, `capture-human`, `dev`, `heal`, Playwright bridge, worktree auto-sessions, MCP 2026 resources, fast 1-pass record, and review), **screenplay-scenarios** (edit scenario files, including fast capture, parallel `s.chapters([...])`, 3D `s.lift()`, PTY `s.terminal`/`s.code`, multi-actor `s.actor()`, live `s.director`, auto-PII/HAR fixtures, checkpoints, mobile simulators, `i18n`, and `defineTemplate`), and **screenplay-look** (instant ~60 ms `preview-sheet` QA, Metal and `--web` Preview Studio, `promote-edits`, motion craft, brand kits, vertical reflow/safe zones, multi-locale matrix renders, interactive HTML tours, MDX guides, `compare`, store presets, batch templates, and plugins). This skill needs all three installed beside it, because its references link to them as `../screenplay/SKILL.md`, `../screenplay-scenarios/SKILL.md`, and `../screenplay-look/SKILL.md`. `npx skills add kevmok/screenplay` installs the four together. `scripts/setup.mjs` checks for the three on every run and prints the command that installs any that's missing. Read them where [references/record.md](references/record.md) sends you; record.md holds the demo-video conventions, and it wins where they differ.

## Start or resume

1. Find the work:

   ```text
   Invoked as `/demo-video setup`, or asked to set up or check this machine?
   └── Yes → run references/setup.md from the top, even when videos/ exists, then stop
   Otherwise: is there a videos workspace, with a videos/AGENTS.md?
   ├── No  → set one up by references/setup.md, then continue here
   └── Yes → read videos/AGENTS.md. What does the user want?
       ├── Ideas             → the Ideate step
       ├── An existing video → read its dashboard
       └── A new video       → ask where to save it, by the section below, then create its folder
   ```

   `setup` never skips to the video work because `videos/` exists: a workspace cloned onto a new machine has every text file and none of the machine state, such as `node_modules/`, Chromium, `config.local.json`, and the sign-in, so its first take fails.

2. Read the user's taste file and voice guide, at the paths in the workspace's `config.local.json` (`personal.tasteFile`, `personal.voiceFile`). When either is missing, run [references/personal-files.md](references/personal-files.md) before any checkpoint.
3. Find the current step on the dashboard, and read only that step's reference from the table below.
4. Work from the dashboard's next step. When the user's latest message conflicts with the dashboard, the user wins; update the dashboard to match.

### Where a new video is saved

Every video has its own folder, `videos/<series>/<slug>/`. The scenarios and the edit scripts find `_shared/` from that depth, so a video saved anywhere else doesn't build. Which series and which slug is the user's call: those are the names they browse later, and every file for the video reuses the slug.

Before creating a folder, recommend one path and ask once:

> I'd save this video as `videos/<series>/<slug>/`. Is that right, or do you want another series or name?

- **Series:** recommend an existing series whose goal fits the video. When none fits, recommend a new one, named for its audience or format, such as `quick-tips`.
- **Slug:** what the video shows, in lowercase letters, digits, and hyphens.
- **A major release** is its own series, named for the release, such as `acme-4-0`, because its videos share one launch plan, one set of facts, and one set of rules. Start it as one folder, `videos/<release>/flagship/`: it holds the launch plan and the flagship video. The focused videos get their folders in the same series once the package is approved, by [major-release.md](references/plan/major-release.md#files).
- **Skip the question** when the user already named the folder, in their message or on the idea's row in `videos/ideas.md`.
- **Several folders at once,** such as an approved launch package's focused videos: ask one question that lists every video with its recommended folder.
- **In an autonomous run,** use your recommendation and log it on the dashboard.

Then create the folder:

1. For the first video of a series, copy `videos/_series/` to `videos/<series>/`. Write its goal from the user's own words, and fill in only the shared setup that is already known. Leave its rules at "None yet": a series rule outranks the user's taste file, so only the user adds one.
2. Copy `videos/_template/` to the folder. Set the dashboard's heading to the series and a working title, and its summary to what the user asked for. The template's status and next step already point at the Plan step.
3. Add the video's row to `videos/README.md` and to the series README's video list.

## Steps

| Step      | Reference                                                                                                                                                   | Produces                                                                                   |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Ideate    | [references/ideate.md](references/ideate.md)                                                                                                                | Ideas in `videos/ideas.md`, and a folder for each picked idea                              |
| Plan      | [references/plan/plan.md](references/plan/plan.md), which picks the flow: one focused video, or a launch package                                            | The approved `plan/video-plan.md`, `plan/script.md`, and `plan/shot-plan.md`               |
| Prep      | [references/prep.md](references/prep.md)                                                                                                                    | `record/brief.md`, a passing sign-in for each site the takes open, and a pre-flight result |
| Record    | [references/record.md](references/record.md)                                                                                                                | Usable takes, logged in `record/takes.md`                                                  |
| Review    | [references/review.md](references/review.md)                                                                                                                | The edit list, privacy decisions, and a plan conformed to the takes                        |
| Edit      | [references/edit.md](references/edit.md)                                                                                                                    | The approved render in `exports/`                                                          |
| Voiceover | [references/voiceover.md](references/voiceover.md). An AI voice, only when the user asks for one: [references/voiceover-ai.md](references/voiceover-ai.md). | The approved voiced render                                                                 |
| Publish   | [references/publish.md](references/publish.md)                                                                                                              | Each channel's file and post text, and the published links                                 |

Each reference ends with the condition that completes its step. End every step by updating the dashboard: status, next step, the step's state, and any new approval. When the status changes, update the video's row in `videos/README.md` and in its series README too. An approval is a checkpoint the user approved in their own words; record the date and their words. A draft they haven't answered stays unapproved.

## Folder layout

```text
screenplay/, screenplay-scenarios/, screenplay-look/
                          the recorder's skills, installed beside this one
demo-video/               this skill
  SKILL.md
  VERSION, CHANGELOG.md   the version setup stamps on the toolkit, and what each version changed
  references/             one per step, plus the rules the steps share
    plan/                 the Plan step: plan.md, and one file per flow
    slop-pass/            the pass every draft of narration gets
    apps/                 one note per recorded app
  scripts/                the toolkit, mirroring the workspace's _shared/, where setup copies it;
                          setup.mjs itself runs from the skill
  templates/              workspace/ (with _series/, the series folder, and _template/, the video
                          folder), edit/ (the edit starter, copied to _shared/edit/starter/), and plan/ (the plan
                          template)
  examples/               a sample taste file and voice guide, and a model scenario

videos/                   the videos workspace, in the user's repo
  AGENTS.md, README.md    routing, and the index of every demo video
  ideas.md                the idea backlog
  package.json            screenplay, the recorder, which setup installs, and `npm run signin`
  config.example.json     every config key, with placeholders
  config.local.json       the user's values: name, files, identity, browser, sign-in sites, app URLs
  taste.md                the user's taste file, at config `personal.tasteFile`
  brand/                  the user's brand, when they have one: tokens.css and fonts.css
  _shared/                the toolkit copied from scripts/, with .toolkit.json (its versions),
                          auth/secrets.md (each secrets file and its keys), auth/local/
                          (sign-in state, secrets), and apps/ (the user's own app notes)
  _series/                copied to start a series
  _template/              copied to start a video
  <series>/
    README.md             series goal, shared setup, rules, and video list
    <slug>/
      README.md           the dashboard
      plan/               video-plan.md, script.md, shot-plan.md, prompts, and voiceover.md, the
                          talk track, in the format of references/voiceover.md step 1
      record/             brief.md, takes.md, NN-<take>.ts scenarios, recordings/
      edit/               Hyperframes project
      edit-ai-vo/         the AI-voiced cut: edit/ re-timed to the voice by _shared/voiceover/fit.mjs
      audio/              voiceover takes and music, and AI voiceover clips in ai-vo/
      exports/            renders and cutdowns, plus publish.md
```

Git gets the text (plans, scripts, scenarios, compositions, logs, and notes) plus the brand: `brand/`, and the copy the edit scaffold puts in each `edit/`. Media, sign-in, secrets, and the local config stay on this machine: `recordings/`, `edit/assets/footage/`, `edit/assets/audio/`, `edit/renders/`, `edit/snapshots/`, `audio/`, the files in `exports/`, `_shared/auth/local/`, `_shared/tools/.cache/`, and `config.local.json`. `videos/.gitignore` covers each one, and `fit.mjs` gives `edit-ai-vo/` its own `.gitignore` for the same media.

**App notes** hold what each recorded app needs: access, targets, behavior, cleanup, and test runs. The user's own are in the workspace's `_shared/apps/`, the skill's in [references/apps/](references/apps/), and an add-on's in its `references/apps/`. Ideate and prep read all three. What a video teaches about an app goes in the workspace's note first, since updating a skill replaces its folder, and then to the note's own repo as a pull request, by [prep.md](references/prep.md#1-read-the-app-notes). When the app needs a sign-in, add its site to `signin.sites` in `config.local.json`, so the next video starts with both.

**Add-ons** carry what one product or one team needs: app notes, toolkit scripts, a brand, and worked examples. This skill names no product, so that material never goes in this folder. When the user records a product that has an add-on, install it by [references/setup.md](references/setup.md#add-ons).

## Working with the user

- Make every call the user would make by their taste file, and by [references/house-style.md](references/house-style.md) where it's silent.
- **Autonomous run:** when the user pre-approves a whole run, so their taste file stands in for them at each checkpoint, run it by [references/autonomous-run.md](references/autonomous-run.md). It needs a taste file.
- Ask one decision question per turn, with your recommendation first and at most three options. Two things go together in one message instead: the personal-files interviews, and the missing facts for the recording brief.
- Show each result as soon as it exists, whether a take, a render, or a draft, with its path.
- Write script narration, captions, voiceover, and post text by [references/script-writing.md](references/script-writing.md) and the user's voice guide, including its slop pass, before the user sees a draft.

## Parallel work

The main agent owns the dashboard and every question to the user. Hand independent work to subagents, give each file one writer, and check dependencies first: a take that uses what another take builds waits for it. Subagents work in headless browsers and leave the user's screen alone.

| Step                  | Work that runs in parallel                                                                                                                    |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Ideate                | One researcher per source: product memos, docs, and community questions                                                                       |
| Plan                  | Research on sources: memos, docs, and screenshots                                                                                             |
| Prep                  | Sign-in and the pre-flight run, while the scenarios get written                                                                               |
| Record                | Takes that don't depend on each other. For a second rehearsal session, see [references/record.md](references/record.md#two-sessions-at-once). |
| Review                | One reviewer per take: contact sheet, cut points, and privacy                                                                                 |
| Edit                  | One builder per composition. The main agent owns the root timeline and the render.                                                            |
| Voiceover and publish | Subtitles, cutdowns, and post text                                                                                                            |

## Guardrails

- Secrets live in `videos/_shared/auth/local/<name>.env`, which the user creates from their terminal. Refer to secrets by name; their values stay in that file.
- Change the product under demo, such as plugins, assistants, or settings, only when the user asks. When it misbehaves, retry, then stop and report what you saw.
- Recording, product actions with side effects, commits, uploads, and posts each need the user's go-ahead. An autonomous run's pre-approval gives it only for what [its reference](references/autonomous-run.md#2-what-the-approval-covers) lists.
