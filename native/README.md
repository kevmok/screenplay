# screenplay-native

The native helper for recording desktop apps (step 2 of `docs/plans/native-apps.md`, a spike). screenplay will start it as a child process and talk to it over JSON lines on stdin and stdout, as [PROTOCOL.md](PROTOCOL.md) describes. It sees and acts on one app window through the OS accessibility API, and records that window into a take folder in screenplay's own frame format, so the unchanged compositor renders it.

It never moves the real pointer, posts HID events, activates an app or raises a window. A verb with no route that passes that rule fails with `no_safe_route` instead of falling back to real input.

macOS is built. Windows is stubs that return `not_implemented`, for the Windows half to fill in against the same protocol.

## Build

The crate is not part of the npm build or `validate`, so CI needs no Rust.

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

## Layout

- `screenplay-native/src/protocol.rs`: requests parsed into typed commands, replies and errors serialized. Shared by both OSes, with the unit tests.
- `screenplay-native/src/macos/`: `ax.rs` (one multi-attribute read per element, the tree walk, ARIA-style roles), `act.rs` (the verbs and their read-back), `menu.rs` (every menu route, by name), `capture.rs` (ScreenCaptureKit and ImageIO), `screen.rs` (apps, windows, displays, lock state), `cua.rs` (Cua Driver over MCP, for a route only Cua has).
- `screenplay-native/src/windows/`: the stubs.
- `harness/`: the spike's measurements and demo, in TypeScript that Node runs directly (type stripping), with the repo's own dependencies.
  - `harness/macos/`: Swift test tools, built by `harness/macos/build.sh` into `harness/build/`: the no-interruption `monitor`, the `standin` window, the `ScreenplayFixture` app, and `axplace` to move a test window.
  - `lib.ts`: drives the helper, the tools and Cua Driver; every process it starts is killed by pid at the end.
  - `measure.ts`: the verb matrix against Cua. `capture-check.ts`: frame rate and latency. `popups.ts`: sheets, popovers and menus in each capture filter. `demo.ts`: a scripted take, rendered.

## Run the spike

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

## What the spike measured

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

**Menu routes that open the menu** (first run, with Cua). `AXShowMenu` on a menu-bar item failed (-25200). `AXPress` on the menu-bar item worked but drew the menu on screen and moved accessibility focus to the fixture for about 0.4 s, so it is out.

**Cua Driver, on the fixture** (first run, `delivery_mode: "background"`):

| Tool                                         | Worked                                                                                | Time       | What the monitor saw                                                                                                |
| -------------------------------------------- | ------------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------- |
| click                                        | yes                                                                                   | 590–680 ms | the fixture activated itself (`AXApplicationActivated`) and reported `AXFrontmost`; the frontmost app didn't change |
| type_text                                    | yes                                                                                   | 390–400 ms | `AXFrontmost`                                                                                                       |
| hotkey cmd+a                                 | yes                                                                                   | 1.1 s      | a menu on screen, activation, accessibility focus on the fixture for 3 samples                                      |
| invoke_menu, enabled item                    | yes                                                                                   | 18–28 ms   | clean                                                                                                               |
| invoke_menu, item disabled in the background | yes                                                                                   | 1.1 s      | activates the fixture and opens the menu on screen                                                                  |
| click action AXIncrement                     | no: `tool_invocation_failed`                                                          |            |                                                                                                                     |
| scroll                                       | no change                                                                             | 600 ms     |                                                                                                                     |
| set_value                                    | not measured: the harness sent `delivery_mode`, which set_value refuses (fixed since) |            |                                                                                                                     |

After a Cua click the fixture keeps reporting `AXFrontmost`, so in that run our own routes that came after it were marked as disturbing too. Run without Cua, they all pass.

**Capture** (`capture-check.ts --size 1280x800`, the `window` filter, 3 s per condition). 111 fps in both conditions, 0 dropped, 2560×1600 frames. From the fixture drawing a frame to the helper holding it: 10 ms median, 14 ms p95, 22 ms max. With the screen locked the same check gave about 53 fps.

**Sheets, popovers and menus in the capture** (`popups.ts --no-menu`). The sheet and the popover both show in all three filters (`window`, `app`, `windows`): the mean pixel change where they open was 13–14.5 for the sheet and 36–37 for the popover. Nothing disturbed the owner. Opening the sheet changes the fixture's own focused and main window, which the monitor reports. The monitor's frontmost and focus samplers had gaps of up to 272 ms in this run. The pop-up button's menu was left out (see above).

**Background launch.** `NSWorkspace.openApplication` with `activates: false` (behind `SCREENPLAY_NATIVE_LAUNCH=nsworkspace`) started TextEdit without making it frontmost or giving it keyboard focus. Its window still opened at the top left, above all of the owner's windows, under only the stand-in. So `launch` stays refused by default (`no_background_launch`). The helper also timed out waiting for the new pid, because `NSWorkspace.runningApplications` isn't refreshed in a process that doesn't run its main run loop. TextEdit and Calculator verbs weren't measured, because their launch needs the owner away.

**The demo take** (`demo.ts`). The fixture is fully covered. Steps: press three times, type "Ada Lovelace" a key at a time, set the slider from 50 to 85, Actions > Reset Count, then scroll the list. It took 280 frames over 11.8 s with 340 events and 0 dropped, and the monitor passed. The unchanged compositor rendered it to 1920×1080 at 60 fps, 11.6 s, with the drawn cursor, the zoom and the menu label.
