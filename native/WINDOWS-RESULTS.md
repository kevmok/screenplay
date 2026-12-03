# Windows native spike results

> Measured with the Windows spike's own protocol, before the merge with the macOS half. The port kept every route below; the wire changed where [PROTOCOL.md](PROTOCOL.md) settles what this report left open: `ref` is now an opaque string, `role` an ARIA-style name with the UIA name in `nativeRole`, `effect` a short sentence with the observed state under `state`, frames are named `f%06d-t<ms>.jpg`, and the error codes are the shared ones. The harness moved to `harness/windows/`.

Implemented the Rust helper, measured all nine verbs on a covered owned fixture, captured WGC JPEG frames, and rendered a screenplay MP4. This is a limited Windows spike: Character Map's delayed hidden launch failed z-order monitoring, so it was stopped and removed; Calculator/Notepad and the unsafe focus/popup comparisons are unmeasured in this run.

## Toolchain and commits

- Base: clean main at 8e01bf3ef52624018e4a672841a215f1a3aaf0c2. Branch: native-spike-windows. No push.
- Rust/cargo 1.100.1 GNU, windows crate 0.62.2. Portable llvm-mingw 20261202 UCRT x86_64 under %USERPROFILE%\tools; archive SHA256 89853ceeae5863c9e69b13576d0da910b586aff5b250a3a4c2951cd71b497158.
- native/build.ps1 supplies clang as the linker, makes dlltool available through a process-local PATH, and enables Rust's bundled GNU runtime archives with -C link-self-contained=yes. No admin, system PATH change, Windows feature change, or MSVC install.
- Locked Cargo dependencies have MIT/Apache-2.0 license alternatives; unicode-ident is locked to published MIT/Apache version 1.0.0. JPEG encoding uses Windows.Graphics.Imaging; no GPL/AGPL source or JPEG crate. See LICENSES.md.
- Built helper: %USERPROFILE%\code\github\screenplay\native\target\debug\screenplay-native.exe; 20,265,984 bytes; SHA256 8c0d167d2a41a3652a3f1e77067e0bf8ecdc467bcfc45c57ceb34c3eec47a92a. PE imports are Windows system DLLs only.

Implementation commits (a documentation commit follows this report):

- 58623ca Add monitored native demo harness and validate covered capture
- 4e55bb1 Add native JSON-lines protocol and Windows UIA/WGC backend

## Safety measurement

Every live setup/action/capture ran with a native 200 Hz monitor. It samples GetForegroundWindow, GetGUIThreadInfo's focused HWND, GetCursorPos, GetLastInputInfo, target z-order and visible windows in the target PID. Later runs also record the UIA focused-element runtime ID, updated by focus events; native HWND focus remains directly sampled. No other-window titles, UIA names, document text, or desktop frames were recorded. Initial "unavailable" UIA focus samples occur before the first focus read, outside action intervals.

The fixture and ordinary cover are created hidden with WS_EX_NOACTIVATE, then first shown using SetWindowPos(HWND_BOTTOM, SWP_NOACTIVATE | SWP_SHOWWINDOW). They remain under the owner's windows, and the fixture remains under the cover. No real input, activation/focus restoration, elevation, picker, or preview calls were used. No PNG/JPG/video was opened or read into the conversation. Capture statistics were computed by the helper on its own raw target frames.

Final matrix artifacts: %USERPROFILE%\screenplay-native-test\native-spike\run-1796272492805. Action intervals were approximately 200 Hz with maximum gaps 6 ms (inventory had 7 ms); last-input, pointer, foreground, native/UIA focus and raise changes were all false. The five-second capture interval: {"valid":true,"count":1087,"hz":200,"maxGap":7,"inputChanged":false,"foregroundChanged":false,"focusChanged":false,"pointerMoved":false,"raised":false,"disturbance":false}. Sampling cannot rule out transients shorter than its gaps; the UIA focus identifier is event-updated between samples.

## Every verb × app

Receipt ms includes pre/post state readback of a 120-node tree and any verification wait; it is not the isolated native-call time. All fixture effects below were read back. The custom trackbar explicitly implements RangeValue; the stock .NET Framework trackbar exposed Value but no RangeValue.

| App           | Verb / control        | Route                             | Worked / readback                                   | Receipt ms | Disturbance  |
| ------------- | --------------------- | --------------------------------- | --------------------------------------------------- | ---------: | ------------ |
| Owned fixture | type / DemoText       | EM_REPLACESEL                     | yes; "Native screenplayseed"                        |     648.56 | none sampled |
| Owned fixture | press / Apply         | UIA.Invoke                        | yes; Presses: 1                                     |     725.40 | none sampled |
| Owned fixture | press / Preview       | UIA.Toggle                        | yes; 1                                              |     734.58 | none sampled |
| Owned fixture | setRange / Intensity  | UIA.RangeValue.SetValue           | yes; 65                                             |     731.13 | none sampled |
| Owned fixture | increment / Intensity | UIA.RangeValue.SetValue           | yes; 66                                             |     736.74 | none sampled |
| Owned fixture | decrement / Intensity | UIA.RangeValue.SetValue           | yes; 65                                             |     750.29 | none sampled |
| Owned fixture | scroll / Items        | UIA.Scroll.Scroll                 | yes; vertical percent 0 → 8.7912                    |     991.21 | none sampled |
| Owned fixture | selectAll / DemoText  | EM_SETSEL                         | yes; selection [0,21], entire 21-character document |     779.09 | none sampled |
| Owned fixture | setValue / DemoText   | WM_SETTEXT                        | yes; "Replaced safely"                              |     768.12 | none sampled |
| Owned fixture | menu / DemoText       | WM_COMMAND(GetMenu/GetMenuItemID) | yes; Menu count: 0 → Menu count: 1                  |     749.78 | none sampled |
| Character Map | press                 | —                                 | not measured: launch failed; no mutation            |          — | not measured |
| Character Map | type                  | —                                 | not measured: launch failed; no mutation            |          — | not measured |
| Character Map | setValue              | —                                 | not measured: launch failed; no mutation            |          — | not measured |
| Character Map | selectAll             | —                                 | not measured: launch failed; no mutation            |          — | not measured |
| Character Map | menu                  | —                                 | not measured: launch failed; no mutation            |          — | not measured |
| Character Map | scroll                | —                                 | not measured: launch failed; no mutation            |          — | not measured |
| Character Map | increment             | —                                 | not measured: launch failed; no mutation            |          — | not measured |
| Character Map | decrement             | —                                 | not measured: launch failed; no mutation            |          — | not measured |
| Character Map | setRange              | —                                 | not measured: launch failed; no mutation            |          — | not measured |
| Calculator    | press                 | —                                 | not measured: no proven safe isolated launch        |          — | not measured |
| Calculator    | type                  | —                                 | not measured: no proven safe isolated launch        |          — | not measured |
| Calculator    | setValue              | —                                 | not measured: no proven safe isolated launch        |          — | not measured |
| Calculator    | selectAll             | —                                 | not measured: no proven safe isolated launch        |          — | not measured |
| Calculator    | menu                  | —                                 | not measured: no proven safe isolated launch        |          — | not measured |
| Calculator    | scroll                | —                                 | not measured: no proven safe isolated launch        |          — | not measured |
| Calculator    | increment             | —                                 | not measured: no proven safe isolated launch        |          — | not measured |
| Calculator    | decrement             | —                                 | not measured: no proven safe isolated launch        |          — | not measured |
| Calculator    | setRange              | —                                 | not measured: no proven safe isolated launch        |          — | not measured |
| Notepad       | press                 | —                                 | not measured: packaged launch/focus safety unproven |          — | not measured |
| Notepad       | type                  | —                                 | not measured: packaged launch/focus safety unproven |          — | not measured |
| Notepad       | setValue              | —                                 | not measured: packaged launch/focus safety unproven |          — | not measured |
| Notepad       | selectAll             | —                                 | not measured: packaged launch/focus safety unproven |          — | not measured |
| Notepad       | menu                  | —                                 | not measured: packaged launch/focus safety unproven |          — | not measured |
| Notepad       | scroll                | —                                 | not measured: packaged launch/focus safety unproven |          — | not measured |
| Notepad       | increment             | —                                 | not measured: packaged launch/focus safety unproven |          — | not measured |
| Notepad       | decrement             | —                                 | not measured: packaged launch/focus safety unproven |          — | not measured |
| Notepad       | setRange              | —                                 | not measured: packaged launch/focus safety unproven |          — | not measured |

Character Map attempted only ProcessStartInfo UseShellExecute=false, CreateNoWindow=true, WindowStyle=Hidden. Its new PID 17744 became visible above the cover after the first short launch interval. The PID-wide monitor caught the delayed raise in run-1796272103720; pointer, foreground, focus and last-input stayed unchanged. This is a FAIL, not a safe launch. No app action was attempted; the harness killed its own PID and stopped. This route was not retried, and has been removed. The helper returns no_background_launch for all launch requests.

Calculator's earlier direct launch produced no isolated window and ActivateApplication returned E_ACCESSDENIED. Those failures were not escalated or retried here. Notepad's earlier ValuePattern attempts had focus departures and last-input confounds; opening its packaged app can reuse sessions. No owner-owned Calculator/Notepad window was inspected or manipulated. No clean fixture-safe route was available for those two apps within the strict shared-desktop rule. Prior-round Character Map WM_SETTEXT/EM_SETSEL and Notepad TextPattern selection successes remain prior evidence, not remeasured results of this helper.

## AutoSetFocus and menus/popups

IUIAutomation6.AutoSetFocus=false was set at initialization and immediately before Invoke, and read back false. The fixture Apply button changed Presses: 0 to Presses: 1 at 725.40 ms without native/UIA focus, pointer, last-input or raise changes. This establishes the off route on this fixture only. AutoSetFocus=true was not attempted: explicitly enabling a route whose purpose is automatic focus conflicts with the overriding prohibition on stealing focus while the owner may be present. Therefore an on/off causal comparison is unresolved.

The classic Demo → Increment command used GetMenu/GetMenuItemID and WM_COMMAND; Menu count changed 0 → 1 without opening a menu. UIA ExpandCollapse was not attempted: separate popup HWNDs can be placed above the cover or clamped onto the visible desktop, as earlier rounds showed. The owner could see such a popup. Whether WGC includes the target's separate menus/popups is consequently **unmeasured**. No context menu was opened.

## Covered capture numbers

- Final run: 113 frames, 113 distinct raw FNV1a64 hashes; 506 × 563 pixels at scale 1.
- Requested five-second sleep; presentation span 5369.10 ms and 20.860 delivered fps. Actual session includes setup/measurement overhead; do not label it an exactly 5000 ms benchmark.
- JPEG quality 92; 3,511,854 total JPEG bytes; dropped=0 reported by the helper.
- First-frame mean RGB [240.2383300921798,240.66764720336425,241.04308159984274]; capture-stats.json records every raw hash and mean. Equal channel means can accompany a moving rectangle; distinct hashes establish changing content.
- IsCursorCaptureEnabled=false and IsBorderRequired=false setters succeeded and were read back false before StartCapture. No RequestAccessAsync or consent/picker route. This is API readback; no whole-desktop visual audit was made.
- Origin 1796272507435.9983; first/last presentation epoch ms 1796272507449.6633 / 1796272512818.7668. SystemRelativeTime (QPC) is calibrated to epoch, rather than timestamping JPEG write completion.
- Initial empty-frame bug (windows-rs Error(S_OK) for null TryGetNextFrame) was fixed before success. Earlier fixed capture run-1796272130382 returned 116/116 distinct frames at 21.336 fps, also safely covered.
- dropped counts only local size-mismatch discards; compositor/frame-pool drops are not exposed by WGC. Resize handling, minimized capture and high-DPI/multi-monitor alignment were not remeasured in this spike.

## Rendered take

- Take folder: %USERPROFILE%\screenplay-native-test\native-spike\take; manifest version 1 validated against src/schema/manifest.ts.
- 241 source JPEG frames, viewport 506 × 563 at deviceScaleFactor 1, frameSize 506 × 563, duration 11011.256 ms.
- Four steps: type text, Invoke Apply, set slider to 75, select all. Mouse-to-centre, press down/up, source:type key and step events use the same epoch clock minus capture origin. These are synthetic renderer overlays, never desktop input.
- Commands passed: bun run build (full executable path), node dist\cli.js render <take> (full Node path).
- MP4: %USERPROFILE%\screenplay-native-test\native-spike\take\output.mp4; 97,637 bytes, H.264 yuv420p 720 × 800, 30 fps, **331 decoded frames**, container duration **11.033 s** (11.03 s printed by FFmpeg). Manifest timeline is 11.011 s, rounded up to output frames.
- ffprobe was unavailable on PATH and in the earlier test tree. The repository's ffmpeg-static binary fully decoded the video to the null muxer and confirmed 331 frames. The renderer additionally generated output-keyframes.jpg; it was not opened.

## Protocol changes and macOS merge contract

No new commands, required fields, events, or top-level receipt fields. native/PROTOCOL.md copies the supplied contract and adds these explicit representations/interpretations where the original was unspecified:

1. windowId is an opaque string (decimal HWND on Windows).
2. ref is an opaque JSON integer; monotonically unique in a process and invalid after **any** next inventory, including a failed request or another window. nth is zero based; UIA roles use Button/Edit/Document/etc.
3. effect is an object with observed state/changes; ms includes verification. Unchanged/idempotent operations fail no_effect.
4. Frame file is a basename; frame t is **absolute epoch ms**, and the harness subtracts capture origin for RecordingManifest.
5. Invalid requests use their parseable integer id, otherwise id 0; blank lines are ignored.
6. Scroll dx/dy are signed stage distances mapped to UIA small/large amounts, not a physical wheel stream; toVisible uses ScrollItem when supported. Windows inventory caps output at 10,000 nodes and reports complete=false if truncated.

Windows stage bounds use DWM extended frame bounds (title bar included, invisible resize margins excluded), matching CreateForWindow's 506 × 563 capture. UIA may report root/nonclient/offscreen rectangles extending outside that stage; those raw offsets are preserved. Only scale 1 was measured.

The macOS agent should match opaque string window IDs, integer refs and invalidation, target matching/nth behavior, error shapes/codes, exact route names, verified readback/no_effect behavior, stage-origin units/backing scale, epoch presentation times, basename frame index, JPEG writing, safe launch refusal, and no real-input fallback. It can replace only src/macos/mod.rs and add target-specific dependencies to merge cleanly; src/main.rs/protocol.rs and PROTOCOL.md are shared. Resolve wire representation differences before merging either platform.

## Validation, cleanup and leftovers

- Four Rust parsing/serialization tests pass. cargo build, cargo check, cargo clippy (no warnings), and rustfmt pass. Node harness syntax checks, C# fixture compilation, RecordingManifest decode, bun build, and full FFmpeg decode pass.
- 17 monitored contract/setup intervals passed in run-1796272469359: ref/id/role rect agreement, inventory truncation, stale ref and failed-inventory invalidation, null missing rect, launch refusal, cursor refusal, stop-without-capture, unknown command/id preservation, unchanged no_effect and isolated-mode no_safe_route.
- Every run closed only its own helper/monitor/fixture children. Character Map PID 17744 was killed by its owning harness. No broad name-based kill, owner-document open, focus restore, screenshots/previews, UAC, or push.
- Remaining: safe background launch per app; native Notepad/Calculator/Character Map verb matrix under an actually isolated desktop; AutoSetFocus on/off comparison; popup capture; ValuePattern write safety; ScrollItem/toVisible and selection fallbacks on real apps; resize/minimize/DPI coverage; bounded capture backpressure/drop accounting and async-provider-specific verification. Generic Invoke currently verifies a subtree change and may need an app adapter to distinguish unrelated asynchronous changes. The helper's boundary guard supplements, and does not replace, the external monitor.
- The native helper is a spike and is not wired into screenplay's regular recording CLI. The Node harness proves the supplied manifest/render interface.
