# Ideate

Fill the idea backlog, sharpen the best ideas, and help the user pick the next video. Ideas live in `videos/ideas.md`.

## 1. Gather what's new and what people need

Read the sources that suggest demos. Their paths come from the user's taste file; when it names none, ask. When there are several, give each one to its own subagent:

- Current priorities: the user's goals or priorities file, if they have one.
- Product facts and what's shipping: the memos and docs the user names, and the product's public docs.
- What developers ask: the community questions and office hours recaps the user points to.
- What we can record reliably: the workspace's video index (`README.md`) and the app notes, in the workspace's `_shared/apps/`, in [apps/](apps/), and in an add-on's `references/apps/`.
- Concepts that weren't picked, in each video's `plan/video-plan.md`.

## 2. Write each idea

Add each idea to `videos/ideas.md`: a row in the table, and a section with these fields.

- **Viewer and job:** who watches, and what they want done.
- **The moment that sells it:** the one thing on screen that makes a viewer want it.
- **Proof:** the product states, data, and claims that must be true, with their sources.
- **Risk:** slow or flaky steps, side effects, sign-in needs, and missing sandboxes.
- **Source:** where the idea came from.
- **Effort:** S, M, or L, as the backlog defines them.

An idea stays in the backlog until it has a moment that sells it.

Done when every new idea has all six fields.

## 3. Shortlist and pick

Recommend up to three ideas, ranked by viewer value, proof, recording risk, and effort, and ask the user to pick. For each picked idea:

1. Create its folder, and its series if it's the first, by [Start or resume](../SKILL.md#start-or-resume) in SKILL.md.
2. Set the idea's status in `videos/ideas.md` to picked, and link its folder.
3. Start the Plan step.

Mark dropped ideas with the reason, so the backlog shows what was already considered.

Done when the user has picked the next idea and it has a folder with a dashboard.
