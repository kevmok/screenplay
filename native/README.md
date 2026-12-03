# Native Windows spike

`screenplay-native` is a Rust JSON-lines child process. [PROTOCOL.md](PROTOCOL.md) is the shared wire contract; [WINDOWS-RESULTS.md](WINDOWS-RESULTS.md) records measured behavior and unmeasured routes. The macOS module is a mergeable `not_implemented` stub.

## Build on Thor

Rust 1.100.1 GNU is installed at `%USERPROFILE%\.cargo\bin`. Extract the portable `llvm-mingw-20261202-ucrt-x86_64.zip` release from <https://github.com/mstorsjo/llvm-mingw/releases/tag/20261202> under `%USERPROFILE%\tools`. Archive SHA256: `89853ceeae5863c9e69b13576d0da910b586aff5b250a3a4c2951cd71b497158`.

From the repository root in PowerShell:

```powershell
& .\native\build.ps1 build
& .\native\build.ps1 test
& .\native\build.ps1 clippy
& .\native\harness\build.ps1
& "$env:USERPROFILE\.bun\bin\bun.exe" run build
& 'C:\Program Files\nodejs\node.exe' .\native\harness\demo.mjs
```

The executable is `native\target\debug\screenplay-native.exe`. The wrapper points cargo at LLVM clang, adds dlltool lookup only to its own process PATH, and uses Rust's bundled GNU runtime archives through `-C link-self-contained=yes`. No installation needs admin or changes the system/user PATH. The helper imports only Windows system DLLs. Build with the lockfile; see [LICENSES.md](LICENSES.md).

## Harness

`harness/build.ps1` uses the installed .NET Framework compiler to build the monitor/fixture under `%USERPROFILE%\screenplay-native-test\native-spike`. The fixture has text, button, checkbox, trackbar, classic menu, animated panel, and list controls. Its trackbar explicitly implements UIA RangeValue; the stock Framework trackbar did not expose that pattern.

`demo.mjs [artifact-root] [empty-take-directory]` starts the native 200 Hz monitor before creating windows or starting the helper, drives four semantic actions, validates RecordingManifest, and writes frames/events. Mouse and key manifest entries are renderer overlays; no hardware input is sent. Render the printed take path:

```powershell
& 'C:\Program Files\nodejs\node.exe' .\dist\cli.js render '<take path>'
```

`measure.mjs [artifact-root]` measures all nine verbs on the fixture, then captures for a five-second wait. `--contracts` checks protocol refusals and reference lifetime. `--inspect` discovers the fixture without mutations. `--capture-only` skips action tests. Each run creates its own logs and samples, and appends progress to `results.md` after each step. The harness closes only its own children. Fixture/cover windows are shown at HWND_BOTTOM with SWP_NOACTIVATE; no activation, real input, or focus-restoring calls exist.

Character Map's delayed hidden launch failed the z-order monitor and was removed. The harness refuses `--charmap`. `launch` always returns `no_background_launch`; it has no generic executable whitelist. Menu expansion and AutoSetFocus-on were not attempted because they can expose popups or focus on the owner's desktop. ValuePattern writes remain disabled; native Edit/RichEdit text messages and TextPattern selection are implemented. Other providers still require app-specific measurement before claiming safe background behavior.

## Capture and verification limits

WGC uses CreateForWindow, no picker/consent/access request, and refuses to start if cursor/border suppression fails. JPEG output must go into an empty directory. Presentation timestamps come from WGC's QPC time base, calibrated to epoch ms. Frame files and capture-stats.json are written by the helper. `dropped` counts size-mismatch frames discarded by this implementation; WGC does not expose every internal compositor/frame-pool drop. Resizing during capture is unsupported. An undelivered minimized-window capture can stop with an empty index.

Action `ms` includes tree readback, so it is larger than native-call latency. Invoke is verified through a changed UIA subtree, and exact value/selection/scroll evidence is included where available. Arbitrary provider effects and asynchronous unrelated app changes need application-specific verification before production use. The helper compares foreground/focus/pointer/last-input at action boundaries; the external harness adds high-rate sampling and popup z-order coverage. UIA focused-element runtime IDs are event-updated between samples; native focused HWNDs are sampled directly. Sampling cannot rule out transients shorter than a sampling gap.
