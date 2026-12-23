# screenplay-native

The native helper for recording desktop apps (step 2 of `docs/plans/native-apps.md`, a spike). screenplay will start it as a child process and talk to it over JSON lines on stdin and stdout, as [PROTOCOL.md](PROTOCOL.md) describes. It sees and acts on one app window through the OS accessibility API (AX on macOS, UI Automation on Windows), and records that window into a take folder in screenplay's own frame format (ScreenCaptureKit on macOS, Windows.Graphics.Capture on Windows), so the unchanged compositor renders it.

It never moves the real pointer, posts HID events, activates an app or raises a window. A verb with no route that passes that rule fails with `no_safe_route` instead of falling back to real input.

One crate builds for both OSes: the protocol, the command loop and the frame writer are shared, and each OS has its own backend behind the same `Backend` trait. The macOS half was written and measured on a Mac, the Windows half on a Windows 11 PC.

## Build

The crate is not part of the root npm build or `bun run validate`, so pull-request CI stays fast on Linux with no Rust. On pushes to `main` and manual runs, `.github/workflows/ci.yml` runs `cargo test --release --locked` and `cargo build --release --locked` on `macos-latest` and `windows-latest`; releases build and publish all three platform packages in `.github/workflows/release.yml`. Both OSes build from the same `Cargo.lock`, with `unicode-ident` held at 1.0.0 for its licence ([LICENSES.md](LICENSES.md)).

### macOS

```sh
# Once: Rust for this user only, no shell profile edits
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --no-modify-path

cd native
~/.cargo/bin/cargo build --release   # target/release/screenplay-native
~/.cargo/bin/cargo test --release    # protocol parsing and serialization, text splicing
```

The `screencapturekit` crate builds a small Swift bridge with SwiftPM, so the Command Line Tools are enough; `build.rs` adds their Swift library folder to the link path, which the crate otherwise looks for in a full Xcode.

macOS needs two grants, Accessibility and Screen Recording, for whichever app started the helper (a terminal, T3 Code, VS Code). `hello` reports both with the preflight calls, which never show a prompt.

```sh
printf '{"id":1,"cmd":"hello"}\n' | target/release/screenplay-native
```

### Windows

The build uses Rust's GNU target, `x86_64-pc-windows-gnu`, with a portable LLVM MinGW toolchain, so it needs no Visual Studio, admin rights or PATH change. Install Rust for the user (`rustup`, GNU host) into `%USERPROFILE%\.cargo\bin`, and extract the portable `llvm-mingw-20261202-ucrt-x86_64.zip` release from <https://github.com/mstorsjo/llvm-mingw/releases/tag/20261202> under `%USERPROFILE%\tools` (archive SHA256 `89853ceeae5863c9e69b13576d0da910b586aff5b250a3a4c2951cd71b497158`). Then, from the repository root in PowerShell:

```powershell
& .\native\build.ps1 build    # native\target\debug\screenplay-native.exe
& .\native\build.ps1 test     # protocol, frame naming, role mapping
'{"id":1,"cmd":"hello"}' | & .\native\target\debug\screenplay-native.exe
```

`build.ps1` takes `build`, `test`, `check`, `clippy` or `fmt`, and always builds with `--locked`. It points cargo at the toolchain's clang as the linker, adds the toolchain to its own process's PATH only (for `dlltool`), and links Rust's bundled GNU runtime archives with `-C link-self-contained=yes`. The helper imports only Windows system DLLs. Windows needs no grant: UI Automation and window capture work for any app at the helper's integrity level.

To check the Windows half from a Mac: `~/.cargo/bin/rustup target add x86_64-pc-windows-gnu`, then `~/.cargo/bin/cargo check --release --target x86_64-pc-windows-gnu` in `native/`. Linking, and so `cargo test`, needs the MinGW `dlltool`, which a Mac doesn't have.

## Layout

- `screenplay-native/src/protocol.rs`: requests parsed into typed commands, replies and errors serialized, and the ref table. Shared by both OSes, with the unit tests.
- `screenplay-native/src/frames.rs`: frame names, the write-then-rename, and `captureStop`'s index and stats, for both captures.
- `screenplay-native/src/main.rs`: the command loop and the `Backend` trait each OS implements.
- `screenplay-native/src/macos/`: `ax.rs` (one multi-attribute read per element, the tree walk, ARIA-style roles), `act.rs` (the verbs and their read-back), `menu.rs` (every menu route, by name), `capture.rs` (ScreenCaptureKit and ImageIO), `screen.rs` (apps, windows, displays, lock state), `cua.rs` (Cua Driver over MCP, for a route only Cua has).
- `screenplay-native/src/windows/`: `mod.rs` (UIA inventory, targets, the verbs and their read-back, the role mapping), `win32.rs` (window listing and geometry, Edit control and classic menu messages, the disturbance guard, lock state), `capture.rs` (Windows.Graphics.Capture and the JPEG encoder).
- `build.ps1`: the Windows build wrapper.
- `harness/`: the spike's measurements and demos.
  - `lib.ts`, `measure.ts`, `capture-check.ts`, `popups.ts`, `demo.ts`: the macOS harness, in TypeScript that Node runs directly (type stripping), with the repo's own dependencies. `lib.ts` drives the helper, the tools and Cua Driver; every process it starts is killed by pid at the end. `measure.ts`: the verb matrix against Cua. `capture-check.ts`: frame rate and latency. `popups.ts`: sheets, popovers and menus in each capture filter. `demo.ts`: a scripted take, rendered.
  - `harness/macos/`: Swift test tools, built by `harness/macos/build.sh` into `harness/build/`: the no-interruption `monitor`, the `standin` window, the `ScreenplayFixture` app, and `axplace` to move a test window.
  - `harness/windows/`: the Windows harness, plain `.mjs` for Node. `client.mjs` drives the helper and reads the monitor's samples; `measure.mjs` is the verb matrix and protocol checks; `demo.mjs` a scripted take. `MonitorFixture.cs` is the 200 Hz no-interruption monitor and the fixture window in one .NET Framework program, built by `harness/windows/build.ps1`.

## Run the spike on macOS

```sh
native/harness/macos/build.sh
cd native && ~/.cargo/bin/cargo build --release && cd ..
bun run build                                   # the compositor, for demo.ts's render
# Safe with the owner at the Mac: the fixture only, our routes, no menu opened on screen.
node native/harness/measure.ts --apps fixture --no-cua --closed-menus   # needs the screen unlocked
node native/harness/capture-check.ts --size 1280x800
node native/harness/popups.ts --no-menu
node native/harness/demo.ts                     # writes and renders native/harness/out/native-take
```

Results land in `native/harness/out/` (ignored by git). The test windows go to the bottom-right corner of the main display, behind a stand-in window of the harness's own.

Only run the defaults with the owner away. `measure.ts` without flags launches TextEdit and Calculator, which puts their windows over the owner's (see below), runs Cua Driver's routes, which activate the app, and tries the menu routes that open the menu on screen. `popups.ts` without `--no-menu` opens a pop-up button's menu, which takes keyboard focus while it's open.

## Run the spike on Windows

From the repository root in PowerShell, after building the helper:

```powershell
& .\native\harness\windows\build.ps1          # MonitorFixture.exe under %USERPROFILE%\screenplay-native-test\native-spike
& "$env:USERPROFILE\.bun\bin\bun.exe" run build  # the compositor, for demo.mjs's manifest check and the render
node .\native\harness\windows\measure.mjs --contracts   # protocol refusals and ref lifetime
node .\native\harness\windows\measure.mjs              # all nine verbs on the fixture, then a 5 s capture
node .\native\harness\windows\demo.mjs                 # a take: four steps under the monitor
node .\dist\cli.js render '<take path demo.mjs printed>'
```

`harness/windows/build.ps1` compiles the monitor and fixture with the .NET Framework compiler that ships with Windows. Both scripts take an artifact folder (default `%USERPROFILE%\screenplay-native-test\native-spike`, where the monitor is built), before or after any flags, and stop before starting anything on a flag they don't know; `demo.mjs` takes an empty take folder after it. `measure.mjs --inspect` only finds the fixture and inventories it, and `--capture-only` skips the verbs. Each run starts the monitor before any window or the helper, writes its samples and logs into its own folder, and appends progress to `results.md`. The fixture and its cover window are shown at the bottom of the z-order without activation, so they stay under the owner's windows; the harness sends no real input and closes only the processes it started. The fixture's trackbar implements UIA RangeValue itself, because the stock .NET Framework one doesn't, and its animated panel is double-buffered, so a capture never catches it half-drawn. Mouse and key events in the demo's manifest are drawn by the renderer; no input reaches the desktop.

## What the spike measured on macOS

On macOS 26.6.2, a 1800×1169 pt display at 2x, on 2026-12-03. The fixture is `harness/macos/fixture.swift`. Condition A has the stand-in window covering part of the fixture, and condition B has it covering all of it. Every trial ran under the monitor. A trial passes when the pointer doesn't move, the frontmost app doesn't change, the fixture's window never rises above the stand-in, nothing of the fixture's is drawn on screen above its window, accessibility focus never reaches the fixture, and the fixture never reports `AXFrontmost` or activation.

**Our routes, on the fixture** (`measure.ts --apps fixture --no-cua --closed-menus`). All 40 trials and the fixture's launch passed the monitor, in both conditions. Times are the helper's call, read-back included.

| Verb                                                   | Route                    | Worked                            | Time       |
| ------------------------------------------------------ | ------------------------ | --------------------------------- | ---------- |
| press                                                  | AXPress                  | yes                               | 144–148 ms |
| type                                                   | AXSelectedText           | yes                               | 22–25 ms   |
| type                                                   | AXValue                  | yes                               | 16–18 ms   |
| type                                                   | CGEventPostToPid         | yes                               | 27–46 ms   |
| selectAll                                              | AXSelectedTextRange      | yes                               | 16 ms      |
| setValue                                               | AXValue                  | yes                               | 16–23 ms   |
| increment, decrement                                   | AXIncrement, AXDecrement | yes                               | 15–20 ms   |
| setRange                                               | AXValue                  | yes                               | 10–17 ms   |
| scroll                                                 | AXScrollBar.AXValue      | yes, 300 pt per call              | 22–23 ms   |
| scroll                                                 | AXScrollToVisible        | no: the rows have no such action  |            |
| menu (menu bar)                                        | AXPress, AXPick          | yes                               | 18–32 ms   |
| menu (menu bar)                                        | AXMenuItemCmdChar        | no: no effect, gives up after 1 s |            |
| menu, an item the app disables while in the background | every route              | no: `menu_item_disabled`          |            |

Scroll first failed with "the contents fit": the helper measured the scrolled contents by the first element of `AXContents`, which in the fixture is one row, because accessibility skips the plain view that holds the rows. It now takes the union of every element there.

**Menu routes that open the menu** (first run, with Cua, and again in the owner-away run). `AXShowMenu` on a menu-bar item failed (-25200). `AXPress` on the menu-bar item worked, in 380–400 ms, but drew the menu on screen and moved accessibility focus to the fixture for about 0.4 s each time, so it is out.

**Cua Driver, on the fixture** (first run, `delivery_mode: "background"`; set_value from the owner-away run):

| Tool                                         | Worked                       | Time       | What the monitor saw                                                                                                |
| -------------------------------------------- | ---------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------- |
| click                                        | yes                          | 590–680 ms | the fixture activated itself (`AXApplicationActivated`) and reported `AXFrontmost`; the frontmost app didn't change |
| type_text                                    | yes                          | 390–400 ms | `AXFrontmost`                                                                                                       |
| hotkey cmd+a                                 | yes                          | 1.1 s      | a menu on screen, activation, accessibility focus on the fixture for 3 samples                                      |
| invoke_menu, enabled item                    | yes                          | 18–28 ms   | clean                                                                                                               |
| invoke_menu, item disabled in the background | yes                          | 1.1 s      | activates the fixture and opens the menu on screen                                                                  |
| click action AXIncrement                     | no: `tool_invocation_failed` |            |                                                                                                                     |
| scroll                                       | no change                    | 600 ms     |                                                                                                                     |
| set_value                                    | yes                          | 260–410 ms | clean (it takes no `delivery_mode`; it acts through accessibility only)                                             |

After a Cua click the fixture keeps reporting `AXFrontmost`, so in that run our own routes that came after it were marked as disturbing too. Run without Cua, they all pass.

**Capture** (`capture-check.ts --size 1280x800`, the `window` filter, 3 s per condition). 111 fps in both conditions, 0 dropped, 2560×1600 frames. From the fixture drawing a frame to the helper holding it: 10 ms median, 14 ms p95, 22 ms max. With the screen locked the same check gave about 53 fps.

**Sheets, popovers and menus in the capture** (`popups.ts --no-menu`). The sheet and the popover both show in all three filters (`window`, `app`, `windows`): the mean pixel change where they open was 13–14.5 for the sheet and 36–37 for the popover. Nothing disturbed the owner. Opening the sheet changes the fixture's own focused and main window, which the monitor reports. The monitor's frontmost and focus samplers had gaps of up to 272 ms in this run. The owner-away run (`popups.ts`, with the menu) gave the same for those two, and the pop-up button's menu shows in all three filters as well (mean change 24–26 where it opens). Opening that menu drew it on screen, gave the fixture accessibility focus and raised its window above the stand-in, as expected, so a recorded take can't open one while the owner is present.

**Background launch.** `NSWorkspace.openApplication` with `activates: false` (behind `SCREENPLAY_NATIVE_LAUNCH=nsworkspace`) started TextEdit without making it frontmost or giving it keyboard focus. Its window still opened above all of the owner's windows, under only the stand-in, and Cua's `launch_app` did the same with Calculator. So `launch` stays refused by default (`no_background_launch`). The first try also timed out waiting for the new pid: `NSWorkspace.runningApplications` only refreshes while the main run loop runs, and the helper's main thread waits on stdin. The helper now drains the run loop before it reads the running apps, which also lets `windows` find an app that started after the helper's first look.

**TextEdit and Calculator** (`measure.ts` defaults, with the owner away). TextEdit had an 8,391-character document, and Calculator was launched by Cua. Every trial of our routes on TextEdit passed the monitor in both conditions:

| App        | Verb      | Route               | Worked                                                                             | Time     |
| ---------- | --------- | ------------------- | ---------------------------------------------------------------------------------- | -------- |
| TextEdit   | scroll    | AXScrollBar.AXValue | yes, 200 pt per call                                                               | 27–75 ms |
| TextEdit   | type      | AXSelectedText      | yes                                                                                | 13–17 ms |
| TextEdit   | type      | AXValue             | yes                                                                                | 26–28 ms |
| TextEdit   | type      | CGEventPostToPid    | yes                                                                                | 31–47 ms |
| TextEdit   | selectAll | AXSelectedTextRange | yes                                                                                | 21–29 ms |
| TextEdit   | setValue  | AXValue             | yes                                                                                | 15–16 ms |
| TextEdit   | menu      | Edit > Select All   | no: TextEdit disables it while in the background (`AXPress` gave `no_effect` once) |          |
| Calculator | press     | AXPress on a digit  | yes, clean in A (B came after a Cua click, so `AXFrontmost` stuck)                 | 60–90 ms |

Cua on TextEdit: type_text (560–600 ms) and set_value (430–460 ms) worked and were clean, and scroll changed nothing. hotkey cmd+a and invoke_menu Edit > Select All both worked in about 1.1 s, but activated TextEdit and drew a menu on screen. Cua's click on Calculator worked in 510–540 ms and activated it. Calculator's menu trial wasn't measured, because the harness asked for View > Show Thousands Separators, which macOS 26's Calculator no longer has. It now asks for View > Show Thousands Separator, with 1234 on the display, and switches the separator back off after each trial; that hasn't run yet.

**The owner's typing during background actions** (a separate test, not in this repo, with the owner away). A text window of the test's own was frontmost and got 600 synthetic key presses at 15 a second, standing in for the owner typing, for 42 s. Meanwhile, every 1.5 s, an action ran on a background TextEdit: Cua's invoke_menu Edit > Select All, Cua's right_click on the text and then Escape, Cua's hotkey cmd+a, and our own `AXPress` on the closed Select All menu item, 7 of each. 583 of the 600 keys arrived, 8 ms after being sent (13 ms p95). Each of the 17 lost keys was sent during a Cua action: during 7 of the 7 hotkeys, 6 of the 7 invoke_menu calls and 4 of the 7 right-clicks. None was lost during our own menu press, or between actions. None of them reached TextEdit; its document was unchanged. So Cua's background mode can drop the owner's keystrokes on macOS. The test's own report put every loss next to our menu press, because it compared the keys' uptime clock with Python's process clock; the counts here come from realigning the two.

**The demo take** (`demo.ts`). The fixture is fully covered. Steps: press three times, type "Ada Lovelace" a key at a time, set the slider from 50 to 85, Actions > Reset Count, then scroll the list. It took 280 frames over 11.8 s with 340 events and 0 dropped, and the monitor passed. The unchanged compositor rendered it to 1920×1080 at 60 fps, 11.6 s, with the drawn cursor, the zoom and the menu label.

## What the spike measured on Windows

On Windows 11 at scale 1, with the owner's desktop live, every step under the 200 Hz monitor; [WINDOWS-RESULTS.md](WINDOWS-RESULTS.md) has the full report. These were measured with the Windows spike's own protocol, before the port to the shared one, which kept every route.

| Verb                           | Route                                         | Worked on the fixture                                       |
| ------------------------------ | --------------------------------------------- | ----------------------------------------------------------- |
| type                           | EM_REPLACESEL                                 | yes                                                         |
| setValue                       | WM_SETTEXT                                    | yes                                                         |
| selectAll                      | EM_SETSEL (TextPattern select for other text) | yes                                                         |
| press                          | UIA Invoke, AutoSetFocus off; UIA Toggle      | yes, both                                                   |
| setRange, increment, decrement | UIA RangeValue.SetValue                       | yes                                                         |
| scroll                         | UIA Scroll (small or large step)              | yes, vertical 0 → 8.8%                                      |
| menu                           | WM_COMMAND, the id found with GetMenu         | yes, without opening the menu                               |
| launch                         | —                                             | refused: a hidden Character Map launch rose above the cover |

No step moved the pointer, changed the foreground window, focus or last-input time, or raised the fixture; receipt times were 650–990 ms, because each includes reading back a 120-node tree twice. The covered 5 s capture gave 113 frames, about 21 fps, 0 dropped, cursor and border off. The demo take, 241 frames over 11 s, rendered with the unchanged compositor. Calculator, Notepad and Character Map, AutoSetFocus on, menus that open on screen, and popups in the capture were not measured.

The merged port has now run on Windows with clean monitors: the full contracts, all nine fixture verbs (including both press routes) and the four-step demo passed, and the unchanged compositor rendered the demo to a 336-frame, 11.2 s MP4. The [clean rerun report](WINDOWS-RESULTS.md#clean-rerun-2026-12-03) records the receipts and three covered capture runs at 16.6 fps; that was below the spike's 20.9 fps because the merge dropped the spike's `opt-level = 1` for debug builds, which the Windows harness runs. [Capture frame rate](WINDOWS-RESULTS.md#capture-frame-rate-2026-12-03) has the A/B test: unoptimised, capture's per-pixel loop takes 47.8 ms a frame instead of 3.5 ms, and with the setting back the merged helper captures at 21.4 fps.
