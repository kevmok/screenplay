# [Release or video name] video plan

> **Resume here**
>
> - Plan status: `discovery | concept | proof | script | production | complete`
> - Package readiness: `draft | recording-ready`
> - Current checkpoint: [checkpoint name]
> - Next decision: [one decision or `none`]
> - Last updated: [YYYY-MM-DD]
> - Release facts last verified: [YYYY-MM-DD or `not verified`]

Use relative links for project files. List each source once, then refer to its ID elsewhere in this plan.

## Brief

- User-declared release type: `minor | major | not a release` (a how-to or a tip, on the minor flow)
- Planning mode: `focused demo | launch story | launch package`
- Primary viewer: [specific role]
- Viewer action: [what the viewer must understand or do after the video]
- Channel and target length: [destination and duration]
- Release target: [date, rollout stage, `unknown`, or `not a release`]
- Product state: [build, version, feature flag, or environment]

## Release facts and evidence

### Sources

| ID    | Source                               | What it establishes    | Last checked | State    |
| ----- | ------------------------------------ | ---------------------- | ------------ | -------- |
| SRC-1 | [relative link, URL, or named owner] | [scope of this source] | [YYYY-MM-DD] | `current | stale | unavailable` |

### Facts and claims

| ID    | Fact or proposed claim   | Evidence status | Source IDs    | Proof IDs  | Exact limit or note |
| ----- | ------------------------ | --------------- | ------------- | ---------- | ------------------- |
| CLM-1 | [one testable statement] | `verified       | user-provided | assumption | unknown`            | [SRC-1] | [SCR-1 or AST-1] | [boundary, condition, or `none`] |

## Audience and launch structure

Use this section for a major release. Remove it for a minor release, or a video that isn't a release, after you copy the template.

| Audience            | Role in package | User job  | Required proof | Final action |
| ------------------- | --------------- | --------- | -------------- | ------------ |
| [specific audience] | `primary        | secondary | out of scope`  | [job]        | [proof need] | [action] |

- Launch promise: [one concrete outcome for the primary audience]
- Architecture: `one flagship | flagship with focused videos`
- Flagship proof paths: [one or two connected paths]
- Supporting capabilities only mentioned: [items or `none`]

## Screen inventory

| ID    | Screen or product state           | Claim it can prove | Setup and reset            | Access or privacy | Evidence status |
| ----- | --------------------------------- | ------------------ | -------------------------- | ----------------- | --------------- |
| SCR-1 | [screen, log, response, or state] | [CLM-1]            | [required setup and reset] | `public           | internal        | restricted` | `available | provisional | missing` |

## Demo safety

- Environment: [where the demo runs, and why it is safe to change]
- Data: `synthetic | approved` [what it is]
- Starting state: [what is true before the first take]
- Roles: [the accounts or permissions the demo needs]
- Side effects: [what each take creates or changes, or `none`]
- Reset: [how to get back to the starting state]

## Concept options

### CON-1: [working name]

- One-sentence story: [viewer, job, friction, release behavior, and result]
- Opening screen: [screen ID or provisional state]
- Proof chain: [baseline] -> [action] -> [result] -> [credibility beat]
- Required evidence: [source, screen, or asset IDs]
- Main tradeoff: [cost, risk, or limitation]
- Estimated length: [duration]
- Remaining unknowns: [items or `none`]

### CON-2: [working name]

- One-sentence story: [viewer, job, friction, release behavior, and result]
- Opening screen: [screen ID or provisional state]
- Proof chain: [baseline] -> [action] -> [result] -> [credibility beat]
- Required evidence: [source, screen, or asset IDs]
- Main tradeoff: [cost, risk, or limitation]
- Estimated length: [duration]
- Remaining unknowns: [items or `none`]

## Selected concept

- Concept ID: [CON-1]
- Story: Show [viewer] doing [task], use [feature] at the important moment, and prove [result] through [evidence].
- Selection reason: [why this concept is the best fit]
- Proof chain: [baseline] -> [action] -> [result] -> [credibility beat]
- Scope boundary: [what this video will not cover]
- Required limitation: [exact caveat and where it belongs, or `none`]
- Final action: [specific viewer action or feedback request]

## Video asset map

Use one row for a minor video. Use one row per flagship or focused video in a major package, each with its own folder.

| Video           | Folder               | Viewer   | User job | Role in launch | Main claim | Proof IDs      | Channel | Runtime | Final action |
| --------------- | -------------------- | -------- | -------- | -------------- | ---------- | -------------- | ------- | ------- | ------------ |
| [working title] | [`<series>/<slug>/`] | [viewer] | [job]    | `focused demo  | flagship   | focused video` | [CLM-1] | [SCR-1] | [channel]    | [length] | [action] |

## Supporting assets

Keep restricted screenshots and recordings outside tracked folders. Record an approved reference or owner instead of copying private material.

| ID    | Asset                                       | Intended use       | Location or source ID             | Handling | Status   |
| ----- | ------------------------------------------- | ------------------ | --------------------------------- | -------- | -------- |
| AST-1 | [recording, image, diagram, audio, or copy] | [where it appears] | [relative link, SRC ID, or owner] | `public  | internal | restricted` | `needed | ready | replace | removed` |

## Decisions

| Date         | Decision   | Reason                 | Owner          |
| ------------ | ---------- | ---------------------- | -------------- |
| [YYYY-MM-DD] | [decision] | [evidence or tradeoff] | [name or role] |

## Open questions

| Priority | Question | Owner | Blocks                    | Needed by      |
| -------- | -------- | ----- | ------------------------- | -------------- |
| `high    | medium   | low`  | [one answerable question] | [name or role] | [checkpoint or `nothing`] | [date or `not set`] |

## Working files

The script and shot plan of this plan's own video. In a major package, each focused video has its own plan, in the folder the asset map names.

| Artifact         | Link                             | Status       |
| ---------------- | -------------------------------- | ------------ |
| Narration script | [relative link or `not started`] | `not started | draft | approved | stale` |
| Shot plan        | [relative link or `not started`] | `not started | draft | approved | stale` |
| Storyboard       | [relative link or `not needed`]  | `not needed  | draft | approved | stale` |

## Status checkpoints

Add, remove, or rename checkpoints to match the selected release branch.

| Checkpoint                     | Exit condition                                                                    | Status | Evidence or approver |
| ------------------------------ | --------------------------------------------------------------------------------- | ------ | -------------------- |
| Release truth                  | Current sources support every main claim and required limit.                      | `open  | blocked              | passed | needs reapproval` | [source or owner] |
| Minor direction                | The viewer, job, outcome, claim, concept, and screen evidence are approved.       | `open  | blocked              | passed | needs reapproval  | not needed`       | [decision date]            |
| Major launch direction         | The audience hierarchy, launch promise, claims, and screen evidence are approved. | `open  | blocked              | passed | needs reapproval  | not needed`       | [decision date]            |
| Major concept and architecture | The selected concept and video package have approval.                             | `open  | blocked              | passed | needs reapproval  | not needed`       | [decision date]            |
| Script                         | The script fits the approved story, runtime, claims, and screens.                 | `open  | blocked              | passed | needs reapproval  | not needed`       | [script link]              |
| Demo safety                    | The environment, data, access, side effects, and reset path are safe.             | `open  | blocked              | passed | needs reapproval  | not needed`       | [reviewer or test]         |
| Recording plan                 | Each claim has a safe, repeatable shot or other proof.                            | `open  | blocked              | passed | needs reapproval  | not needed`       | [shot-plan link]           |
| Fast-path package              | The user approved the complete draft package.                                     | `open  | blocked              | passed | needs reapproval  | not needed`       | [decision date]            |
| Final review                   | Current facts, assets, captions, and links are verified.                          | `open  | blocked              | passed | needs reapproval  | not needed`       | [review date and approver] |
