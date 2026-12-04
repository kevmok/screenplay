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

## After the merge (2026-12-03)

Started from `origin/native-helper` at `024d617` on Windows 11 Pro build 26200, scale 1. The checkout was clean. The GNU debug build, all 15 Rust unit tests, clippy, the C# harness build and `bun run build` pass. `hello` reports `screenLocked: false`; the locked state was not tested.

Fix `2c3eadd` validates forced Windows route names before checking the target's capabilities. Previously `type` on the fixture's Apply button with `args.route: "unknown"` returned `no_safe_route`; it now returns the required `bad_params`, without attempting an action. A unit test and a monitored live contract regression cover it. The measured native routes and the disturbance guard are unchanged.

The owner supplied input throughout the full matrix reruns. Every action interval had a valid approximately 200 Hz external monitor, no foreground/native or UIA focus change, no raised target, and `disturbance: false`. Last-input changes and pointer movement confound these intervals: the helper conservatively returns `disturbance`, so these are **not clean successful receipts**. The table gives the last full run's Node wall latency alongside the earlier successful receipt time; it does not establish a performance regression. A separate monitored forced-route run read the intended changes back after every action.

| Verb / control        | Route (unchanged)                 | Separate fixture readback                                  | New wall ms / earlier receipt ms | Monitor verdict                 |
| --------------------- | --------------------------------- | ---------------------------------------------------------- | -------------------------------: | ------------------------------- |
| type / DemoText       | EM_REPLACESEL                     | seed -> Native screenplayseed                              |                     859 / 648.56 | owner input confounded          |
| press / Apply         | UIA.Invoke, AutoSetFocus off      | Presses: 0 -> 1                                            |                     876 / 725.40 | owner input confounded          |
| press / Preview       | UIA.Toggle                        | 0 -> 1                                                     |                     872 / 734.58 | owner input confounded          |
| setRange / Intensity  | UIA.RangeValue.SetValue           | 20 -> 65                                                   |                     929 / 731.13 | owner input confounded          |
| increment / Intensity | UIA.RangeValue.SetValue           | 65 -> 66                                                   |                     879 / 736.74 | owner input confounded          |
| decrement / Intensity | UIA.RangeValue.SetValue           | 66 -> 65                                                   |                     914 / 750.29 | owner input confounded          |
| scroll / Items        | UIA.Scroll.Scroll                 | Item 0/1 visible -> offscreen; precise percent unavailable |                    1099 / 991.21 | owner input confounded          |
| selectAll / DemoText  | EM_SETSEL                         | start 0, length 21                                         |                     895 / 779.09 | owner input confounded          |
| setValue / DemoText   | WM_SETTEXT                        | Native screenplayseed -> Replaced safely                   |                     887 / 768.12 | owner input confounded          |
| menu / DemoText       | WM_COMMAND(GetMenu/GetMenuItemID) | Menu count: 0 -> 1                                         |                     906 / 749.78 | owner input confounded          |
| launch                | none                              | no_background_launch, as before                            |                 0-1 / unmeasured | no process disturbance detected |

The separate run also obtained one clean `type` receipt: 792.1 ms, `verified: true`, a short `effect` string and the expected `state` object, with no input/focus/pointer/raise changes. Other clean verb receipts remain pending. `verifyMs: 0` with the unchanged value and forced `WM_SETTEXT` returned `no_effect` in a clean monitored interval (964 ms including tree reads).

Supplementary monitored contracts confirm string window IDs and refs, numeric window ID refusal, `textbox`/`Edit` role mapping, ambiguous id and role refusal, `nth`, unknown routes, invalid request ids (original integer or 0), and ignored blank lines. Duplicate-id coverage used the fixture's 102 empty UIA ids. The full `--contracts` command still stops at the unchanged-value assertion when concurrent input produces `disturbance` instead of `no_effect`; this failure is retained, not counted as a pass.

Final covered capture: **89 frames, 16.808 fps**, 506 x 563, 89 distinct raw hashes, 2,765,851 JPEG bytes, dropped=0, cursor/border off. Session 5.465 s; presentation span 5.236 s. Earlier: 113 frames at 20.860 fps, 3,511,854 bytes. This rerun was slower under concurrent desktop activity; the cause is not isolated. Encode p50/p95/max: 60.12/66.30/69.96 ms; presentation-to-arrival: 166.62/176.17/183.99 ms. The capture monitor was 200 Hz, max gap 7 ms, no focus/raise change or process disturbance, with owner input present. All filenames match `f%06d-t<ms>.jpg`; returned `t` values are epoch ms, with `arrived` and `stats` present. First-frame mean RGB: [240.23833, 240.66765, 241.04308].

The standard four-step `demo.mjs` was attempted before and after the fix and again after a passive monitor found a quiet interval. Each attempt stopped on the first action's input-confounded guard error and wrote no manifest, so **the merged four-step demo has no rendered video**. For an independent compositor check, the final capture was copied into a throwaway capture-only take: `node dist/cli.js render` produced a 38,957-byte H.264 yuv420p MP4, 720 x 800 at 30 fps, **159 fully decoded frames, 5.300 s** (manifest 5.279 s). This is not a replacement demo or a comparison with the earlier 331-frame, 11.033 s demo.

Artifacts and the step-by-step report are under `%USERPROFILE%\screenplay-native-test\native-helper`; final matrix `run-1796339850241`, independent readbacks `readback-1796339737565`, compositor check `render-check-1796339900235`. All owned children exited; a final process-name check found no helper/fixture processes. No real input, focus restoration, elevation, feature changes, unsafe app launch, image/HTML preview, unrelated window contents, or push was used.

Still untested: clean completion of the full contract suite and four-step demo; clean receipts for verbs other than type; exact scroll-percent readback after the merge; lock-state transitions; other apps and their background launches; AutoSetFocus on; popup capture; fallback selection/ScrollItem routes; resize/minimize/high-DPI/multi-monitor capture; bounded backpressure/drop accounting. The earlier limitations above still apply.

## Clean rerun (2026-12-03)

Reran merged head `a189361` on the same Windows 11 Pro build 26200 PC at scale 1, after the owner stopped using it. The native debug rebuild passed; the saved successful 15-test, C# harness and compositor builds were retained. `hello` reports `screenLocked: false`. Every harness command started after GetLastInputInfo showed at least 30 s idle, under its own approximately 200 Hz monitor. All commands passed on their first attempt: zero idle waits, zero input retries. No code changes were needed.

All ten action checks below returned `ok: true`, `verified: true`, with clean receipts and monitors: no last-input, pointer, foreground, native/UIA focus or window-order change. `press` has two checks, covering Invoke with AutoSetFocus off and Toggle. Receipt ms includes readback. The last column is the previous merged run's **input-confounded Node wall time**, not a successful receipt or a directly comparable performance measurement.

| Verb / control        | Route                             | Worked / readback          | Clean receipt ms | Spike receipt ms | Previous merged wall ms | Monitor |
| --------------------- | --------------------------------- | -------------------------- | ---------------: | ---------------: | ----------------------: | ------- |
| type / DemoText       | EM_REPLACESEL                     | yes; Native screenplayseed |            731.1 |           648.56 |                     859 | clean   |
| press / Apply         | UIA.Invoke, AutoSetFocus off      | yes; Presses: 0 -> 1       |            781.6 |           725.40 |                     876 | clean   |
| press / Preview       | UIA.Toggle                        | yes; 0 -> 1                |            790.5 |           734.58 |                     872 | clean   |
| setRange / Intensity  | UIA.RangeValue.SetValue           | yes; 20 -> 65              |            787.0 |           731.13 |                     929 | clean   |
| increment / Intensity | UIA.RangeValue.SetValue           | yes; 65 -> 66              |            802.1 |           736.74 |                     879 | clean   |
| decrement / Intensity | UIA.RangeValue.SetValue           | yes; 66 -> 65              |            787.8 |           750.29 |                     914 | clean   |
| scroll / Items        | UIA.Scroll.Scroll                 | yes; vertical 0.0% -> 8.8% |           1021.2 |           991.21 |                    1099 | clean   |
| selectAll / DemoText  | EM_SETSEL                         | yes; selection [0,21]      |            784.1 |           779.09 |                     895 | clean   |
| setValue / DemoText   | WM_SETTEXT                        | yes; Replaced safely       |            800.8 |           768.12 |                     887 | clean   |
| menu / DemoText       | WM_COMMAND(GetMenu/GetMenuItemID) | yes; Menu count: 0 -> 1    |            786.4 |           749.78 |                     906 | clean   |

Routes and readbacks match the spike. These clean receipts are 5-83 ms slower than its receipts; type is faster than the previous merged run's one clean 792.1 ms type receipt. The earlier merged action failures remain input-confounded, rather than failed routes.

**Contracts:** the complete `--contracts` run passed, including unchanged `setValue` returning `no_effect` (1699 ms wall time), unknown forced-route validation, ref invalidation and `no_background_launch`. All 18 contract/setup intervals and all 16 matrix intervals passed their monitors; maximum action/setup sampling gap was 6 ms. This completes the suite that previously stopped at the unchanged-value assertion.

**Covered capture:** the matrix produced 86 frames at 16.230 fps, 2,672,109 JPEG bytes and 85 distinct raw hashes; encode p50/p95 was 62.40/69.43 ms. Three subsequent `--capture-only` runs gave:

| Run | Frames / distinct raw hashes | Delivered fps | Encode p50 / p95 ms | Session s | Monitor |
| --- | ---------------------------: | ------------: | ------------------: | --------: | ------- |
| 1   |                      87 / 87 |        16.575 |       62.05 / 67.91 |     5.432 | clean   |
| 2   |                      87 / 87 |        16.575 |       61.82 / 67.93 |     5.434 | clean   |
| 3   |                      88 / 88 |        16.656 |       61.99 / 66.18 |     5.463 | clean   |

All captures were 506 x 563, JPEG quality 92, dropped=0, cursor/border off, with shared-format filenames. FPS uses the first-to-last presentation span; the five-second sleep does not make the full session exactly five seconds. Full capture monitors passed at approximately 200 Hz, maximum gap 7 ms for the matrix and 6 ms for the three repeats. These results reproduce the lower rate without owner input: about 20% below the spike's 20.860 fps, close to the previous merged run's 16.808 fps (encode 60.12/66.30 ms). Owner activity alone does not explain it.

Compared with `origin/native-spike-windows`, `windows/capture.rs` now uses shared frame names and temporary-file-then-rename writes instead of direct final-file writes, records arrival/encode timings and a shared summary, and uses shared protocol errors and fractional quality. WGC setup, surface copying, raw hash/mean calculation and JPEG encoding are unchanged. The timing covers copying, hashing, encoding and writing together; these measurements do not isolate a cause or establish that the merge caused the slowdown. Capture code was left unchanged.

**Demo:** the standard four steps completed with four verified receipts and 13 clean measured intervals; its full capture monitor was clean at 200 Hz, maximum gap 6 ms. The validated manifest contains 175 source frames over 11,181.730 ms. The unchanged compositor rendered `output.mp4`: **97,079 bytes, H.264 yuv420p, 720 x 800 at 30 fps, 336 frames, 11.200 s**. With ffprobe unavailable on PATH, the compositor and a full FFmpeg decode independently confirmed the frame count; FFmpeg reported the container duration. The spike had 241 source frames and a 97,637-byte, 331-frame, 11.033 s video. The previous merged run completed no four-step demo; its 159-frame capture-only render remains a separate check.

Artifacts: `%USERPROFILE%\screenplay-native-test\native-helper-clean`; contracts `run-1796341689028`, matrix `run-1796341717484`, captures `run-1796341813729`, `run-1796341834899`, `run-1796341860748`, demo `take-1796341760923`. Attempt logs, idle checks, monitor samples and `summary.json` preserve the measurements. All owned helper/fixture/monitor children exited. No real input, activation, elevation, lock, preview, owner-window content inspection or push occurred.

Still untested: lock-state transitions; other apps and safe background launches; AutoSetFocus on; popup capture; fallback selection/ScrollItem and ValuePattern routes on real apps; resize/minimize/high-DPI/multi-monitor capture; bounded backpressure/drop accounting; async-provider-specific verification. The capture slowdown's cause remains unresolved.

## Capture frame rate (2026-12-03)

The clean rerun's 16.6 fps came from the build, not from the capture code. The spike's workspace `Cargo.toml` set `[profile.dev] opt-level = 1`. The merge took the macOS side's file, which has no dev profile, so debug builds became unoptimised, and the Windows harness runs the debug build. Every frame goes through a per-pixel Rust loop that copies the content out of the padded surface and sums and hashes each channel, and unoptimised that loop takes most of the frame.

Five builds were measured on this PC with only the debug optimisation level changed (through `CARGO_PROFILE_DEV_OPT_LEVEL`), each with its own branch's harness and `--capture-only`. That gave three runs per build, 15 runs in all, in a rotating order, all after a 30 s idle check, with the same fixture executable. FPS is (frames − 1) over the first-to-last presentation span.

| Build | Source          | Debug opt-level    | FPS, mean (range)   | Frames  | Encode p50, ms |
| ----- | --------------- | ------------------ | ------------------- | ------- | -------------- |
| M0    | merged, c742662 | 0, as merged       | 17.58 (17.54–17.61) | 93      | 58.0–58.5      |
| M1    | merged          | 1                  | 21.45 (21.23–21.68) | 116–118 | 14.4–14.6      |
| M3    | merged          | 3                  | 21.52 (20.99–21.89) | 114–119 | 11.9–12.1      |
| S1    | spike, 029739c  | 1, its own setting | 22.10 (21.89–22.24) | 119–121 | —              |
| S0    | spike           | 0                  | 17.36 (17.30–17.42) | 91–92   | —              |

Both branches slow to about 17.5 fps without optimisation and run at 21–22 fps with it. Six more runs of the merged build, with temporary timing around each phase of the loop, gave these per-frame p50s in ms:

| Debug opt-level | Surface copy | Pixel loop | JPEG encode | Write and rename |
| --------------- | ------------ | ---------- | ----------- | ---------------- |
| 0               | 8.19         | 47.85      | 1.47        | 0.89             |
| 1               | 8.54         | 3.50       | 1.40        | 0.89             |

The loop is 13.7 times faster at opt-level 1, and the temporary-file-then-rename write costs under 1 ms. Opt-level 3 cuts encode p50 by another 2.5 ms but doesn't raise the frame rate. At opt-level 1 the helper finishes a frame in about 15 ms, and frames arrive about 48.6 ms apart (gap p50) in both branches' builds, so something outside the helper sets the rate, most likely the fixture's own repainting on a 33 ms WinForms timer. The merged build at opt-level 1 still ran 0.65 fps below the spike's, with ranges that don't overlap; [the remaining 0.65 fps](#the-remaining-065-fps) shows that this came from the fixture, not the helper.

M0 measured 17.6 fps here against 16.6 fps in the clean rerun shortly before (encode p50 58.5 against 62.0 ms). `native/Cargo.toml` now sets `opt-level = 1` for debug builds again.

Every step and capture monitor was clean. In two runs the full-run samples flagged the fixture as above its cover once, about 245 ms after `captureStop` returned. That is the monitor, not a raise: it counts a target as above the cover when its walk down the window stack meets the target before the cover, and at teardown the cover can close first. The fixture stayed at rank 286 of the stack, 287 during capture, with no input, pointer, foreground or focus change. There were no idle waits or repeated runs. Artifacts: `%USERPROFILE%\screenplay-native-test\capture-fps`.

### The remaining 0.65 fps

The fixture's animated panel wasn't double-buffered: each repaint cleared it to white and then drew the square, and WGC sometimes delivered a frame in between. Each frame's mean colour, from the run's `capture-stats.json`, matches either the painted panel or the cleared one. Over the three runs per build in the table above, M1 and S1 each captured 347 painted frames. The spike's extra frames were cleared ones, 13 against M1's 4 (M3 had 5, M0 2 and S0 none). Without them, over the time from `captureStart` to `captureStop` returning, M1 ran at 21.27 fps and S1 at 21.31.

The cleared frames didn't come back. 28 more runs alternated the two builds, using copies of the fixture that log every timer tick and paint. Between them they captured 3,244 frames, none of them cleared. Both builds ran at about 21.3 fps and captured about one frame per paint, while the fixture's 33 ms timer fired about every 47 ms and the system timer resolution stayed at 1 ms. Four of the runs held the cleared panel on screen for 200 µs on every paint to provoke cleared frames, and caught none, so it isn't known why only the first session caught them. Real apps that paint without double-buffering could show the same half-drawn frames in a recording.

The fixture's panel is now double-buffered, so the harness's frame rate counts only complete paints. The monitor also writes the cover's rank in the window stack, as `cover_rank`, `-1` when the cover isn't in it. It no longer reports targets above a cover it can't find, which removes the teardown flag, and `metrics` marks an interval invalid when the cover is missing. Artifacts: `%USERPROFILE%\screenplay-native-test\capture-fps\residual`.

The changed harness was checked on the same PC with the M1 build. Three `--capture-only` runs, with the flag before the folder, gave 116–117 frames at 21.42–21.49 fps, gap p50 and p95 48.62 ms, and every frame was a painted one. No sample in any run had a target above the cover. In each run the cover had closed for the last 21 samples, where the old monitor raised its false flag. `--contracts` passed. All ten matrix actions returned `ok` and `verified` with clean monitors, and the matrix's capture ran at 21.34 fps. An unknown flag stopped `measure.mjs` with `ERR_PARSE_ARGS_UNKNOWN_OPTION` before it made a folder. Artifacts: `%USERPROFILE%\screenplay-native-test\harness-fix`.
