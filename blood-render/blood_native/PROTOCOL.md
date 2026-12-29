# screenplay-native: helper protocol (spike, v0)

The helper is one binary per OS and CPU, written in Rust. screenplay (Node) starts it as a child process. Each side writes one JSON object per line: requests go on the helper's stdin; responses and events come back on its stdout. stderr is for human-readable logs only. macOS and Windows speak this protocol the same way; where an OS differs, this page says so.

## Messages

- **Request:** `{"id": <int>, "cmd": "<name>", ...params}`
- **Success:** `{"id": <int>, "ok": true, "result": {...}}`
- **Failure:** `{"id": <int>, "ok": false, "error": {"code": "<snake_case>", "message": "<one sentence, says what to do>"}}`
- **Event,** with no id: `{"event": "<name>", ...}`. No command sends one yet.

A request that can't be parsed (not JSON, not an object, no `cmd`, bad params) is still answered: with its `id` when that is an integer, and with id `0` otherwise. Blank lines are ignored, not answered. When stdin closes, or after `quit`, the helper stops any running capture, so its frames are on disk, and exits.

## Ids

- **`windowId`** is an opaque string: a CGWindowID in decimal on macOS, an HWND in decimal on Windows. Pass back exactly the string `windows` gave. Node never does arithmetic on it; a number is `bad_params`.
- **`ref`** is an opaque string. It is valid until the next `inventory` call, whichever window that call names and whether it succeeds or not; after that it is `stale_ref`.

## Clock and coordinates

- **Times** are Unix epoch milliseconds (an f64) from the system clock, so they compare directly with Node's `Date.now()`. Frame times are the capture's own presentation timestamps, converted to epoch ms.
- **The stage** is the target window's frame, title bar included. Rects and points are in stage units: logical points (macOS points; on Windows, physical pixels divided by the window's DPI scale), relative to the window's top-left. `scale` is the backing scale factor (macOS) or the DPI scale (Windows), so frame pixels = stage units × scale.

## Commands

| cmd            | params                                                                                         | result                                                                                                                                                                                                                                                  |
| -------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hello`        | —                                                                                              | `{ os, arch, version, permissions: { accessibility, screenRecording }, permissionHost?, screenLocked }`. Windows reports both permissions as true. macOS includes `permissionHost` (`{ name, bundleId, path, pid }`) when an ancestor GUI app is found. |
| `windows`      | `{ app: { bundleId?, name?, pid?, exe?, path? } }`                                             | `[{ windowId, pid, title, bounds: {x,y,width,height} (screen, logical), scale, onScreen, minimized }]`                                                                                                                                                  |
| `launch`       | `{ app: { bundleId?, path? }, args?: [], urls?: [] }`                                          | `{ pid, route }`. Only through a route measured not to activate the app or raise its window over the user's. Otherwise fails with `no_background_launch`.                                                                                               |
| `inventory`    | `{ windowId, max?: 500 }`                                                                      | `{ nodes: [{ ref, role, nativeRole, name, id?, value?, selection?, rect, enabled, focused, actions: [] }], complete }`                                                                                                                                  |
| `act`          | `{ windowId, target?: {ref} \| {id} \| {role, name?, nth?}, verb, args? }`                     | `{ route, ms, verified, effect, state? }` (see below)                                                                                                                                                                                                   |
| `rects`        | `{ windowId, targets: [target...] }`                                                           | `{ t, rects: [rect \| null], bounds, minimized }`. A target that doesn't resolve gives `null`. `bounds` is the window's logical screen rect for move detection.                                                                                         |
| `screenshot`   | `{ windowId, path, format?: "jpeg", quality?: 92, cursor?: false, filter?: "window" }`         | `{ width, height }` in pixels. The helper writes one JPEG to `path`.                                                                                                                                                                                    |
| `captureStart` | `{ windowId, dir, format: "jpeg", quality?: 92, cursor?: false, fps?: 60, filter?: "window" }` | `{ origin, width, height, scale, stage: {width,height}, bounds, filter, startMs }`. The helper writes the frames into `dir` itself.                                                                                                                     |
| `captureStop`  | —                                                                                              | `{ frames: [{ t, file, arrived }], frameSize: {width,height}, dropped, stats }` (see below)                                                                                                                                                             |
| `quit`         | —                                                                                              | `{}`                                                                                                                                                                                                                                                    |

- **`windows`.** macOS matches any of `bundleId`, `name`, `pid`, `exe` or `path` (the app bundle) and fails with `app_not_found` when no running app matches. Windows matches `pid`, `exe`, `path` (a full path or a file name) or `name` (the executable's file name, `.exe` optional), needs one of them, and answers an empty list when no window matches.
- **`inventory`.** `max` defaults to 500 on both and is capped at 20000; when the tree has more, the walk stops there and `complete` is `false`. `id` is AXIdentifier on macOS and AutomationId on Windows. `value` is the element's value (text, number or boolean; a Windows checkbox gives its UIA ToggleState number). `selection` is `{ start, length }` in UTF-16 units, for text fields (macOS) and native Edit controls (Windows). `actions` lists the verbs that have a route for this element.
- **`launch`.** Both OSes answer `no_background_launch` today. macOS has `NSWorkspace.openApplication` with activation off behind `SCREENPLAY_NATIVE_LAUNCH=nsworkspace`, for measuring; it accepts `urls` to open. Windows accepts every field and refuses.

## Roles

`role` is an ARIA-style name, the same on both OSes, so one scenario reads the same on each: `button`, `checkbox`, `switch`, `radio`, `textbox`, `searchbox`, `combobox`, `text`, `slider`, `spinbutton`, `scrollarea`, `scrollbar`, `img`, `link`, `list`, `listitem`, `grid`, `row`, `cell`, `column`, `columnheader`, `rowgroup`, `tree`, `treeitem`, `tablist`, `tab`, `toolbar`, `menubar`, `menu`, `menuitem`, `dialog`, `window`, `progressbar`, `separator`, `heading`, `document`, `status`, `tooltip`, `group` and `generic` for the rest. Not every name occurs on both OSes.

`nativeRole` carries the OS's own name: the AX role, with the subrole after a slash when there is one (`AXButton`, `AXTextField/AXSearchField`), or UIA's control type without the `ControlType.` prefix (`Button`, `Edit`, `Slider`).

A `{role, name?, nth?}` target matches `role` against either name (`textbox` or `Edit`), and `name` exactly when given. `nth` is zero-based. Several matches without `nth` are `target_ambiguous`, as are several elements with one `{id}`.

## act

- **Verbs:**
  - `press`: a button, checkbox or menu bar item.
  - `type`, with `{ text }`: insert text into a field at its selection.
  - `setValue`, with `{ value }`. Windows takes a string, for a native text field.
  - `selectAll`.
  - `menu`, with `{ path: ["File", "Save"] }`, at least two labels: an app menu command. It needs no `target`; one may be given, and on Windows a given target must be enabled.
  - `scroll`, with `{ dx, dy }`, or with `{ toVisible: true }` to scroll the target into view.
  - `increment` and `decrement`.
  - `setRange`, with `{ value }`: set a slider.
- **Options in `args`, every verb:**
  - `route`: force a named route, to measure it. macOS has several candidates for some verbs (`type`: `AXSelectedText`, `AXValue`, `CGEventPostToPid`; `menu`: see `src/macos/menu.rs`). Windows has one route per verb and element, and any other name is `bad_params`.
  - `verifyMs`: how long to wait for the read-back to show the effect before failing with `no_effect`. Default 1000 on both.
  - `allowCua`: opt-in boolean (default `false`, or `SCREENPLAY_NATIVE_CUA=1`). On macOS, allows Cua Driver routes (`cua.invoke_menu`) when explicitly requested or when a menu item is disabled in the background; off by default because Cua can activate the app or drop keystrokes.
- **Scroll distances.** `dx` and `dy` are signed stage distances, positive right and down. Each OS maps them as well as it can. macOS sets the scroll bar's AXValue so the contents move by that distance, clamped at the ends. Windows has only UIA steps: under 100 stage units is one small step (a line), 100 or more one large step (a page). The receipt says how far it moved: points on macOS, the scroll percent before and after on Windows.
- **The receipt:**
  - `route` names the exact OS call used, for example `AXPress`, `AXSelectedText`, `AXScrollBar.AXValue`, `UIA.Invoke`, `UIA.Toggle`, `UIA.TextPattern.DocumentRange.Select`, `UIA.Scroll.Scroll`, `EM_REPLACESEL`, `EM_SETSEL`, `WM_SETTEXT` or `WM_COMMAND(GetMenu/GetMenuItemID)`.
  - `ms` is the whole call, the read-back that verified it included.
  - `verified` is true only when the helper read the app's state back and saw the effect.
  - `effect` is a short sentence saying what it saw, such as `value "50" -> "65"` or `scrolled down a large step: vertical 0.0% -> 8.8%`.
  - `state` (Windows only, optional) is what the read-back observed: `{ value, selection, changes }`, `changes` listing each UIA element whose state differed before and after.
  - A route that returned success with no visible effect fails with `no_effect`. So does an action that changes nothing, such as setting the value a field already has.
- **No real input.** There is never a fallback to the real mouse or keyboard, or to activating or raising the app. A verb with no safe route for this element fails with `no_safe_route`, and its message names isolated mode. On Windows the helper also compares the foreground window, focus, pointer and last-input time before and after, and fails with `disturbance` if any changed.

## Capture

- **`screenshot`** takes one frame with the same window, cursor and filter rules as recording. Give it a new file path in an existing writable directory. The helper publishes the complete JPEG before replying and leaves existing files untouched. Quality ranges from 1 to 100. Windows waits up to five seconds for a frame that matches the initial window size. A still needs no `captureStop` and cannot interrupt a recording.
- **Frames** go into `dir` as JPEG, named as screenplay names its own frames (`frameFile` in `src/runner/capture.ts`): `f%06d-t<ms>.jpg`, the frame's place in the order from 0, then its time in whole ms from `origin`, which can be negative. Each is written under a temporary name and renamed, so a half-written frame never has a frame's name and screenplay's `framesOnDisk` can read the folder back after a crash. One module, `src/frames.rs`, names, writes and indexes the frames for both OSes.
- **`captureStop`'s index** lists the frames in time order. `t` is the presentation time in absolute epoch ms (subtract `origin` for a recording manifest); `file` is a name inside `dir`; `arrived` is when the helper received the frame. `dropped` counts frames received but not written. `stats` is `{ origin, seconds, complete, idle, fps, gapMs, ptsToArrivalMs, encodeMs }`, the last three as `{ p50, p95, max }`.
- **`captureStart`'s result.** `origin` is the epoch ms the frame names count from; `width` and `height` are the frame size in pixels; `stage` is the window's size in stage units; `startMs` is how long after `origin` the capture was running.
- **macOS** captures with ScreenCaptureKit. `filter` is `window` (default), `app`, `windows` or `windows-nochild`, for measuring how sheets and popovers show. `fps` is the most frames a second to ask for. `cursor: true` draws the pointer into the frames.
- **Windows** captures with Windows.Graphics.Capture for that window only, with no picker or consent prompt, and refuses to start if it can't turn the cursor and the yellow border off. `filter` other than `window` and `cursor: true` are `bad_params`. `fps` is accepted and ignored: the capture delivers a frame when the window changes. `dir` must be empty (`directory_not_empty`). `dropped` counts frames whose size differed from the first, which happens when the window is resized. Set `SCREENPLAY_NATIVE_CAPTURE_STATS=1` to also write `capture-stats.json` into `dir` with per-frame content hashes and mean colour.

## Locked screen

`hello` reports `screenLocked`. While the screen is locked, `inventory`, `act` and `rects` fail with `screen_locked`: macOS hides every app's windows from accessibility, and Windows shows the lock screen instead of the desktop. macOS reads the console session's lock state; Windows reads its session's WTSSessionInfoEx flags. Capture is not refused: on macOS it keeps running at a lower rate.

## Errors

| code                                                                             | when                                                                                                                          |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `bad_json`, `bad_params`, `unknown_cmd`, `unknown_verb`                          | the request is malformed, a param is missing or of the wrong type, or the name is not known                                   |
| `unsupported_format`                                                             | `screenshot` or `captureStart` with a format other than `jpeg`                                                                |
| `permission_denied`                                                              | macOS: Accessibility or Screen Recording is off for the app that started the helper                                           |
| `accessibility_unavailable`                                                      | Windows: UI Automation didn't start                                                                                           |
| `screen_locked`                                                                  | the screen is locked                                                                                                          |
| `app_not_found`                                                                  | macOS: no running app matches                                                                                                 |
| `window_not_found`, `window_not_accessible`                                      | the window is gone, or (macOS) has no accessibility element                                                                   |
| `stale_ref`, `target_not_found`, `target_ambiguous`                              | the target doesn't name exactly one element                                                                                   |
| `disabled`                                                                       | Windows: the target is disabled                                                                                               |
| `no_safe_route`                                                                  | this verb has no route for this element that keeps to the no-real-input rule                                                  |
| `no_effect`                                                                      | the route reported success but the read-back didn't show the effect                                                           |
| `disturbance`                                                                    | Windows: focus, the foreground window, the pointer or input changed during the action                                         |
| `out_of_range`                                                                   | Windows: `setRange`, `increment` or `decrement` past the minimum or maximum                                                   |
| `menu_not_found`, `menu_item_disabled`                                           | macOS: the menu path doesn't resolve, or the app disables the item while in the background                                    |
| `ax_error`, `os_error`, `message_timeout`                                        | an OS call failed or (Windows) the control didn't answer a message in 1.5 s                                                   |
| `no_background_launch`, `launch_failed`                                          | `launch` has no measured route that keeps the new window under the user's, or (macOS, behind the switch) the app didn't start |
| `capture_running`, `capture_not_running`                                         | `screenshot` or `captureStart` while one runs, `captureStop` with none                                                        |
| `capture_failed`, `capture_unavailable`, `capture_unsafe`, `directory_not_empty` | the capture couldn't start or write, or (Windows) couldn't hide the cursor and border                                         |
| `cua_disabled`, `cua_unavailable`, `cua_refused`                                 | macOS opt-in Cua Driver route was not enabled (`allowCua: true`), or could not run                                            |
