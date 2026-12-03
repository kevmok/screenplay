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

app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 800,
    height: 600,
    title: "screenplay fixture",
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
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
  ipcMain.on("greedy", (event) => {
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
