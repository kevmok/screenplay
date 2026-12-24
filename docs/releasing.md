# Releasing

## Cut a release

On a clean, up to date `main`, run `bun run validate` first. CI and the release workflow skip the test files that launch Chromium or start the CLI (see [ci.md](ci.md)), so this is where they run before a release:

```bash
bun run validate
bun run release 0.3.1
git push --atomic origin main v0.3.1
```

`bun run release` sets package.json's version, renames CHANGELOG.md's `## Unreleased` to `## 0.3.1` under a fresh empty `## Unreleased`, commits that as "Release 0.3.1", and tags it `v0.3.1`. It refuses a dirty tree, a branch other than `main`, a tag that exists, a version not above the current one and an empty `## Unreleased`. It never pushes. To undo it before pushing: `git tag -d v0.3.1 && git reset --hard HEAD~1`.

The demo-video skill's own `VERSION` is separate from screenplay's, because setup stamps it on the toolkit it copies; bump it, with an entry in `skills/demo-video/CHANGELOG.md`, when the skill changes.

Pushing the tag runs [`.github/workflows/release.yml`](../.github/workflows/release.yml):

1. **validate** checks that the tag is `v` plus package.json's version and that CHANGELOG.md has a `## <version>` section, then runs `bun run validate:ci`, the checks CI runs.
2. **build-native** builds and tests `screenplay-native` in Rust on `macos-latest` (`darwin-arm64`) and `windows-latest` (`win32-x64`), cross-compiles `darwin-x64` (`x86_64-apple-darwin`, without running Intel tests) on `macos-latest`, and builds `screenplay-gpu` in Blood (`v0.0.21`, pinned by commit and archive SHA-256, with `--opt 3`) on `macos-latest` (`darwin-arm64`) as a non-blocking step. It ad-hoc signs the macOS binaries, smoke-tests the native host binaries (`screenplay-native` `hello` and `screenplay-gpu --version`, since GitHub's macOS VMs have no Metal GPU for `preview --smoke`), and stages the three `@screenplay-video/native-*` packages with `scripts/native-packages.mjs` — keeping the 4-package layout by bundling `bin/screenplay-gpu` alongside `bin/screenplay-native` inside `@screenplay-video/native-darwin-arm64`.
3. **publish-native** restores `0755` executable permissions on both `bin/screenplay-native` and optional `bin/screenplay-gpu` after artifact download, verifies the packed tarball modes, and publishes `@screenplay-video/native-darwin-arm64`, `@screenplay-video/native-darwin-x64`, and `@screenplay-video/native-win32-x64` to npm with trusted publishing (`--access public`).
4. **publish** injects those three packages into `package.json`'s `optionalDependencies` pinned to the exact release version and runs `npm publish` with npm's [trusted publishing](https://docs.npmjs.com/trusted-publishers): npm takes the run's OIDC token in place of an npm token, so no token is stored in the repository and no passkey prompt comes up, and the package gets a provenance statement. A version with a hyphen, such as `0.4.0-beta.1`, goes to the `next` dist-tag. A version already on npm is skipped, so the run can be retried.
5. **github-release** makes the GitHub release, named after the version, with the CHANGELOG section as its notes.
6. **readme-media** records the README's media again (see below).

A failed job can be re-run from the Actions tab. To publish by hand instead, `npm publish` from your own terminal still works.

## One-time setup

### 1. Create the `@screenplay-video` npm organization

The prebuilt `screenplay-native` binaries (plus `screenplay-gpu` on Apple Silicon) ship as three optional platform packages under the `@screenplay-video` scope:

- `@screenplay-video/native-darwin-arm64` (`bin/screenplay-native` and `bin/screenplay-gpu`)
- `@screenplay-video/native-darwin-x64` (`bin/screenplay-native`)
- `@screenplay-video/native-win32-x64` (`bin/screenplay-native.exe`)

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
