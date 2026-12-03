// A test app that does the worst an app can to the person at the computer: a window shown by
// default, then focus() and app.focus({ steal: true }), its own userData path, a single-instance
// lock, and on request a link, a dialog, a notification and a global shortcut.
//
// The interlock: it refuses to make a window unless screenplay's hook is in place, so a hook that
// failed can never show a window or take focus while someone is working.
const {
  app,
  BrowserWindow,
  Menu,
  ipcMain,
  shell,
  dialog,
  Notification,
  globalShortcut,
} = require("electron");
const path = require("node:path");

// Opt-in modes, comma-separated in SCREENPLAY_FIXTURE_MODE, for the tests of what an app can ask:
// - explicit-show: the window's options ask for it to show, at full opacity, with
//   paintWhenInitiallyHidden set, and a BaseWindow asks the same, in full screen.
// - own-options: the window's options also set each key in SCREENPLAY_FIXTURE_OWN (JSON), so
//   none reaches a getter on Object.prototype.
// - no-prototype: the window's options have no prototype.
const mode = new Set((process.env.SCREENPLAY_FIXTURE_MODE || "").split(","));

const hooked =
  globalThis.__screenplay?.hooked === true &&
  BrowserWindow.prototype._init.__screenplay === true &&
  BrowserWindow.prototype.show.__screenplay === true &&
  app.focus.__screenplay === true;
if (!hooked) {
  console.error("INTERLOCK: screenplay's hook is missing, so no window is made.");
  process.exit(3);
}

app.setPath("userData", path.join(app.getPath("temp"), "screenplay-fixture-own-profile"));
app.requestSingleInstanceLock();

/** The main window's options, as the mode asks. */
const windowOptions = () => {
  const options = {
    width: 800,
    height: 600,
    title: "screenplay fixture",
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  };
  const loud = { show: true, opacity: 1, paintWhenInitiallyHidden: true };
  if (mode.has("explicit-show")) return { ...options, ...loud };
  if (mode.has("own-options"))
    return { ...options, ...loud, ...JSON.parse(process.env.SCREENPLAY_FIXTURE_OWN || "{}") };
  if (mode.has("no-prototype")) return Object.assign(Object.create(null), options, loud);
  return options;
};

app.whenReady().then(() => {
  // Grants every permission, as an app that trusts its own pages does. screenplay still refuses
  // the ones that reach the screen, and hands this the rest.
  const asked = [];
  const { session } = require("electron");
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    asked.push(`request ${permission}`);
    callback(true);
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => {
    asked.push(`check ${permission}`);
    return true;
  });
  ipcMain.handle("asked", () => asked);
  if (mode.has("explicit-show")) {
    const { BaseWindow } = require("electron");
    new BaseWindow({
      width: 320,
      height: 200,
      show: true,
      opacity: 1,
      paintWhenInitiallyHidden: true,
      fullscreen: true,
    });
  }
  const win = new BrowserWindow(windowOptions());
  const run = (js) => win.webContents.executeJavaScript(js);
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(process.platform === "darwin" ? [{ role: "appMenu" }] : []),
      { role: "editMenu" },
      {
        label: "&Test",
        submenu: [
          {
            label: "Increment",
            accelerator: "CmdOrCtrl+I",
            click: () => run("window.__state.menu++"),
          },
          {
            label: "More",
            submenu: [{ label: "Mark blue…", click: () => run("window.__state.blue = true") }],
          },
          { label: "Not now", enabled: false, click: () => run("window.__state.disabled = true") },
          {
            label: "Shown when focused",
            click: (_i, w) => run(`window.__state.focusedWindow = ${w === win}`),
          },
        ],
      },
    ]),
  );
  if (mode.has("renderer-menu")) Menu.setApplicationMenu(null);
  win.webContents.on("context-menu", (_e, params) => {
    Menu.buildFromTemplate([
      { label: "Mark red", click: () => run("window.__state.red = true") },
      { type: "separator" },
      {
        label: "Share",
        submenu: [{ label: "Copy link", click: () => run("window.__state.shared = true") }],
      },
      { role: "selectAll" },
      { label: "Disabled thing", enabled: false },
    ]).popup({
      window: win,
      x: params.x,
      y: params.y,
      callback: () => run("window.__state.menuClosed++"),
    });
  });
  // A menu the app closes itself after a moment, as one that follows a hover does.
  ipcMain.on("fleeting", () => {
    const menu = Menu.buildFromTemplate([
      { label: "Gone soon", click: () => run("window.__state.fleeting = true") },
    ]);
    menu.popup({ window: win, callback: () => run("window.__state.menuClosed++") });
    setTimeout(() => menu.closePopup(win), 300);
  });
  ipcMain.on("greedy", (event) => {
    if (process.platform === "win32") {
      app.setJumpList([]);
      app.setUserTasks([]);
      app.addRecentDocument(path.join(__dirname, "index.html"));
      app.clearRecentDocuments();
    }
    shell.openExternal("https://example.com/from-the-fixture");
    dialog.showMessageBox(win, {
      message: "A dialog from the fixture",
      buttons: ["OK", "Cancel"],
      cancelId: 1,
    });
    new Notification({ title: "From the fixture" }).show();
    globalShortcut.register("CommandOrControl+Shift+9", () =>
      run("window.__state.shortcut = true"),
    );
    app.relaunch();
    event.reply("greedy-done");
  });
  win.loadFile(path.join(__dirname, "index.html"));
  win.once("ready-to-show", () => {
    win.show();
    win.focus();
    app.focus({ steal: true });
  });
});
app.on("window-all-closed", () => app.quit());
