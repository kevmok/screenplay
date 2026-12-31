# CI

`.github/workflows/ci.yml` runs the format check, lint, typecheck, unit tests that need no browser, and build (`bun run validate:ci`) on Linux (`ubuntu-latest`) for every pull request, push to `main`, and manual run.

On pushes to `main`, manual runs, and pull requests touching native/engine paths (`blood-render/**`, `.github/actions/setup-blood*`, `scripts/verify-windows-engine.mjs`, `scripts/native-packages.mjs`, `scripts/build-macos-release.mjs`, or `.github/workflows/ci.yml`), CI also runs:

- **`engine-windows` (`windows-latest`)**: sets up Blood `v0.0.25`, MSVC, and Clang 16+/lld-link via `.github/actions/setup-blood-windows`, runs a fail-fast C23 syntax check (`-fsyntax-only`), runs `blood test/check/lint/build`, executes the Windows C23 bridge unit tests, and verifies PE imports and the live UIA/WGC `MonitorFixture.exe`.
- **`engine-macos` (`macos-26`)**: sets up Xcode 26 SDK, `MACOSX_DEPLOYMENT_TARGET=15.0`, and pinned Blood `v0.0.25` via `.github/actions/setup-blood-macos`, runs `blood test/check/lint`, builds `darwin-arm64` and cross-compiled `darwin-x64`, ad-hoc signs and verifies both binaries, and smoke-tests `arm64` (plus `x86_64` via Rosetta when available).

## Which tests run where

**A test file that launches Chromium or starts the CLI is named `*.e2e.test.ts`.** Those files run only on your machine. CI runs the rest, installs no browser and does not need `dist/`.

|                       | runs                                                    | where                                  |
| --------------------- | ------------------------------------------------------- | -------------------------------------- |
| `bun run validate`    | format check, lint, typecheck, build, every test file   | your machine                           |
| `bun run validate:ci` | format check, lint, typecheck, `bun run test:ci`, build | CI, the release workflow, your machine |
| `bun run test:ci`     | every test file but `*.e2e.test.ts`, with no browser    |                                        |

`bun run test:ci` points `PLAYWRIGHT_BROWSERS_PATH` at `/dev/null/no-browser`, a path that can never exist, and clears `SCREENPLAY_CHROMIUM_PATH`, so on your machine too it has no browser and cannot download one. A file that breaks the rule fails there, and `scripts/ci-e2e-rule.mjs`, a vitest reporter, says which rule it broke instead of leaving you with Playwright's advice to install a browser.

So CI never starts a browser or the CLI: **run `bun run validate` and see it pass before anything merges into `main`**, and before a release ([releasing.md](releasing.md)). A merge that CI passed has not run the e2e files.

The e2e files are the slow ones: one takes 2 s to 74 s on a CI runner, against well under 1 s for most of the others, and side by side on the runners' 3 or 4 slow cores they starved each other past the 5 s test timeout. The files that stay in CI need no browser: the render and voiceover tests run ffmpeg, which `ffmpeg-static` installs with the dependencies, and the native tests draw with `@napi-rs/canvas`, whose binary differs between Linux and macOS.

## Electron

The Electron tests (`test/electron.e2e.test.ts`) run a fixture app on the `electron` devDependency, pinned to an exact version. Its package has no install script: it downloads the binary the first time something requires `electron`, so CI's install fetches nothing, and the unit tests never require it. On your machine the first `bun run test` downloads it once (about 100 MB, cached in Electron's own cache folder); `node node_modules/electron/install.js` does it ahead of time. On macOS, when the round-3 watchdog is at `SCREENPLAY_WINDOW_MONITOR` (or `~/screenplay-native-test/round3-electron-hidden/monitor`), the tests also check from outside that no window of the app ever reached the screen.

On Windows, compile the watchdog once, then run the Electron tests with its path set:

```powershell
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /r:System.Web.Extensions.dll /out:monitor.exe test/fixtures/electron/monitor-windows.cs
$env:SCREENPLAY_WINDOW_MONITOR = (Resolve-Path monitor.exe).Path
$env:SCREENPLAY_MONITOR_LOG_DIR = Join-Path $env:TEMP "screenplay-electron-watch"
bunx vitest run test/electron.e2e.test.ts
```

The monitor samples the app's process tree, visible non-cloaked windows, foreground pid and new console windows at a target of 200 Hz. It kills only the tracked app tree on a violation. The test preload attaches at spawn, waits for monitor readiness while Electron is paused, and also covers CLI session/export launches. A violation prevents further launches using that evidence folder; keep the folder when investigating, and use a fresh one after a tested fix. JSON-lines logs include creation times and process names, never other windows' titles. `monitor.exe --self-test` checks identity bookkeeping without launching an app; `--proof` briefly shows a 12-pixel no-activate tool window at the bottom of the z-order to prove detection. Do not run the proof without permission to show that test window.

## Side by side

CI's test files run side by side with vitest's default workers (3 on the Linux runner, 2 on macOS). `bun run test:ci` runs the `unit` project; `bun run test` runs it and `e2e`.

code-mode's tests give a script a budget of 0.3 s to 2.5 s of wall-clock time and check where the script was when it ran out. The budget used to start as the script's thread was spawned, and from source that thread boots tsx before the script runs, so on a busy machine the start ate a short budget and the run called a sleeping script "a loop that never ends?". code-mode then ran alone, after the other files. Measured in a CI-like container (Node 22.19), each setup alternated run by run with all files one at a time, so the busy host slowed both alike:

|                                             | passed | median | one at a time, same window |
| ------------------------------------------- | -----: | -----: | -------------------------: |
| 4 CPUs, all side by side (3 workers)        | 4 of 6 | 23.9 s |             6 of 6, 44.4 s |
| 4 CPUs, side by side, code-mode alone after | 6 of 6 | 26.8 s |             6 of 6, 35.4 s |
| 3 CPUs, all side by side (2 workers)        | 6 of 9 | 19.5 s |          not run alongside |
| 3 CPUs, side by side, code-mode alone after | 6 of 6 | 47.1 s |             5 of 6, 61.0 s |

All side by side, code-mode failed "out of budget in a sleep, or waiting on a promise, says so" and "a step that answers after the run reported is left out of the reply", and when the host stalled, render, code-mode and structured-look tests ran past the 5 s test timeout while the run one at a time just before slowed as much and passed.

The budget now starts when the script does, and code-mode runs beside the others. In the 4-CPU container, with 8 busy loops running beside the 28 files, `bun run test:ci` passed 6 of 6 (36 to 45 s). With the old budget it passed 1 of 6, failing "out of budget in a sleep" in the other 5. Without the busy loops both passed 6 of 6, in 12 to 14 s.

## macOS runners and constraints

CI and releases build macOS on GitHub-hosted `macos-26` arm64 runners (3-core M1, 7 GB RAM, 14 GB disk) with an Apple paravirtual Metal device, pinned Xcode 26 SDK (when present under `/Applications`), and `MACOSX_DEPLOYMENT_TARGET=15.0`.

Historically, releases relied on local Apple Silicon builds because hosted macOS runner pools experienced long queue times (over 22 minutes on `v0.8.0`) and paravirtual Metal runners have tighter memory/disk headroom and potential pipeline caveats (`actions/runner-images#15600`). Because of that:

- `.github/actions/setup-blood-macos` caches only the Blood `v0.0.25` toolchain and `blood-render/.blood/pkgs` (~13 MB), not `blood-render/.blood/store-main` (~954 MB locally).
- `bun run build:macos-release <version>` remains available as a local/emergency fallback (consumed via `workflow_dispatch` with `use_draft_macos=true`).
- Both CI and local builds currently **ad-hoc sign** macOS binaries (`codesign --force --sign -`) without Developer ID notarization (see [releasing.md](releasing.md)).

## Setup and caches

All composite setup actions (`.github/actions/setup`, `.github/actions/setup-blood-windows`, `.github/actions/setup-blood-macos`) use `actions/cache/restore` on all refs and `actions/cache/save` **only when `github.ref == 'refs/heads/main'`**. This prevents PRs and release tags from duplicating large `node_modules` (~233 MB) and Playwright Chromium (~293 MB) entries across refs against GitHub's 10 GB per-repository cache limit.

- **Node & dependencies** (`.github/actions/setup`): restores Node 22.19 into the tool cache before `actions/setup-node`, then restores `node_modules` keyed on OS, arch, Node/Bun versions, and `bun.lock`. On a hit, `bun install --frozen-lockfile --ignore-scripts` verifies lockfile parity without reinstalling.
- **Blood toolchains & packages**: pinned to `0.0.25` with verified SHA-256 checksums on both Windows (`setup-blood-windows`) and macOS (`setup-blood-macos`). On Windows, Clang ≥ 16 is verified and the LLVM fallback directory (`C:\blood-ci-tools\llvm-21.1.8`) is cached if downloaded. Both platforms cache `blood-render/.blood/pkgs` keyed on `blood-render/package.lock`.
- **Line endings**: `.gitattributes` enforces canonical LF line endings across platforms (with explicit binary rules for media/archives/executables), replacing workflow-level `git config --global core.autocrlf` overrides.

Each job has a `timeout-minutes` budget so a stalled download or compiler hang fails fast:

| Job              | Runner           | Timeout |
| ---------------- | ---------------- | ------: |
| `validate`       | `ubuntu-latest`  |   4 min |
| `changes`        | `ubuntu-latest`  |   2 min |
| `engine-windows` | `windows-latest` |  20 min |
| `engine-macos`   | `macos-26`       |  20 min |

In `.github/workflows/release.yml`, `validate` runs with a 5-minute timeout, `build-native` and `build-macos` with 25 minutes each, `publish-native` with 15 minutes, `publish` with 10 minutes, and `github-release` with 5 minutes.

## Where the time goes

`node scripts/ci-audit.mjs [count]` splits each job of the last runs into **waiting** (from the job being queued to a runner picking it up), **setup** (the runner's own preparation, checkout, `.github/actions/setup`), **running** (the checks) and **post** (cache saves and cleanup). The last column is the time from the run being created to that job ending, which is what a pull request waits for.

These are the runs before this pipeline, when each OS's `validate` job installed Chromium and ran `bun run validate`, every test file included:

| run         | commit  | job                      | result    | waiting | setup | running | post |    job | run start to job end |
| ----------- | ------- | ------------------------ | --------- | ------: | ----: | ------: | ---: | -----: | -------------------: |
| 46900478292 | 018d7b2 | validate (ubuntu-latest) | success   |      2s |   39s |   6m36s |   1s |  7m20s |                7m23s |
| 46900478292 | 018d7b2 | validate (macos-latest)  | success   |      2s |   30s |   7m44s |   6s |  8m25s |                8m28s |
| 46898264193 | 70fbb07 | validate (macos-latest)  | success   |      3s |   43s |   8m35s |  27s |  9m49s |                9m53s |
| 46898264193 | 70fbb07 | validate (ubuntu-latest) | success   |      4s | 2m46s |   5m13s |  10s |  8m12s |                8m17s |
| 46852639517 | 9da7b04 | validate (macos-latest)  | success   |   5m04s |   40s |   8m18s |  26s |  9m27s |               14m32s |
| 46852639517 | 9da7b04 | validate (ubuntu-latest) | success   |      2s |   30s |   6m29s |   1s |  7m04s |                7m07s |
| 46841551693 | b783161 | validate (macos-latest)  | failure   |   5m12s |   42s |   9m28s |   6s | 10m19s |               15m31s |
| 46841551693 | b783161 | validate (ubuntu-latest) | failure   |      2s |   28s |   3m54s |   0s |  4m25s |                4m27s |
| 46839135599 | 588d909 | validate (ubuntu-latest) | success   |      2s |   36s |   3m12s |  12s |  4m04s |                4m08s |
| 46839135599 | 588d909 | validate (macos-latest)  | failure   |      3s | 6m44s |   6m17s |  13s | 13m19s |               13m24s |
| 46837842803 | a7aed0b | validate (ubuntu-latest) | failure   |      2s |   34s |   3m26s |   0s |  4m04s |                4m07s |
| 46837842803 | a7aed0b | validate (macos-latest)  | cancelled |         |       |         |      |        |                      |

Before 9da7b04, Linux ran test files side by side (and so did macOS before b783161), and a different file timed out each run. 9da7b04 and 70fbb07 run them one at a time on both. In those runs:

- **Running is the biggest bucket the workflow controls.** On Linux, vitest took 384 s of the 389 s step: 49 files, one at a time. Lint took 1.1 s, typecheck 1.0 s and build 3.1 s. On macOS, vitest took 491 s.
- **macOS waited 5 minutes for a runner** in two of four runs. No other job of the account was running then, so that is GitHub's queue for macOS runners, not this repository's concurrency.
- **Setup took 28 s on Linux**: Node 22.19 download 4.3 s, Bun 1.2 s, Bun's package cache 3.1 s, `bun install` with the `prepare` build 4.0 s, Chromium cache 3.2 s, and Chromium's system libraries 10.4 s (`apt-get update`, then nine font packages). On macOS a cold Bun cache once stalled `bun install` on the npm registry for 6 minutes.
- **Every cache belonged to the pull request.** Nothing had run on `main`, so all six cache entries were scoped to `refs/pull/10/merge`, and a new pull request starts with none of them. 70fbb07, the first run of pull request #11, found no cache: installing Chromium with its system libraries took 153 s of its 2m46s Linux setup.

## What a run should take now

Estimated from run 46852639517's steps and the container's measurements before this pipeline ran, with its first run, 46909831481 (pull request #12, no cache at all), in the last row (`node scripts/ci-audit.mjs`):

|                           |                                     Linux |                                               macOS |
| ------------------------- | ----------------------------------------: | --------------------------------------------------: |
| waiting for a runner      |                                  2 to 4 s | 3 s, or 5 minutes when GitHub's macOS queue is long |
| setup, caches warm        |                                 about 9 s |                                          about 15 s |
| lint, typecheck, build    |                                     5.2 s |                                               6.3 s |
| tests                     |                                30 to 40 s |                                          40 to 51 s |
| job                       |                                45 to 55 s |                                          62 to 73 s |
| before (9da7b04, 70fbb07) |                              7m04s, 8m12s |                                        9m27s, 9m49s |
| measured (a9977e5)        | 1m06s: setup 16 s, checks 35 s, post 12 s |                         1m15s, after 10m05s waiting |

The tests are a range because they are estimates two ways. One at a time they took 52.5 s on Linux and 66.5 s on macOS in run 46852639517; side by side with code-mode alone took 0.76 and 0.77 of that in the container, which gives the upper ends. The container is arm64, where render runs slower than on the x64 runner, so the lower ends come from the slowest files instead: render (16 s) beside the rest, then code-mode (12 s) alone. They were made while code-mode ran alone after the rest; it now runs beside them.
