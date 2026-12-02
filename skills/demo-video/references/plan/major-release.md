# A launch package

The flow for a major release. It plans one flagship video, and focused videos only where the launch needs them.

Keep one launch promise across the release, and at most two connected proof paths in one video.

Skip a state whose exit condition already holds.

## MA0: Release truth

Read the current release notes, specification, product build, or other authoritative source. Record:

- The launch name and stage
- The planned or shipped behavior of each candidate capability
- What each behavior changes for the user
- Material boundaries
- Availability and rollout facts

When the user names capabilities and supplies no source, ask for the current source before choosing an audience or a video architecture. Names alone establish no launch story:

> Which source is authoritative for this launch: the release notes, the specification, or a current build?

When no source exists yet, record each capability as `user-provided`. The plan stays a draft, and Approval 1 stays blocked until a current source supports the promise.

**Exit:** a current source establishes the candidate capabilities, what they change for the user, and the release stage.

## MA1: Audience hierarchy

Give each audience one role:

| Role         | Meaning                                                                                |
| ------------ | -------------------------------------------------------------------------------------- |
| Primary      | The viewer whose job, stakes, and final action steer the flagship. Assign exactly one. |
| Secondary    | A viewer who needs different context, different proof, or a different final action     |
| Out of scope | A viewer this package will not serve                                                   |

For each audience that is in, record its user job, its current friction or risk, the action it takes after viewing, and the proof it needs.

Recommend the whole hierarchy from the release facts in one turn, and ask one question:

> I recommend `[audience]` as the primary audience because `[reason]`. Is that right?

A secondary audience that needs a different product path or final action is a candidate for a focused video.

Record the first channel, the flagship's length, and any hard launch constraint. The format follows the channel. A flagship has no default length. Ask about a missing one only when it changes the concept or the package, one per turn, in that order.

**Exit:** every named audience has a role, and the flagship has a channel and a length.

## MA2: One launch promise

Write one concrete promise for the primary audience, in the tense the release stage allows:

> `[Primary audience]` can or will be able to `[new outcome]` because `[release behavior]`.

- Map every supporting claim to the promise. Move a claim that stands on its own to a focused video, or drop it.
- Build the promise from documented release behavior and outcomes that can be observed.
- Record each material boundary that qualifies the promise.

**Exit:** one promise covers the flagship, and no independent claim hides under it.

## MA3: Screen evidence

Map each candidate claim to a proof path that can be recorded:

| Claim               | Source, build, or date | Starting state | Action       | Visible result    | Credibility state                         | Evidence status                          |
| ------------------- | ---------------------- | -------------- | ------------ | ----------------- | ----------------------------------------- | ---------------------------------------- |
| Exact product claim | Current authority      | Exact screen   | Exact action | Observable change | Limit, comparison, objection, or recovery | `available`, `provisional`, or `missing` |

- Group related claims into connected proof paths. A proof path supports the promise and fits one continuous story.
- When the flagship needs more than two proof paths, drop a claim or move it to a focused video.

**Exit:** every flagship claim has available evidence. Resolve provisional evidence a claim depends on before Approval 1.

## Approval 1: Launch direction

Present the audience hierarchy, the launch promise, the supporting claims, the screen-evidence status, and the material boundaries. Ask:

> Do you approve this launch direction, including the audience hierarchy, promise, supporting claims, screen proof, and boundaries?

It passes the template's `Major launch direction` row. When the user changes the promise, update its claims and screen evidence before presenting this approval again.

## MA4: Concepts

Generate concepts by plan.md's Concepts. For each one, add:

- The primary audience's stake
- The launch promise
- The flagship's opening screen
- The first proof path
- A second proof path, when there is one, and how it connects to the first
- One flagship, or a flagship with focused videos
- What the concept leaves out

Between two concepts that tie on plan.md's ranking, prefer the one with fewer changes of screen context.

**Exit:** at least one concept can prove the launch promise.

## MA5: Video architecture

```text
Do all five hold?
  - The primary audience and its job stay the same throughout
  - One launch promise connects the release
  - At most two proof paths prove that promise
  - The screen context stays coherent
  - The channel and the final action stay the same
├── Yes → one flagship. Planning mode: `launch story`.
└── No  → a flagship with focused videos. Planning mode: `launch package`.
          It is this branch whenever one of these is true:
          - A secondary audience needs a different job, proof, or final action
          - Several independent proof paths compete for time
          - The mental model and the procedural detail compete for attention
          - The demos need different environments or starting states
          - The channels need different stories or final actions
```

- The flagship introduces the promise and proves one anchor claim. Add a second proof path only when it completes the same story.
- Mentioning a capability is not demonstrating it. A montage or a summary line can acknowledge a capability; it is never a proof path.
- Create a focused video only for a distinct viewer job, proof path, or distribution purpose. Never make one video per feature.
- When the user requires one video and the release needs more than two independent proof paths, name the conflict. Ask whether the supporting capabilities can be acknowledged with a pointer to focused material, or whether the one-video constraint can change. Never let one flagship imply it proves a capability it only mentions.

Record the package in the template's video asset map, one row per video.

## Approval 2: Concept and architecture

Present the recommended concept, the architecture, the asset map, the evidence gaps, and what is left out, with the main tradeoff. Ask:

> Do you approve this concept and video package?

It passes the `Major concept and architecture` row. Then give each focused video in the approved asset map its own folder, by [Files](#files). Write scripts only for videos in that map.

## MA6: Flagship

Write the flagship script, `plan/script.md` in the flagship's folder, by plan.md's Script and shot plan. Use this order, and cut a part that gives the viewer no fact or proof:

1. Open on the primary audience's job or stakes.
2. State the current friction or consequence.
3. State the launch promise.
4. Explain the minimum mental model the proof needs.
5. Run the first proof path.
6. Connect the result to the audience's job.
7. Run one connected second proof path, when the promise is unproven without it.
8. State the material boundary or trust condition.
9. End with the approved final action.

Leave out every control and feature that does not support the launch promise.

## Approval 3: Flagship script

Present the flagship script, its estimated length, the number of proof paths, and any provisional evidence. Ask:

> Do you approve the flagship script?

It passes the `Script` row.

```text
The script changes the launch promise → back to Approval 1
The script changes the package        → back to Approval 2
```

After approval, write the flagship's shot plan, `plan/shot-plan.md` in the same folder.

## MA7: Focused videos

For each focused video in the approved asset map, run [minor-release.md](minor-release.md) in that video's own folder. Its plan, script, shot plan, and three approvals live there, by [Files](#files).

## MA8: Volatile claims

Mark every claim of these kinds:

- Availability and rollout stage
- Dates and version names
- Product labels and screen locations
- Permissions and supported roles
- Pricing, limits, compatibility, and performance numbers

Refresh each one from its current authority on the day you ask for Approval 4, and again after any product build change. Record the source, build, or review date.

- A claim with no current source stays out of approved narration.
- After a material change, reopen each approval the claim affects.

## Approval 4: Recording package

Present the approval status of the flagship, from the launch plan's checkpoint table, and of each focused video, from its own plan's table, with every remaining dependency and volatile claim.

```text
Can a remaining dependency make a demo false?
├── Yes → ask one question about the highest-risk blocker. The package stays a draft.
└── No  → ask: "Do you approve this package as the recording plan?" It passes the `Recording plan` row.
```

## Files

One folder per video, in a package as anywhere else. Every later step, from Prep to Publish, works on one video's folder and looks for `plan/script.md` and `plan/shot-plan.md` there.

| Video              | Folder                                                                                     | Its `plan/` holds                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| The flagship       | The folder this plan started in, `videos/<release>/flagship/` by SKILL.md's recommendation | `video-plan.md`, which is the launch plan, and the flagship's `script.md` and `shot-plan.md` |
| Each focused video | Its own, created once Approval 2 passes                                                    | Its own `video-plan.md`, `script.md`, and `shot-plan.md`, by minor-release.md                |

The launch plan holds the audience hierarchy, the launch promise and its claim map, the screen-evidence map, the selected concept and architecture decision, the asset map, the volatile-claim review, and the package's approval status.

Once Approval 2 passes, for the focused videos:

1. Ask where to save them, by SKILL.md's "Where a new video is saved": one question that lists every focused video with the folder you recommend. Recommend the flagship's series, with a slug for what each video shows.
2. Create each folder by SKILL.md's steps. Set its dashboard's next step to the Plan step, waiting on the flagship script's approval, since MA7 comes after Approval 3.
3. Copy the plan template to each folder's `plan/video-plan.md`, and fill in only this much. MA7 fills in the rest.
   - Brief: the release type `major`, the Planning mode `focused demo`, and the viewer, channel, and length from the video's row in the asset map. Those are decisions about this video, so they live in its plan.
   - Sources: the launch plan as `SRC-1`.
   - Remove the "Audience and launch structure" section, which the launch plan holds, and set both `Major` checkpoint rows to `not needed`.
4. Record each video's folder in the launch plan's asset map.

A focused video's plan cites a launch-plan fact or screen by its ID there, as `SRC-1 CLM-2` or `SRC-1 SCR-3`. Never restate one: the copy goes stale when the launch plan changes.

A focused video's three approvals are rows in its own plan's checkpoint table. The launch plan's table holds the package's four.

## Fast path

plan.md's fast path, with these differences:

- Infer the audience hierarchy, the launch promise, the concept, and the architecture from the evidence, each marked as an assumption.
- Create each proposed focused video's folder by [Files](#files) steps 2 to 4, at the folder you would recommend, without asking, and list the folders in the package. A folder is an assumption like the rest, and the package approval covers it. The flagship's folder was settled before the plan began.
- Write the launch plan and every proposed video's plan, script, and shot plan in one pass. This is the one case where a script exists before Approval 2. Every one stays a draft until the package is approved.
- The two-proof-path limit and MA8 still apply.
- One package approval replaces this flow's four approvals and each focused video's three. Record it in the `Fast-path package` row of the launch plan and of each focused video's plan.

## Exit

This flow is done when plan.md's Done holds, and:

- The flagship uses at most two connected proof paths.
- Each video has a distinct viewer job, proof path, or distribution purpose.
- Every focused video meets minor-release.md's Exit.
- A current authority supports every volatile claim.
