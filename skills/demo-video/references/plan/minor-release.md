# One focused video

The flow for a minor release, for a video that isn't a release, and for each focused video inside a major package. It plans one video with one viewer, one user job, one claim, and one proof chain.

- **Length:** 60 to 90 seconds, unless the user, the channel, or the product flow sets another. Record which one set it.
- **Planning mode,** in the template's brief: `focused demo`.
- **Not a release** (a how-to or a tip): M1 records the product facts the video shows, with their sources and dates, in place of a release change and stage. The script drops beat 3.
- **Called from a major package:** the type stays major. The video has its own folder and its own plan, which cites the launch plan as a source ([major-release.md](major-release.md#files)), and M1 and M4 reuse the launch plan's release truth and screen evidence.

Skip a state whose exit condition already holds. Ask a state's question only when its answer is unknown.

## M1: Release truth

Read the release notes, specification, product build, or transcript. Record:

- The current behavior
- The planned or shipped behavior
- The release stage and date
- What changes for the user
- Any material boundary
- The demo state that is available

When the behavior or the stage is unclear, ask:

> I recommend using the source that defines the release behavior and stage. Which source is authoritative for this release?

**Exit:** one exact change, what it changes for the user, and its stage are known. For a video that isn't a release: the product facts the video shows are verified against a current source.

## M2: Viewer brief

Recommend each item from the evidence. Ask on its own turn only when it is unknown.

| Item                                                         | Question                                                                                               |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| One primary viewer                                           | "I recommend `[audience]` because `[reason]`. Is this the primary viewer?"                             |
| One user job                                                 | "What one job is this viewer trying to complete when the release matters?"                             |
| One outcome: a change in what the viewer does or understands | "After watching, what one action must this viewer feel ready to take?"                                 |
| First channel and length. The format follows the channel.    | "Where will this video be published first?" Ask only when the channel changes the story or the format. |

**Exit:** the plan has one viewer, one job, one outcome, a channel, and a length.

## M3: Concept

```text
Does the user have a concept?
├── Yes → restate it as one story:
│         "[viewer] needs to [job], but [friction or risk]. The release produces [result],
│          proven by [visible state]."
│         Ask: "I recommend this concept because [reason]. Do you want to use it?"
└── No  → offer two, by plan.md's Concepts. Build A, the recommendation, around the clearest
          visible state. Make B stress a different consequence for the user.
          Ask: "I recommend concept A because [reason]. Do you want concept A or concept B?"
          ├── They pick one  → done
          ├── "You choose"   → concept A
          └── Neither        → ask "Which consequence matters more for this release:
                               [consequence A] or [consequence B]?" Build two new concepts from the answer.
```

When the only facts are user-provided, the concepts are provisional, and Approval 1 stays blocked until current evidence supports the main claim.

**Exit:** the user selected one concept.

## M4: Screen-evidence gate

Turn the concept into this proof chain:

```text
baseline -> meaningful action -> visible result -> credibility beat
```

The credibility beat is an objection, a comparison, a recovery, or an exact limit: the one the release facts support.

Mark each state `available`, `provisional`, or `missing`, by plan.md's Screen evidence. Then, for the state the proof rests on:

```text
available   → continue
provisional → ask: "This concept depends on showing [state]. Can you send a screenshot or short
              recording from the current build that shows it?"
              Concept work can go on with it as a named recording dependency. The plan stays a draft
              until the capture arrives.
missing     → recommend another proof state or another concept.
```

Narration never stands in for proof. A claim the viewer hears and cannot see is one they cannot check.

**Exit:** every main claim has available screen evidence or documented evidence. A visual detail that cannot change whether the demo is true can stay provisional.

## Approval 1: Direction

Present, in one brief:

- The viewer and the outcome
- The one claim
- The selected concept
- The proof chain
- The evidence status
- The material boundary, when there is one
- The channel and length

Ask:

> Do you approve this direction?

It passes the template's `Minor direction` row. When the user asks for a change, update the state it affects and present this approval again.

## M5: Script

Write `plan/script.md`, by plan.md's Script and shot plan. Use this beat order, and cut a beat that gives the viewer no fact:

1. Open on the viewer's task.
2. State the current friction or risk.
3. Name the release behavior and its stage.
4. Establish the visible baseline.
5. Perform one meaningful action.
6. Hold on the visible result.
7. Add the credibility beat.
8. State one material boundary.
9. End with the agreed viewer action.

## Approval 2: Script

Show the script, its estimated length, and any provisional claim. Ask:

> Do you approve this script for recording?

It passes the `Script` row.

```text
The user disputes product behavior → back to M1 or M4
The user changes the story         → back to Approval 1
```

## M6: Shot plan

Write `plan/shot-plan.md`, by plan.md's Script and shot plan.

On the day you ask for Approval 3, refresh every release date, availability, label, permission, and limit the script states. A plan approved on stale facts records a demo that is no longer true.

## Approval 3: Recording plan

```text
Is a dependency that can make the demo false still provisional?
├── Yes → label the plan a draft, and state the exact fact that blocks approval
└── No  → ask: "Do you approve this recording plan?" It passes the `Recording plan` row.
```

## Exit

This flow is done when plan.md's Done holds, and:

- The proof chain has its baseline, action, visible result, and credibility beat.
- Any material boundary is exact.
- The final action matches the viewer outcome.
