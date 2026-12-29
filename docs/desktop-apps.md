# Desktop apps (Electron and native)

screenplay records Electron apps and native macOS or Windows desktop apps while you keep working on your machine.

## Electron apps

![Visual Studio Code recorded hidden in the background with native context menus, Command Palette zoom, and app menu picks](media/desktop-apps.gif)

screenplay starts the app binary with `--inspect-brk` and injects a main-process hook before app code runs. Every window stays hidden and paints off screen over CDP. The app never steals focus or shows on your display.

```ts
export default defineScenario(
  {
    name: "vscode-palette",
    app: {
      path: "/Applications/Visual Studio Code.app", // or "C:\\...\\Code.exe", or { mac, windows }
      args: ["--extensions-dir={profile}/extensions", "--disable-workspace-trust", "./demo"],
      window: "workbench",
    },
    viewport: { width: 1280, height: 800, deviceScaleFactor: 2 },
  },
  async (s) => {
    await s.waitFor(".monaco-editor .view-lines");
    await s.startRecording();
    await s.click(".monaco-editor .view-lines", { button: "right" });
    await s.menu("Command Palette...");
    await s.press("Escape");
    await s.menu("Go > Go to File...");
    await s.stopRecording();
  },
);
```

### Rehearse and check an Electron app

1. Check that the app permits inspection without launching it:

   ```bash
   npx screenplay doctor --app "/Applications/Visual Studio Code.app"
   npx screenplay setup --app "/Applications/Visual Studio Code.app"
   ```

   `setup --app` skips downloading Chromium because the Electron app ships its own.

2. Start a session and rehearse:

   ```bash
   npx screenplay session start --app "/Applications/Visual Studio Code.app" --app-arg ./demo
   npx screenplay do right-click ".monaco-editor .view-lines"
   npx screenplay do menu "File > Save"
   ```

### Details and limits for Electron

- **Fuse requirement:** Electron's `EnableNodeCliInspectArguments` fuse must stay enabled. VS Code, Cursor, and Beekeeper Studio leave it enabled. Apps that disable it (such as Discord) are refused before launch.
- **Isolation:** Each take runs with a clean temporary profile and deletes it afterwards. To record signed in, pass a prepared folder in `app.profile`. screenplay copies it per take and deletes the copy.
- **Menus:** Native macOS context menus are drawn by the compositor with the active row highlighted. App-menu picks appear as labels (`Go › Go to File...`). Renderer-drawn ARIA menus (such as VS Code on Windows) record directly from captured pixels.
- **Refused actions:** Popups, alerts, notifications, external links, file pickers, full screen, camera, microphone, and auto-updates are blocked so nothing reaches your screen. Use `s.upload()` for file inputs.
- **Window types:** Only `BrowserWindow` views are recorded. `BaseWindow` and `WebContentsView` are hidden but not captured. Tray icons still appear in the menu bar, and copy/paste uses the system clipboard.
- **Shortcuts and capture mode:** Shortcuts bound to native menu items must use `s.menu()`. Deterministic capture is refused for apps.

## Native desktop apps (macOS and Windows)

On macOS and Windows, the unified Blood `screenplay-engine` binary installs automatically through optional `@screenplay-video/native-*` packages. It drives an open window through macOS Accessibility or Windows UI Automation (`screenplay-engine native`). Frames come from ScreenCaptureKit or Windows.Graphics.Capture.

The window can stay covered behind other windows while you work. Leave it open, unminimized, and still during the take.

```ts
export default defineScenario(
  {
    name: "native-fixture",
    app: { bundleId: "dev.screenplay.native-fixture" },
    frame: { window: "native" }, // default for native takes: keeps the app's real title bar
  },
  async (s) => {
    await s.startRecording();
    await s.click({ id: "increment" });
    await s.type({ id: "name" }, "Hi", { instant: true });
    await s.setRange({ id: "volume" }, 75);
    await s.menu(["Actions", "Reset Count"]);
    await s.stopRecording();
  },
);
```

### Setup and rehearsal

1. Open the target app first.
2. Check permissions and helper status:

   ```bash
   npx screenplay doctor --app TextEdit
   ```

   On macOS, grant **Accessibility** and **Screen Recording** to the host app that `doctor` names (Terminal, VS Code, T3 Code, or Claude). Windows needs no permission prompts.

3. Rehearse by name, path, or macOS bundle ID:

   ```bash
   npx screenplay session start --app TextEdit
   npx screenplay look
   ```

   Over MCP, call `screenplay_start { app: "TextEdit" }`.

### Native verbs and background safety

- Targets accept `{ id }` (`AXIdentifier` on macOS, `AutomationId` on Windows) or `{ role, name }`.
- Background-safe verbs include `click`, `type`, `setValue`, `selectAll`, `setRange`, `increment`, `decrement`, `scroll`, and `menu`.
- Unsafe actions that move your real cursor or steal focus (hover, drag, context menus, raw shortcuts) fail with `no_safe_route`.
- On macOS, set `app.cua: true` (or pass `--cua`) to allow Cua Driver menu routes that can briefly activate the app.
- Native export skips automatic replay because it acts on your live open window. Reset your app state before running `dry-run` or `record`.
