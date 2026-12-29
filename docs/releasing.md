# Releasing

## Cut a release

On a clean, up to date `main` on Apple Silicon macOS, run `bun run validate` first. CI and the release workflow skip the test files that launch Chromium or start the CLI (see [ci.md](ci.md)), and macOS binaries are built locally so releases never block on GitHub's macOS runner pool:

```bash
bun run validate
bun run release 0.8.1
bun run build:macos-release 0.8.1
git push --atomic origin main v0.8.1
```

1. `bun run release <version>` bumps `package.json`, `blood-render/blood_native/package.blood`, `blood-render/blood_native/src/main.blood`, `blood-render/screenplay_gpu/package.blood`, and `blood-render/screenplay_gpu/src/main.blood`, renames `CHANGELOG.md`'s `## Unreleased` to `## <version>` under a fresh empty `## Unreleased`, commits `"Release <version>"`, and creates the annotated tag `v<version>`. It never pushes. To undo before pushing: `git tag -d v<version> && git reset --hard HEAD~1`.
2. `bun run build:macos-release <version>` runs locally on Apple Silicon macOS:
   - Tests, checks, and lints the full Blood workspace (`blood test && blood check && blood lint`).
   - Builds the unified Blood `screenplay-engine` binary (`screenplay_gpu.main`, `--opt 3`) for `darwin-arm64` and cross-compiles `darwin-x64` (`--target x86_64-apple-darwin`) — both include native Accessibility/ScreenCaptureKit automation plus Metal GPU rendering and preview.
   - Ad-hoc signs both macOS binaries, verifies their architectures (`arm64` / `x86_64`), and smoke-tests `screenplay-engine --version`, `screenplay-engine native` (`hello`), and `screenplay-engine preview --smoke`.
   - Stages `@screenplay-video/native-darwin-arm64` and `@screenplay-video/native-darwin-x64` (each carrying `bin/screenplay-engine` plus Blood's third-party notices), packs `native-darwin-arm64.tar.gz`, `native-darwin-x64.tar.gz`, and `native-darwin-SHA256SUMS.txt`, and uploads them to the draft GitHub Release `v<version>`.
3. Pushing `main` and `v<version>` runs [`.github/workflows/release.yml`](../.github/workflows/release.yml) on Linux and Windows only (no GitHub macOS runner):
   - **validate** (`ubuntu-latest`) checks the tag against `package.json` and `CHANGELOG.md`, then runs `bun run validate:ci`.
   - **build-native** (`windows-latest`) sets up Blood `v0.0.25` + MSVC/Clang, tests, checks, lints, builds `blood_native.main` into `screenplay-engine.exe`, smoke-tests it, and stages `@screenplay-video/native-win32-x64`.
   - **publish-native** (`ubuntu-latest`) downloads the Windows artifact plus the locally built `native-darwin-*.tar.gz` and `native-darwin-SHA256SUMS.txt` from the draft `v<version>` GitHub Release, verifies every SHA-256 checksum and package version, restores `0755` executable modes, and publishes all three `@screenplay-video/native-*` packages to npm via OIDC Trusted Publishing (`--access public`).
   - **publish** (`ubuntu-latest`) wires all published platform packages into `package.json`'s `optionalDependencies` pinned to the exact release version and runs `npm publish` with npm [trusted publishing](https://docs.npmjs.com/trusted-publishers) and provenance. Versions with a hyphen (`0.9.0-beta.1`) publish to the `next` dist-tag. Versions already on npm are skipped so failed runs can be retried.
   - **github-release** (`ubuntu-latest`) edits the draft release `v<version>` with the `CHANGELOG.md` release notes and publishes it (`--draft=false`).
   - **readme-media** (`ubuntu-latest`) records the README examples again and opens or updates the `readme-media` PR if any media changed.

The demo-video skill's own `VERSION` is separate from screenplay's, because setup stamps it on the toolkit it copies; bump it, with an entry in `skills/demo-video/CHANGELOG.md`, when the skill changes.

A failed job can be re-run from the Actions tab. If you ever need an emergency release without a Mac on hand, dispatch `.github/workflows/release.yml` manually with `skip_macos=true` to ship Windows + Skia fallback only.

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

## The README's media

[`.github/workflows/readme-media.yml`](../.github/workflows/readme-media.yml) runs after each release, and by hand from the Actions tab (or `gh workflow run readme-media.yml`). It runs `scripts/record-examples.mjs` on Linux: it serves the demo app, records every scenario in `examples/`, and renders each take into the files in `docs/media`. When a file changed, it pushes them to the `readme-media` branch and opens a pull request, or updates the one that is open. Every take differs a little from the last, so a run nearly always opens one: look at the GIFs in it before merging.

A take that fails fails the run, and nothing is pushed. The run's **review** artifact has the summary, each take's `steps.jpg` (for a failed take, a dry run's sheet that ends on the failing step) and its logs. The summary is also on the run's page.

The pull request is opened with the workflow's own token, and GitHub starts no workflows for that, so CI does not run on it. Close and reopen it to run CI.

The examples capture at 2x. Chromium on the Linux runner composites in software, but none of the examples scrolls, so a 2x take still arrives at about 60 fps. If an example starts to scroll and drops frames, run the workflow with a lower `dpr`, such as 1.5. The demo app's text is set in `system-ui`, so the workflow installs Inter and points `system-ui` at it; on macOS, where the committed media were recorded, it is San Francisco.

Locally, `bun run examples:record` does the same on your machine, writing to `docs/media`. `--only hero,restyle` records only those, `--media <dir>` writes the files elsewhere, and `--takes <dir>` moves the takes and the summary from `recordings/examples`.

To add an example, add its scenario to `examples/` and one line to `MEDIA` in `scripts/record-examples.mjs` naming the files it makes. An example with no line is recorded, to show it still works, and makes no file.
