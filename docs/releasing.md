# Releasing

## Cut a release

On a clean, up to date `main`, run `bun run validate` first (CI skips `*.e2e.test.ts`; see [ci.md](ci.md)), then cut and push in one command:

```bash
bun run validate
bun run release 0.8.3 --push
```

1. `bun run release <version> [--push]`:
   - Fetches `origin/main` and tags, and asserts local `main == origin/main` on a clean working tree.
   - Bumps `package.json`'s `version` **and** committed `optionalDependencies` (pinning `@screenplay-video/native-darwin-arm64`, `darwin-x64`, and `win32-x64` to the exact release version so the tagged commit matches the published npm tarball manifest).
   - Bumps `blood-render/blood_native/package.blood`, `blood-render/blood_native/src/main.blood`, `blood-render/screenplay_gpu/package.blood`, and `blood-render/screenplay_gpu/src/main.blood`.
   - Renames `CHANGELOG.md`'s `## Unreleased` to `## <version>` under a fresh empty `## Unreleased`.
   - Runs `node scripts/release-check.mjs --tag v<version>` to verify exact parity across every file.
   - Commits `"Release <version>"`, creates the annotated tag `v<version>`, and (with `--push`) pushes `main` and `v<version>` atomically. To undo before pushing: `git tag -d v<version> && git reset --hard HEAD~1`.
2. Pushing `v<version>` runs [`.github/workflows/release.yml`](../.github/workflows/release.yml):
   - **validate** (`ubuntu-latest`, 5m) runs `node scripts/release-check.mjs --tag "$TAG"` (tag == `package.json.version` == `optionalDependencies` == both `package.blood` == both `ENGINE_VERSION` banners == `CHANGELOG.md`), runs `bun run validate:ci`, and uploads `dist/` as an Actions artifact.
   - **build-native** (`windows-latest`, 25m) sets up pinned Blood `v0.0.25` + MSVC/Clang 16+, runs a fail-fast C23 syntax check, runs `blood test/check/lint/build`, stages `@screenplay-video/native-win32-x64`, packs `native-win32-x64.tar.gz`, verifies PE imports/version/protocol smoke, and uploads both as Actions artifacts.
   - **build-macos** (`macos-26`, 25m, parallel with Windows) sets up Xcode 26 SDK, `MACOSX_DEPLOYMENT_TARGET=15.0`, and pinned Blood `v0.0.25`, runs `blood test/check/lint`, builds `darwin-arm64` and cross-compiled `darwin-x64`, ad-hoc signs and verifies both binaries, smoke-tests `arm64` (and `x86_64` via Rosetta when available), stages both packages, packs `native-darwin-*.tar.gz`, and uploads them as Actions artifacts.
   - **publish-native** (`ubuntu-latest`, GitHub-hosted, `contents: read`, `id-token: write`) sets up Node 24 only (no Bun or `node_modules`), verifies `npm >= 11.5.1`, downloads all three staged native package artifacts, verifies versions and `0755` executable modes inside packed tarballs, and publishes all three `@screenplay-video/native-*` packages to npm via OIDC Trusted Publishing (`--access public`). Treats `E409`/`EPUBLISHCONFLICT` as idempotent success.
   - **publish** (`ubuntu-latest`, GitHub-hosted, `contents: read`, `id-token: write`) sets up Node 24 only, verifies `npm >= 11.5.1`, downloads the `dist` artifact built in `validate`, verifies committed `optionalDependencies`, and runs `npm publish --ignore-scripts` (no double build) with npm [trusted publishing](https://docs.npmjs.com/trusted-publishers) and provenance. Versions with a hyphen (`0.9.0-beta.1`) publish to the `next` dist-tag.
   - **github-release** (`ubuntu-latest`, `contents: write`) downloads all platform tarballs, generates a combined `SHA256SUMS.txt`, creates or edits release `v<version>` from `CHANGELOG.md`, and uploads all 3 tarballs plus `SHA256SUMS.txt`.
3. Once `Release` finishes with `success`, [`.github/workflows/readme-media.yml`](../.github/workflows/readme-media.yml) triggers asynchronously via `workflow_run` so flaky Chromium takes never block or redden a release.

> **Important:** Both `publish-native` and `publish` must remain on GitHub-hosted `ubuntu-latest` runners because npm OIDC trusted publishing rejects self-hosted runners.

> **macOS signing status:** macOS binaries built in CI and by `scripts/build-macos-release.mjs` are currently **ad-hoc signed** (`codesign --force --sign -`) without Developer ID, Hardened Runtime, or notarization. This works for npm installs; GitHub Release macOS tarballs downloaded in a browser may be blocked by Gatekeeper unless installed via npm or explicitly allowed.

### Emergency / local fallbacks

- **Local macOS build fallback:** if `macos-26` runners are degraded or unavailable, build locally on Apple Silicon with `bun run build:macos-release <version>` (uploads `native-darwin-*.tar.gz` and `native-darwin-SHA256SUMS.txt` to the draft `v<version>` release), then dispatch `.github/workflows/release.yml` with `use_draft_macos=true`. A separate `fetch-draft-macos` job isolates `contents: write` away from `publish-native`.
- **Windows-only emergency release:** dispatch `.github/workflows/release.yml` with `skip_macos=true`. Note that this publishes a version whose `optionalDependencies` include only `win32-x64` (macOS falls back to Skia); ship a follow-up patch version to restore macOS packages.

The demo-video skill's own `VERSION` is separate from screenplay's, because setup stamps it on the toolkit it copies; bump it, with an entry in `skills/demo-video/CHANGELOG.md`, when the skill changes.

A failed job can be re-run from the Actions tab.

## One-time setup

### 1. Create the `@screenplay-video` npm organization

The prebuilt unified Blood `screenplay-engine` binaries ship as three optional platform packages under the `@screenplay-video` scope:

- `@screenplay-video/native-darwin-arm64` (`bin/screenplay-engine`)
- `@screenplay-video/native-darwin-x64` (`bin/screenplay-engine`)
- `@screenplay-video/native-win32-x64` (`bin/screenplay-engine.exe`)

On npmjs.com:

1. Click your profile avatar (top right) → **Add Organization**.
2. Enter **`screenplay-video`** as the org name and choose **Unlimited public packages** (free).
3. Because npm only lets you configure Trusted Publishing on a package that exists, publish the initial placeholder (`0.0.1`) or first release of each of the three `@screenplay-video/native-*` packages once (`npm login` + `npm publish --access public`), or add Trusted Publishing to each package right after its first manual publish.

### 2. Add Trusted Publishing for each package

On npmjs.com, open **Settings** → **Trusted publishing** for `screenplay-video` and each of the three `@screenplay-video/native-*` packages, and add a GitHub Actions publisher:

| Field                | Value                |
| -------------------- | -------------------- |
| Organization or user | `kevmok`             |
| Repository           | `screenplay`         |
| Workflow filename    | `release.yml`        |
| Environment name     | leave empty          |
| Allowed actions      | tick **npm publish** |

npm checks none of this until a publish: a typo shows up as an `ENEEDAUTH` error in the publish job. The fields are case-sensitive. A new trusted publisher that has not published within 2 days expires, so add it shortly before the first release that uses it.

Once a release has published this way, set **Publishing access** to "Require two-factor authentication and disallow tokens". Trusted publishing keeps working, and no token can publish.

To approve each version yourself instead, leave **npm publish** unticked, so the publisher may only stage, and set the repository variable `NPM_PUBLISH_MODE` to `stage` (Settings, Secrets and variables, Actions, Variables). The workflow then runs `npm stage publish`, and the version stays private until you approve it on npmjs.com or with `npm stage approve`, with your passkey.

On GitHub, under **Settings**, **Actions**, **General**, **Workflow permissions**, tick "Allow GitHub Actions to create and approve pull requests", so the README media workflow can open its pull request. The default token can stay read-only: each job asks for what it needs.

To make `readme-media` PRs trigger CI automatically without manually closing and reopening them, add a repository secret `README_MEDIA_TOKEN` (a GitHub App token or fine-grained PAT scoped to this repository with `contents: write` and `pull-requests: write`). Without it, the workflow falls back gracefully to `GITHUB_TOKEN`.

## The README's media

[`.github/workflows/readme-media.yml`](../.github/workflows/readme-media.yml) runs asynchronously after each successful Release (`workflow_run`), and by hand from the Actions tab (or `gh workflow run readme-media.yml`). It runs `scripts/record-examples.mjs` on Linux: it serves the demo app, records every scenario in `examples/`, and renders each take into the files in `docs/media`. When a file changed, it pushes them to the `readme-media` branch and opens a pull request, or updates the one that is open. Every take differs a little from the last, so a run nearly always opens one: look at the GIFs in it before merging.

A take that fails fails the media run only — the Release workflow stays green. The run's **review** artifact has the summary, each take's `steps.jpg` (for a failed take, a dry run's sheet that ends on the failing step) and its logs. The summary is also on the run's page.

If `README_MEDIA_TOKEN` is not configured, the pull request is opened with `GITHUB_TOKEN`, and GitHub starts no workflows for it — close and reopen it to run CI.

The examples capture at 2x. Chromium on the Linux runner composites in software, but none of the examples scrolls, so a 2x take still arrives at about 60 fps. If an example starts to scroll and drops frames, run the workflow with a lower `dpr`, such as 1.5. The demo app's text is set in `system-ui`, so the workflow installs Inter and points `system-ui` at it; on macOS, where the committed media were recorded, it is San Francisco.

Locally, `bun run examples:record` does the same on your machine, writing to `docs/media`. `--only hero,restyle` records only those, `--media <dir>` writes the files elsewhere, and `--takes <dir>` moves the takes and the summary from `recordings/examples`.

To add an example, add its scenario to `examples/` and one line to `MEDIA` in `scripts/record-examples.mjs` naming the files it makes. An example with no line is recorded, to show it still works, and makes no file.
