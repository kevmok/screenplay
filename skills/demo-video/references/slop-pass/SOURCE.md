# Source

- **Upstream:** [petergyang/no-ai-slop](https://github.com/petergyang/no-ai-slop), by Peter Yang.
- **License:** MIT. See [LICENSE](LICENSE).
- **Version:** upstream commit `61c21c3`, "Update AI slop patterns count in README" (2026-07-22). Copied on 2026-09-30.
- **Local changes:** `SKILL.md` is named `slop-pass.md`, so a skill loader reads it as a reference of demo-video and not as a second skill. Upstream's `README.md` and `agents/openai.yaml` are left out. The text of `slop-pass.md` and `eval.md` is unchanged.

Upstream has changed since: from 2026-07-26 the skill lives in the repository's `skills/no-ai-slop/` folder, beside plugin packaging.

## Refresh

Copy upstream's current `SKILL.md` over `slop-pass.md` and its `eval.md` over the one here. Keep `LICENSE` and this file, update the version above, and review the diff. [script-writing.md](../script-writing.md) runs this pass on every draft, so check that its patterns still apply.
