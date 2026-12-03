# screenplay-native protocol

The helper is one binary per OS and CPU, written in Rust. screenplay (Node) starts it as a child process. Each side writes one JSON object per line: requests go on the helper's stdin; responses and events come back on its stdout. stderr is for human-readable logs only.

## Messages

- **Request:** `{"id": <int>, "cmd": "<name>", ...params}`
- **Success:** `{"id": <int>, "ok": true, "result": {...}}`
- **Failure:** `{"id": <int>, "ok": false, "error": {"code": "<snake_case>", "message": "<one sentence, says what to do>"}}`
- **Event,** with no id: `{"event": "<name>", ...}`

## Clock and coordinates

- **Times** are Unix epoch milliseconds (an f64) from the system clock, so they compare directly with Node's `Date.now()`. Frame times are the capture's own presentation timestamps, converted to epoch ms.
- **The stage** is the target window's frame, title bar included. Rects and points are in stage units: logical points (macOS points; on Windows, physical pixels divided by the window's DPI scale), relative to the window's top-left. `scale` is the backing scale factor (macOS) or the DPI scale (Windows), so frame pixels = stage units × scale.

## Commands

| cmd | params | result |
|---|---|---|
| `hello` | — | `{ os, arch, version, permissions: { accessibility, screenRecording } }`. Windows reports both as true. |
| `windows` | `{ app: { bundleId? , name?, pid?, exe? } }` | `[{ windowId, pid, title, bounds: {x,y,width,height} (screen, logical), scale, onScreen, minimized }]` |
| `launch` | `{ app: { bundleId? , path? }, args?: [] }` | `{ pid }`. Only through a route measured not to activate the app or raise its window over the user's. Otherwise fails with `no_background_launch`. |
| `inventory` | `{ windowId, max?: 500 }` | `{ nodes: [{ ref, role, name, id?, value?, rect, enabled, focused, actions: [] }], complete }`. `ref` is valid until the next `inventory` call. `id` is AXIdentifier on macOS and AutomationId on Windows. |
| `act` | `{ windowId, target: {ref} \| {id} \| {role, name, nth?}, verb, args? }` | `{ route, ms, verified, effect }` (see below) |
| `rects` | `{ windowId, targets: [target...] }` | `{ t, rects: [rect \| null] }` |
| `captureStart` | `{ windowId, dir, format: "jpeg", quality: 92, cursor: false }` | `{ origin, width, height }`. The helper writes the frames into `dir` itself. |
| `captureStop` | — | `{ frames: [{ t, file }], frameSize: {width,height}, dropped }` |
| `quit` | — | `{}` |

## act

- **Verbs:**
  - `press`: a button, checkbox or menu bar item.
  - `type`, with `{ text }`: insert text into a field.
  - `setValue`, with `{ value }`.
  - `selectAll`.
  - `menu`, with `{ path: ["File", "Save"] }`: an app menu command.
  - `scroll`, with `{ dx, dy }`, or with `{ toVisible: true }` to scroll the target into view.
  - `increment` and `decrement`.
  - `setRange`, with `{ value }`: set a slider.
- **The receipt:**
  - `route` names the exact OS call used, for example `AXPress`, `AXSelectedTextRange`, `UIA.Invoke`, `UIA.TextPattern.Select`, `EM_SETSEL` or `WM_SETTEXT`.
  - `verified` is true only when the helper read the app's state back and saw the effect. `effect` says what it saw.
  - A route that returned success with no visible effect fails with `no_effect`.
- **No real input.** There is never a fallback to the real mouse or keyboard, or to activating or raising the app. A verb with no safe route for this element fails with `no_safe_route`, and its message names isolated mode.

## Wire clarifications for this spike

These fill in unspecified representations; there are no added commands or required fields.

- `windowId` is an opaque string (Windows: a decimal HWND).
- `ref` is an opaque JSON integer, unique within a helper process, invalidated by any subsequent inventory, including one for another window. `nth` is zero based. Roles are UIA names without the `ControlType.` prefix, such as `Button`, `Edit`, `Slider` and `Document`.
- `effect` is a JSON object containing the state read back; `ms` includes route and verification time. An unchanged state returns `no_effect`, including idempotent actions.
- Frame `file` is a basename inside the supplied directory. Frame `t` is absolute epoch ms; the Node harness subtracts `origin` for RecordingManifest.
- Invalid requests preserve a parseable integer id; malformed JSON or a missing id responds with id `0` and `invalid_request`. Blank lines are ignored.
- Scroll dx/dy are signed stage distances mapped to UIA small/large scroll amounts (no physical-input fallback); `toVisible` uses ScrollItemPattern when available.

## Windows spike limits

`launch` deliberately fails until an executable-specific background route has been measured. The test fixture has its own safe launch harness. Notepad ValuePattern, menus that create visible popups, and arbitrary menu-item Invoke are disabled in shared-desktop mode. Classic menu commands can use GetMenu/GetMenuItemID and WM_COMMAND with state verification. UIA AutoSetFocus is disabled and checked before each Invoke. Provider code may still have side effects; this is a measured spike, not a universal background-input guarantee.
