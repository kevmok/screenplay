# Native apps on macOS and Windows

Status: researched and measured on 2026-12-02, in three test rounds on a Mac and a Windows 11 PC ("Thor"). Step 1 of the plan, Electron apps hidden, is built on the branch `electron-hidden` and passed on the Mac with VS Code 1.136.1. A review's seven findings are fixed there since: the window trap of "How it works" step 2 now rewrites each window's options in `_init`, before Electron's native show, or ends the app before a window whose options it can't see shows; pages are refused notifications, full screen, the camera and microphone, file dialogs and printing in every session; and cleanup lists the app's process tree before it quits, so helpers that outlive it are killed on Windows too. The fixture tests pass on the Mac; VS Code has not been run again since those fixes. Its Windows run with VS Code on Thor is next. Steps 2 to 4 are not started. This doc covers what we found, how it works, a plan, and the decisions still open. Linux is out of scope for now, because the people who make demo videos of desktop apps are mostly on macOS and Windows.

**Decided on 2026-12-02:**

- **A take must not interrupt the person using the computer.** By default it never moves the real pointer, types on the real keyboard, steals focus or raises a window over their work. Hover isn't required. Presses are, and context-menu presses if possible.
- **Cua Driver (trycua, MIT) is approved as a dependency,** wrapped behind our own interface and pinned, with telemetry and auto-update off. The later rounds showed our own calls do better than Cua in several places, so its role is narrower than first planned; see "Decisions for you".

## The idea

screenplay records web apps by driving Chromium through Playwright. An agent rehearses in the app and exports a scenario. A take then replays the scenario, and screenplay renders a video with the cursor, zooms, captions and redaction drawn in. The goal is the same flow for desktop apps on macOS and Windows.

That is feasible on both, because the part that makes the video good, the compositor, never touches the browser. It builds the video from two inputs: timestamped frames, and a log of events in the stage's coordinates (`src/schema/manifest.ts`, `src/layout-log.ts`). The events are mouse moves, clicks, keys, zooms and element boxes. A native take only has to produce those same two inputs.

## What changes

Chromium does four jobs for screenplay today. Each needs a replacement:

| Job                                                                    | Web today                       | Electron apps                                  | Native macOS                       | Native Windows                                      |
| ---------------------------------------------------------------------- | ------------------------------- | ---------------------------------------------- | ---------------------------------- | --------------------------------------------------- |
| **See** the app: list elements with role, name and box, find one, wait | Chromium's accessibility tree   | The same, over CDP                             | The accessibility API (AX)         | UI Automation (UIA)                                 |
| **Act**: click, type, drag, press keys                                 | Playwright's mouse and keyboard | The same, over CDP                             | Accessibility actions              | UIA patterns and control messages                   |
| **Record** frames                                                      | CDP screencast                  | The same                                       | ScreenCaptureKit                   | Windows.Graphics.Capture                            |
| **A private screen and mouse**                                         | Headless Chromium has its own   | Windows kept off screen by a main-process hook | None in your session; a VM has one | None in your session; a child session or VM has one |

Everything else stays shared: scenarios, journals, the manifest, the compositor, looks, outputs and the MCP server.

## Three ways to run an app

The tests sorted apps and actions into three modes:

|                             | Electron, hidden                                                                                        | Native, in your session                                          | Native, isolated                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| What it is                  | The app's own Chromium, driven over CDP, with its windows kept off screen by a hook in its main process | Accessibility actions sent to an app running behind your windows | The app runs in a VM or a second Windows session with its own mouse and keyboard |
| Click, type, select, scroll | Yes                                                                                                     | Yes, with the right call per app                                 | Yes                                                                              |
| Menu commands               | Yes                                                                                                     | Windows yes. Mac only with a brief focus change                  | Yes                                                                              |
| Hover, drag, context menus  | Yes                                                                                                     | No                                                               | Yes, in theory; not tested                                                       |
| Interrupts you              | Never, measured on both OSes                                                                            | No, except the Mac menu focus change                             | No, once set up; not tested                                                      |
| Setup                       | None                                                                                                    | macOS needs two permission grants                                | A VM image, or Windows child sessions enabled once as admin                      |
| Which apps                  | Electron apps that leave the inspect fuse on, such as VS Code and Cursor                                | Any app with a usable accessibility tree                         | Any app                                                                          |

## Electron apps, hidden

### How it works

screenplay launches the app's own binary with `--inspect-brk=0 --remote-debugging-port=0`, plus a temporary `--user-data-dir` (and, for VS Code, `--extensions-dir`). It connects to the Node inspector, and at "Break on start", before any app code runs, evaluates a hook in the main process:

1. **macOS:** `app.setActivationPolicy('prohibited')`. AppKit then refuses every activation, including the one Electron makes inside `BrowserWindow.show()`.
2. **A getter on `Object.prototype.paintWhenInitiallyHidden`.** Electron reads that window option before it reads `show`, and apps almost never set it, so the lookup reaches the prototype. The getter sets `show: false` on the app's own options object. The window is then created hidden and keeps painting. (A window that is shown and then hidden stops painting: 0 frames in 3 seconds. That's why the hook has to act at construction.)
3. **No-ops** for `show`, `showInactive`, `focus`, `moveTop`, `maximize`, full screen and `setAlwaysOnTop` on `BrowserWindow.prototype`, and for `app.focus`, `app.show` and `app.dock.show`.
4. **Native menus are recorded, not shown.** `Menu.prototype.popup` stores the menu and its position. screenplay picks an item by calling its `click` from the main process. App-menu items are clicked the same way.

The hook patches shared classes and prototypes, so it works whether the app loads Electron with `require` or with static ESM imports. VS Code has 37 static `from "electron"` imports. Then screenplay attaches to the window's page over CDP. From there, the existing pipeline works unchanged: inventory, selectors, input, screencast and compositor.

The prototype here is a 40-line script, `~/screenplay-native-test/round3-electron-hidden/hook-brk.js`, plus a CDP runner beside it.

### Measured

Every run had a watchdog that killed the app the moment it became frontmost or showed a window. It sampled every 10–50 ms on the Mac and at about 145 Hz on Windows. It never fired once the hook was in place. The test apps do the worst things an app can: a window shown by default, then `win.focus()` and `app.focus({ steal: true })`. The test apps' binaries were renamed, so Electron treats them as packaged apps.

| Check                              | Test app, macOS                  | VS Code 1.136.1, macOS                                                       | Test app, Windows 11                        |
| ---------------------------------- | -------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------- |
| App became frontmost or took focus | Never                            | Never                                                                        | Never                                       |
| App window on screen               | Never                            | Never                                                                        | Never (invisible, unfocused, opacity 0)     |
| Pointer moved                      | No                               | No                                                                           | No                                          |
| CDP screencast                     | 274 frames in 3 s, all different | 191 frames during the action run (frames only arrive when content changes)   | 287 frames in 3 s, all different            |
| Click                              | Yes                              | Yes (editor)                                                                 | Yes                                         |
| Type                               | Yes                              | Yes (text in the document, tab marked unsaved)                               | Yes                                         |
| Hover                              | Yes                              | Yes ("Explorer (⇧⌘E)" tooltip)                                               | Yes                                         |
| HTML drag and drop                 | Yes                              | Not tried                                                                    | Yes                                         |
| Renderer shortcut                  | n/a                              | Yes (Cmd+Shift+P opened the Command Palette)                                 | n/a                                         |
| App menu item                      | Yes                              | Yes, with the hidden window reported as focused during the click             | Yes                                         |
| Native context menu                | Recorded, item clicked           | The editor's real menu recorded; "Command Palette..." picked; palette opened | Recorded ("Mark red", "Copy"), item clicked |

On Windows, turning off Chromium's native occlusion check (`CalculateNativeWinOcclusion`) changed nothing: the hidden window painted either way.

### Windows integration validation (2026-12-03)

On Thor (Windows 11 Pro build 26200, 100% desktop scaling), the integrated hidden-app path recorded VS Code 1.149.0 / Electron 43.8.13 at 1280x800, with a fresh profile and extensions directory. The full scenario typed in an editor, hovered Explorer, opened the Command Palette by shortcut and context menu, and picked Go > Go to File. VS Code's Windows menus were ARIA renderer menus, so the implementation now drives and logs those as well as native Electron menus. Renderer menu pixels come from the screencast, without a duplicate compositor overlay.

The take contained 993 frames and 896 distinct SHA256 hashes. The 2,674,195-byte MP4 decoded to 1,198 frames over 19.97 seconds. The external watchdog collected 3,589 samples over 26.0 seconds (138 Hz average, 200 Hz target, 29.5 ms maximum scheduling gap), with no visible app window, new visible console, or foreground violation. All observed app processes and the temporary profile were gone afterward. A separate rehearsal passed right-click, app-menu selection while the context menu was still open, and session stop. Killing a fixture's runner also exercised the Windows parent watch: all five Electron processes exited without a visibility or focus violation; its crash-left profile required manual deletion.

Windows fixes included versioned runtime discovery and bundled Electron version reporting, non-client size rounding at forced 2x scale, waiting for the compositor after sizing, hidden session-daemon spawn, and graceful session shutdown over RPC (Windows SIGTERM terminates Node without running finalizers). The fixture also exercised explicit-show, unobservable window-options refusals, jump-list/recent-document guards, dialogs and notifications.

These observations cover the tested Electron APIs and apps. The watchdog samples desktop-intersecting top-level windows and foreground ownership; it does not inspect taskbar, tray or notification-center contents, or prove that arbitrary native addons and child programs cannot affect them. Very short events can fall between samples. Other display scales, monitors, signed-in owner profiles and other installed apps were not tested in this validation. Evidence is in `%USERPROFILE%\screenplay-native-test\e1-win\results.md` on Thor.

### Without the hook

Driving Electron through plain Playwright (round 2, both OSes) showed why the hook is needed:

- **The window still appears.** On the Mac, `showInactive` kept your app frontmost but put the test window above your windows. On Windows, the launch didn't take the foreground, because Windows blocks a background launch from doing that, but the window was on screen.
- **A native right-click opens a real menu** on your screen, and CDP can't pick its items.
- **Native menu shortcuts don't fire** over CDP (Ctrl+I or Cmd+I bound to a menu item), on either OS. Renderer shortcuts do.
- **Everything else worked while covered:** click, hover, type, select-all, in-page context menus, scroll, slider drag and list reordering. Recording kept running while minimized, at about 294 frames per 3 s, with or without Chromium's anti-throttling switches. On Windows, Playwright's hover, scroll and drag timed out while the window was minimized, because they wait for the element to be visible.
- **Cua is worse here.** Its `launch_app` refuses the `--remote-debugging-port` flag, and its focus guard failed on its own Electron test app: the app was frontmost for about 1.6 s.

### Limits

- **The inspect fuse.** The hook needs `--inspect-brk`, which Electron's `EnableNodeCliInspectArguments` fuse controls.
  - It's on in VS Code, Cursor, Beekeeper Studio, Cabinet and Paper (on the Mac), and in Mobalytics (on Windows).
  - It's off in T3 Code (on both), Discord and Grok Bot.
  - Apps with it off can still be driven over `--remote-debugging-port`, unless they strip that flag too (Figma, Claude desktop). But their windows show, so they need isolated mode or the owner's consent.
  - Cursor 3.32 and later rejects debug flags in its own code. That wasn't retested.
- **A second copy with its own profile starts signed out.** Recording a signed-in app means quitting the user's copy, or signing in once to a demo profile and reusing it hidden. Neither is tested. Apps that allow only one instance (`requestSingleInstanceLock`) hand off to a running copy unless the profile differs; that isn't tested either.
- **Native menus are never drawn,** so the video wouldn't show them. The hook knows the items and where the menu opened, so the compositor can draw them.
- **Native dialogs** (open, save, message boxes), notifications and tray icons aren't handled yet.
- **The Dock icon may blink.** On the Mac the first monitor sample showed the app as a regular app for under 50 ms before the policy changed. Nobody has checked it by eye.
- **The original spike did not test VS Code on Windows.** The integrated branch's later Windows validation is recorded above.
- **WebView2 apps** (Tauri, Wails and many .NET apps on Windows) take `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222` and `connectOverCDP`, but nothing hides their window. They're untested. Tauri on macOS uses WKWebView, so it goes through the native path.
- **Deterministic capture (BeginFrame) doesn't carry over.**

## Native apps, in your session

### Through Cua Driver (round 1)

Cua Driver 0.72.0 in background mode drove TextEdit and Finder on the Mac, and Calculator, Notepad, Character Map, Explorer and Cua's Electron test app on Windows. The owner kept working throughout. Each action ran with the app partly covered, then fully covered; on the Mac, a third run used Cua's virtual display. A monitor sampled the pointer, frontmost app, focus and window order at 170–200 Hz. Each effect was checked by reading the app's state back.

| Action                     | macOS                                                                                                                                  | Windows                                                                                                                                    |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Click a control by element | Works when covered                                                                                                                     | Works when covered, in all five apps                                                                                                       |
| Click by pixel             | Refused where the point is covered (`target_occluded`)                                                                                 | Works in Calculator, Character Map and Electron. Notepad's Bold silently did nothing                                                       |
| Type into a field          | Works when covered and on the virtual display                                                                                          | Works in Notepad and Explorer's search. Character Map reported success but nothing appeared. Electron refused                              |
| App menu command           | Works through `invoke_menu`. The menu shows on screen for a moment                                                                     | Works in Calculator, Notepad, Explorer and Character Map                                                                                   |
| Keyboard shortcut          | Works when it's a menu item's shortcut, such as Cmd+A                                                                                  | Mostly fails. Ctrl+A was refused in Notepad, did nothing in Explorer, and typed "a" in Character Map                                       |
| Right-click, pick an item  | The menu opens. Picking Copy wasn't verified                                                                                           | Calculator: no menu. Notepad: the menu opens beside the owner's real pointer, outside the covered window. Explorer: opens, pick unverified |
| Scroll                     | Works in TextEdit                                                                                                                      | Works in Explorer and Character Map. Electron refused                                                                                      |
| Disturbance                | The pointer and frontmost app never changed. Menus, shortcuts and right-clicks gave the test app accessibility focus for 55–95 ms each | The pointer, foreground window and focus never changed, and the test window was never raised, across 61 intervals with no user input       |

Round 2 added Cua's AppKit and SwiftUI test apps and Calculator on the Mac. Element clicks and typing worked in all three. A pixel click worked in SwiftUI and Calculator, where Cua turned it into an accessibility press, and did nothing in AppKit. Slider drags changed nothing in AppKit or SwiftUI.

### With our own calls (rounds 2 and 3)

These are the direct OS calls a helper of ours would make. Each targeted a case where Cua failed or interrupted:

| Case                            | Our call                                              | Result                                                                                                                                                                                                 |
| ------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Select all, TextEdit (Mac)      | Set `AXSelectedTextRange`                             | Worked, with no menu and no shortcut                                                                                                                                                                   |
| Press a key, Calculator (Mac)   | `AXPress` on the button                               | Worked                                                                                                                                                                                                 |
| Type, TextEdit, covered (Mac)   | `CGEventPostToPid` with letters                       | Worked                                                                                                                                                                                                 |
| Cmd+A, TextEdit (Mac)           | `CGEventPostToPid`, or `AXUIElementPostKeyboardEvent` | No effect                                                                                                                                                                                              |
| Select All menu item (Mac)      | `AXPress` on the menu item, without opening the menu  | Returned success, no effect. Cua's `invoke_menu` worked, with its focus change                                                                                                                         |
| Select all, Notepad (Win)       | `TextPattern.DocumentRange.Select()`                  | Worked, 9 ms, no disturbance (Cua's Ctrl+A was refused)                                                                                                                                                |
| Select all, Character Map (Win) | `EM_SETSEL(0, -1)` on the RichEdit control            | Worked, 9 ms, no disturbance (Cua's Ctrl+A typed "a")                                                                                                                                                  |
| Type, Character Map (Win)       | `WM_SETTEXT` on the same control                      | Worked, 8 ms, no disturbance (Cua reported success with no text)                                                                                                                                       |
| Type, Notepad (Win)             | `ValuePattern.SetValue`                               | The text appeared, but foreground and focus moved to a Notepad window both times, and once it raised the window. The owner was typing then, so the cause isn't certain. Treat it as unsafe until rerun |
| Press a button, Windows         | UIA `Invoke` with `AutoSetFocus` off                  | Not measured: the test couldn't start a separate Calculator                                                                                                                                            |
| Set a slider (both)             | `AXIncrement`, `RangeValuePattern.SetValue`           | Not measured: no slider in the apps at hand                                                                                                                                                            |

On the Mac in round 2, macOS wouldn't report which app had accessibility focus (`AXFocusedApplication` returned no value). So it's still unmeasured whether our own Mac calls avoid the 55–95 ms focus change.

### Drag

- **Electron:** HTML drag and drop works hidden on both OSes, through CDP's drag interception (the way Playwright does it). Slider drags and list reordering work while covered.
- **Native, in your session:** no route worked. Cua's slider drags changed nothing on the Mac, and its drag on its Electron test app on Windows was refused. A slider can be set directly instead (`AXIncrement`, `RangeValuePattern`), which isn't measured yet. A real drag, such as moving a file, reordering a list or drawing, needs isolated mode.

### Recording

- **Covered windows keep drawing and can be captured on both OSes.**
  - On the Mac, our ScreenCaptureKit probe captured a fully covered window with the cursor hidden, at 54–60 frames per second.
  - On Windows, our Windows.Graphics.Capture probe captured a fully covered Electron window: 96 frames in 3 s, all different, at 626×473. The probe's frame rate wasn't tuned.
- **Minimized windows give no frames,** on either OS, because the app stops drawing. CDP screencast is the exception: it keeps going for Electron.
- **Windows capture border and cursor.** Setting `IsBorderRequired` and `IsCursorCaptureEnabled` to false was accepted and read back false, with no consent request (`RequestAccessAsync`). Nobody has yet looked at the screen during a capture to confirm that the yellow border stays away. `%USERPROFILE%\screenplay-native-test\border-check.ps1` on Thor does that check, for the owner to run while watching.

### Lessons

- **The core demo verbs work in the background on both OSes:** click a control, type into a field, select, choose a menu command and scroll. Most scenes in a product demo use only these.
- **Shortcuts should become direct calls or menu commands.** A step like Ctrl+A becomes a selection call; Ctrl+S becomes `s.menu(["File", "Save"])` where the app has that menu, and is flagged where it doesn't.
- **Hover, drag and context menus can't be made safe in your session.** On Windows a context menu opens on your screen, near your pointer. On the Mac the app takes focus while it opens. No library gets around this; they all use the same OS calls.
- **No reply can be trusted alone.** Cua and the OS APIs both reported success with no effect. A take has to check each step's effect and stop when it's missing.
- **The Mac virtual display isn't free.** Cua's `agent_display` makes only 1x displays, and creating one moved one of the owner's windows up 160 points. It also shares your mouse and keyboard, so it isn't isolation.

## Native apps, isolated

Hover, drag and context menus need an app that runs with its own pointer and keyboard. None of these options has been tested yet:

| Option                                                                       | OS      | What it gives                                                                                                                                     | Cost and caveats                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Child session**                                                            | Windows | A second desktop for the same user, with its own input, behind an RDP control that can stay hidden. Power Automate's "picture in picture" uses it | Windows 11 Pro, admin once to enable. Unverified: capture inside it while its host is hidden, and a host window that never flashes                                                                                                                             |
| **Hyper-V VM**                                                               | Windows | A full private Windows                                                                                                                            | The app is installed and signed in again inside it. A Windows guest license                                                                                                                                                                                    |
| **Windows Sandbox**                                                          | Windows | A disposable Windows                                                                                                                              | Starts empty every time, so sign-ins don't last                                                                                                                                                                                                                |
| **macOS VM: Lume** (MIT, from Cua), **VirtualBuddy** (BSD), **UTM** (Apache) | macOS   | A full private macOS. Retina works: the virtualization framework takes a pixel density                                                            | Tens of GB per image, sign-ins and permission grants inside the guest. Apple allows two extra macOS copies for development, testing and personal non-commercial use; recording marketing videos may not count. Tart is source-available (FSL), not open source |
| **Second macOS user via Screen Sharing**                                     | macOS   | A separate desktop on the same Mac                                                                                                                | Plausible, unverified on macOS 26. The licence fit is unclear                                                                                                                                                                                                  |

These aren't isolation: a virtual display or virtual monitor (same mouse and keyboard), a second Windows desktop object (`CreateDesktop`, with no input of its own), and ordinary Remote Desktop to another user on Windows Pro (it locks the owner's session).

Recording happens inside the guest or child session, with the same ScreenCaptureKit or Windows.Graphics.Capture helper, so frame and event times share one clock. Inside it, real input is fine: nobody else is using that pointer.

## How it would be built

### Electron: no helper

The Electron path needs no native code. screenplay's Node process talks to the Node inspector and to CDP over WebSockets, as it already does with Chromium. The new work sits beside `src/browser.ts` and `src/runner/session-daemon.ts`:

- a session that starts by launching an app, not by opening a URL;
- the hook, with a check that it ran: the app's windows report hidden and unfocused, and the options trap fired;
- a fuse check, so an app that can't take the hook fails before the take instead of showing its window;
- native menus drawn by the compositor, from the recorded items and position;
- a profile: temporary by default, or a named demo profile.

### Native: one helper, in Rust

Node can't call ScreenCaptureKit, UI Automation or the input APIs directly. So screenplay would ship a small helper, `screenplay-native`, built once for each OS and CPU. screenplay starts it as a child process and talks to it over stdin and stdout with JSON lines. The helper writes frames straight into the take folder, so no video passes through Node.

```
screenplay (Node)                          screenplay-native (Rust, one build per OS and CPU)
  scenario, journal, MCP  ── commands ──▶    see and act: AX / UIA calls, one allowlisted route per verb
                          ◀── events ────      (Cua Driver behind the same interface where it passes)
  compositor  ◀── frames in the take folder ── record: ScreenCaptureKit / Windows.Graphics.Capture
```

- **Rust fits both OSes.** Each capture API has a maintained MIT binding: `screencapturekit` 12.0.0 for macOS, and `windows-capture` 2.0.1 or the `windows` crate directly for Windows. The helper ships as optional npm packages, one per platform, the way esbuild ships its binary.
- **Acting:** each verb has one route per OS, chosen because it passed the no-interruption check. There's no fallback to real input. For example, select-all is `AXSelectedTextRange` on the Mac, and `TextPattern` or `EM_SETSEL` on Windows. A verb with no safe route for that app fails before the take, and names the isolated mode.
- **Cua Driver** sits behind the same interface, for verbs where our own call fails and Cua's passes the same check. A Mac menu command is the current example. It also stays useful for rehearsal, where a brief focus change matters less.
- **The same helper runs inside a VM or child session** for isolated takes. There, it may use real input.

### What a scenario would look like

It uses the same verbs as the web, with an app in place of a URL:

```ts
export default defineScenario(
  {
    name: "new-note",
    app: { mac: "com.example.Notes", windows: "C:\\Program Files\\Notes\\Notes.exe" },
    viewport: { width: 1280, height: 800 },
  },
  async (s) => {
    await s.launch();
    await s.startRecording();
    await s.click({ role: "button", name: "New note" });
    await s.type({ role: "textbox", name: "Title" }, "Launch plan");
    await s.menu(["File", "Export…"]);
    await s.selectAll({ role: "textbox", name: "Title" });
  },
);
```

### The contract

One TypeScript interface, implemented by the helper on each OS:

```ts
interface NativeDriver {
  capabilities(): Promise<Capabilities>; // permissions, which app holds them, safe routes per verb
  setupStage(spec: { app: AppSelector; window?: WindowSelector; size: Size }): Promise<Stage>;
  inventory(scope: Scope, budget: Budget): Promise<{ nodes: InventoryNode[]; complete: boolean }>;
  resolve(selector: NativeSelector): Promise<Resolved>; // exactly one match, or a typed error
  act(
    target: Resolved | StagePoint,
    action: NativeAction,
    opts: { mode: "background" | "isolated"; path?: TimedPath },
  ): Promise<Receipt>; // the route used, and the effect it verified
  wait(predicate: Predicate, opts: { timeoutMs: number; stableMs?: number }): Promise<WaitResult>;
  track(
    targets: NativeSelector[],
    hz: number,
  ): AsyncIterable<{ t: number; rects: (Rect | null)[] }>;
  capture(opts: CaptureOptions): Promise<TakeCapture>; // the same TakeCapture as src/runner/capture.ts
  restore(): Promise<void>;
}
```

- **Selectors** name the app and window, then the element. The element is named by a developer id where one exists, otherwise by role and name. The developer id is AXIdentifier on macOS and AutomationId on Windows, the native counterpart of a `data-testid`. Exported scripts never contain snapshot refs or handles.
- **Coordinates.** macOS reports points and Windows reports physical pixels. The helper converts both into the stage. The window stays pinned for the whole take; a window that moves stops the take.
- **The look.** The capture includes the real title bar, so a native take defaults to `window: "native"`: keep the captured window, mask its corners, and add screenplay's shadow and background.
- **Redaction fails closed.** If a tracked box goes stale, the helper blurs a wider area rather than let the secret show.

## Platform notes

- **macOS permissions are the main first-run risk.** Native mode needs Screen Recording and Accessibility. They attach to whichever app launched screenplay, such as Terminal, VS Code, T3 Code or the Claude app, not to screenplay itself, and macOS 15 and later asks again from time to time. A command-line child of T3 Code captured with no prompt. `screenplay doctor` has to check both grants and say which app holds them. The Electron path needs neither.
- **Capturing one app at a time keeps everything else out** on the Mac: notifications, the Dock and other apps can't reach a take. Whether the app's own menus and sheets appear needs a display-bound filter with child windows. That's still to test.
- **Reading accessibility in-process is fast:** 0.04–0.05 ms per element box on the Mac, against 63 ms per call through agent-desktop's CLI. Per-frame box tracking needs a long-lived helper.
- **Windows needs no permission prompts** for UIA or capture, but it needs a signed-in, unlocked desktop. An app running as administrator can't be reached from a normal process.
- **Windows display scaling** (125%, 150%) and negative monitor origins have to be tested. Thor runs at 100%.

## Plan

Each step ends in something that works on its own.

1. **Electron, hidden, on both OSes.** Built on the Mac, 2026-12-02 (branch `electron-hidden`).
   - Built: an `app` config key; the hook (activation policy, the hidden-window trap, the guards, profile isolation, the single-instance lock, fake popups, sizing, a 50 ms window guard, and an exit when screenplay's process is gone); the launcher, with the fuse check before anything starts and a teardown that quits the app and kills its process tree on every exit; takes, dry runs, rehearsal sessions, `do right-click` and `do menu`, the journal's export, MCP and code mode, explore and find on an app's window, `setup` and `doctor --app`; native menus as `menuOpen`, `menuPick` and `menuClose` events, drawn by the compositor; unit tests, and end-to-end tests on a fixture app with the interlock.
   - One change from the design here: the hook holds the app's `ready` event until screenplay has attached, not its window loads. A window whose load is held has no renderer, and DevTools reports a target with no renderer as crashed, so Playwright dropped the page as it attached. Playwright's own Electron launcher holds `ready` the same way.
   - Measured on the Mac with VS Code 1.136.1 (Electron 42.10.0) and the watchdog: ready hidden 0.5 s after it started, quit in 0.2 s, 595 frames over an 18.9 s take, rendered in 6 s; the editor's real context menu (29 items) picked, and an app-menu command run. The watchdog never fired: no window of the app on screen, and the app never frontmost.
   - Next: the same VS Code take on Thor, which needs VS Code installed there. Untested on Windows: resolving an `.exe`, reading its fuse, the process tree killed with `taskkill /T /F`, the DevTools port read from the profile's `DevToolsActivePort` when the app prints nothing, the jump-list and user-task guards, and every step of a take.
   - Done when VS Code records on both OSes with its windows never on screen.
2. **Native spike, in your session, on both OSes.**
   - The helper captures the window and runs the safe verbs: click by element, type, select, menu command, scroll, set a slider. Each verb is compared with Cua's version under the same monitor. The targets are TextEdit and Calculator on the Mac, and Notepad and Calculator on Windows.
   - It also answers these questions:
     - Does a UIA `Invoke` with `AutoSetFocus` off leave focus alone?
     - Does a Mac menu command work without the focus change, and does a key the owner types during that change reach their own app? `~/screenplay-native-test/round2/keystroke-test.sh` is ready for this, with the owner away.
     - Do menus and sheets appear in the capture?
     - Does the Windows capture border show?
   - Done when a native take on each OS renders through the unchanged compositor while the owner keeps working.
3. **Isolated spike.**
   - A Windows child session on Thor, then a macOS VM (Lume or VirtualBuddy). The helper runs inside, with real hover, drag and context menus, while the owner types and moves the mouse.
   - Done when an isolated take records with no change on the owner's screen, and the startup time is known.
4. **Native product.**
   - The `NativeDriver` interface, a rehearsal inventory in screenplay's format (MCP and CLI), `doctor` checks, signed binaries, docs and skills, and recipes for VM and child-session takes.

Not in this plan: Linux, and iOS and Android simulators.

## Risks

- **The Electron hook relies on Electron internals:** the order in which it reads window options, and `BrowserWindow.prototype._init`. A new Electron release can break it. The hook's own check (windows hidden, options trap fired) must stop a take before anything shows, and the fixtures should run against each new Electron major.
- **Apps turn the inspect fuse off.** Discord, T3 Code and Grok Bot already have, and more may follow. The hidden path may cover fewer third-party apps over time. It's strongest for apps the user builds.
- **Accessibility coverage varies by app.** Chromium trees can take 10–25 s to switch on the first time. SwiftUI trees don't mirror the view tree, and canvas or custom-drawn apps have thin trees. Each target app needs a coverage check.
- **Background support varies by app and by verb.** A step with no safe route has to fail clearly before the take, not silently during it.
- **Isolation setup is real work.** A child session needs admin once and a hidden RDP host; a Mac VM needs tens of GB and a sign-in inside it. Apple's licence may not cover commercial recording in a VM.
- **Cua Driver's defaults.** Its installers turn on telemetry, add PATH entries, offer to edit agent configurations, and on Windows register an autostart task. screenplay has to install or bundle it without any of those. It also ships several releases a day, so pin it.
- **Licensing.** Copy nothing from Cap's recorder or renderer (AGPL), OBS (GPL), AutoHotkey (GPL) or Cua's perception extension (AGPL). Cap's capture crates are MIT.

## Decisions for you

1. ~~A Windows machine.~~ Settled: Thor.
2. ~~Input default for takes.~~ Settled: background, never real input in your session.
3. **Order.** Recommended: Electron hidden first. It covers hover, drag and context menus with no interruption, and needs no native helper.
4. **Cua's role.** Recommended: our own calls first, and Cua behind the same interface only for verbs where it passes the no-interruption check. The alternative is Cua as the main backend, as first planned.
5. **Native hover, drag and context menus.** Recommended: only in isolated mode. The alternative is to allow the Mac's brief focus change for context menus in your session.
6. **Test setup on your machines:**
   - Install VS Code on Thor for the Windows hook test.
   - Enable child sessions on Thor (admin once).
   - Later, a macOS VM image of tens of GB.

## Tools considered

Three research passes and the test rounds covered these:

| Tool                                        | What it is                                                                                                | Verdict                                                                                                                                                                    |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Cua Driver** (trycua, MIT)                | Rust. Background input per toolkit on both OSes, TypeScript bindings and MCP                              | Measured. Good for clicks, typing, menus and scroll. Interrupts on Mac menus and Electron launch; some false successes                                                     |
| **agent-desktop** (Vercel Labs, Apache-2.0) | Rust. AX and UIA, a CLI, an MCP server and a C library. 1.4.0, 2026-12-01                                 | Not run. Its headless mode refuses anything that would open a popup or need real input, and turns `AutoSetFocus` off: the closest contract to our rule, with less coverage |
| **Peekaboo** (MIT)                          | macOS. Background clicks, menus and window-routed events                                                  | Not run. Its keyboard preparation uses the same private activation as Cua                                                                                                  |
| **amcu** (MIT)                              | macOS. Window-routed events for covered pixels, and a virtual-display "stage"                             | Not run. Worth a look for covered pixel clicks. Its stage shares your mouse                                                                                                |
| Ghost OS, mediar macos-use, Hammerspoon     | macOS automation                                                                                          | They activate the app or move the pointer as a fallback. mediar's server is BSL                                                                                            |
| Terminator, Windows-MCP, FlaUI, pywinauto   | Windows UIA wrappers                                                                                      | Their generic click and type use real input. Their explicit pattern calls are the same UIA calls we'd make                                                                 |
| WinAppDriver, Appium WinCore, NovaWindows   | Windows test drivers                                                                                      | They need a dedicated desktop. Useful inside isolation, not in your session                                                                                                |
| Pen and touch injection                     | Windows synthetic pointer                                                                                 | Routed by screen position, so it hits whatever covers the app, and it can activate it                                                                                      |
| **Lume, VirtualBuddy, UTM, Tart**           | macOS VMs                                                                                                 | Candidates for isolated mode (see above)                                                                                                                                   |
| Codex computer use                          | OpenAI's closed runtime                                                                                   | Can't be shipped. Its design matches screenplay's                                                                                                                          |
| OpenCode                                    | Its `browse` tool is browser-only; desktop control was closed as "not planned" (anomalyco/opencode#61558) | Nothing to build on                                                                                                                                                        |

## Sources

All measurements are outside the repo:

- **The Mac:** `~/screenplay-native-test/`
  - `results.md`: round 1, Cua.
  - `round2/results.md`: Playwright Electron, Cua's fixtures, our own AX calls.
  - `round3-electron-hidden/results.md`: the hook, with `hook-brk.js`, the runners and the watchdog.
  - `research/mac-alternatives.md` and `research/windows-alternatives.md`: the tool and isolation research, with links.
  - `thor-copies/`: a copy of Thor's round 2 and 3 results.
- **Thor:** `%USERPROFILE%\screenplay-native-test\`
  - `results.md`: round 1.
  - `round2\results.md`
  - `round3-electron-hidden\`
  - `round3-direct\`
  - `round3-capture\`
- **Cua Driver's own guides,** at tag `cua-driver-rs-v0.72.0` in `libs/cua-driver/rust/Skills/cua-driver/` of trycua/cua: `MACOS.md`, `WINDOWS.md`, `RUNTIME.md` and `RECORDING.md`.
