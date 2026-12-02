# Autonomous run

In an autonomous run, the user pre-approves a whole run in their own words, and their taste file makes the calls they would make at each checkpoint. The agents work to the end without asking the user anything; each agent's final report is its output. A run makes one video, or several at once with one subagent per video.

## 1. Check that the run can start

- **Taste file.** `personal.tasteFile` in the workspace's `config.local.json` points at a file that exists. The taste file is what stands in for the user, so without one the run doesn't start: tell the user, and interview them by [personal-files.md](personal-files.md) first. Once they've answered, write the files and start the run; they review the files with the final report.
- **Pre-approval.** The user approved the run in their own words. On each video's dashboard, under Approvals, record the date, their words, what the approval covers (section 2), and that calls are made by the taste file and logged as "delegated by <personal.name> (autonomous run)."
- **Video type.** Record it with the pre-approval, since the Plan step needs it and the run can't ask later: a major launch, a minor launch, or not a launch, from the user's words. A how-to, a tip, or any other video the user doesn't call a launch uses the Plan step's minor flow. For a launch whose type they didn't give, ask before the run starts.
- **Scope.** Each dashboard names the steps the run covers, such as through the no-voiceover cut, and the demo data and product assets the video may create.
- **Sign-in.** Check the saved session of each site the videos open, headless, as [sign-in.md](sign-in.md) describes. A video of public pages needs none. Work that needs a missing or expired session waits for the user, and the report lists it.

Done when the taste file exists and every dashboard in the run records the approval, its scope, and the video type.

## 2. What the approval covers

| Covered by the pre-approval                                | Stays with the user                                           |
| ---------------------------------------------------------- | ------------------------------------------------------------- |
| The planning checkpoints: direction, script, and shot plan | Publishing, posting, and uploading                            |
| Test runs and recorded takes                               | Commits, pushes, and pull requests                            |
| Seeding and resetting the video's own demo data            | A sign-in that needs them                                     |
| Deleting product assets the run's own builds created       | Anything outside the video's own demo data and product assets |
| Each call the taste file makes                             | Their own review of the work                                  |

Anything the taste file says to ask about first stays with the user too. A delegated approval stays marked as delegated on the dashboard until the user reviews the work themselves.

## 3. Make and log each call

- Make each call in the order [house-style.md](house-style.md#which-call-wins) gives: the series README, then the taste file, then the house style.
- Where all three are silent, make the call that keeps the story true and is easiest to undo, and list it in the report for the user to review.
- Log every call as a row in the decisions in `plan/video-plan.md`: the date, the call, the reason (name the taste line it rests on), and "Delegated by <personal.name> (autonomous run)." Mark each checkpoint it passes the same way.
- Hold every question for the user for the final report.

## 4. Stop rules

Stop the video's work, leave its state as it is, note the stop on its dashboard, and write the report when:

- **A product failure repeats three times,** each try in a new session or chat. Save a screenshot of each failure.
- **A sign-in needs the user:** a session has expired, or a take lands on a sign-in page. Agents run every browser headless, with the saved sign-in. `npm run signin` can open the user's browser on their screen, so in an autonomous run it's theirs to run.
- **The next action falls outside the video's own demo data and product assets,** such as changing someone else's data, deleting an asset this run didn't create, or changing a product setting.

The other videos in the run carry on, unless the same cause blocks them.

## 5. Protect finished work

Keep every recording, take manifest, footage file, render, and export as it is. Write each re-render or rebuild to a new file, and copy a manifest to `manifest.vN.json` before editing it. This holds even where a step reference replaces a file, such as an edit round's render.

## 6. Parallel videos

[Parallel work](../SKILL.md#parallel-work) in SKILL.md applies. With several videos at once, also:

- **Ownership.** Each subagent owns one video folder, its dashboard included. The main agent owns every question to the user and the shared files: the app notes, the workspace's `_shared/` scripts, and the index READMEs (`videos/README.md` and the series READMEs), with each video's row. Every file has one writer.
- **App notes.** A subagent writes what it learns about an app under "Notes for the shared app notes" on its own dashboard. The main agent merges them into the workspace's app notes after the run, by [prep.md](prep.md#1-read-the-app-notes).
- **Demo data.** Each video has its own data script and tag, so one video's reset or teardown leaves every other video's data alone.
- **Shared product resources,** such as the saved sign-in state, have one agent at a time. The main agent names which.
- **Overlap.** What one video builds can answer another video's inputs in the same product. Tell each subagent what the others create, so its tests and takes allow for it.
- **The brief.** Give each subagent the user's approval words and date, which it records on its dashboard first, its video folder, the steps to run, the taste file's path, the files it leaves to the main agent, its data tag, this reference, and the report in section 7.

## 7. Write the final report

Each video's agent ends with a report:

1. The render's path and length.
2. A scene-by-scene summary.
3. Every delegated call, or a link to the plan's decisions, and the path of any taste file or voice guide written for the run, for the user to review.
4. What failed, and what differs from the idea.
5. Leftovers: the product assets, chats, and demo data left in place, and how to remove each.
6. Notes for the shared app notes.
7. Any stop and its reason, and each question held for the user.

Done when every item has an answer or "none".

## 8. Review each result

Before reporting to the user, the main agent:

1. Spot-checks frames of each render at its beats.
2. Runs the privacy check on each render whose dashboard asks for one, by [review.md](review.md#2-run-the-privacy-pass).
3. Merges the notes for the shared app notes, and updates each video's index rows.
4. Reports to the user: each video's report, and what waits on them.

Done when every render has passed its frame check and any privacy check it asked for, the app notes are merged, and the user has every report.
