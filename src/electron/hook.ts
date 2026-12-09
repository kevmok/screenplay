/**
 * The hook screenplay evaluates in an Electron app's main process at "Break on start", before any
 * of the app's code runs. It patches Electron's shared classes and modules, not the app's
 * references to them, so it holds whether the app loads Electron with `require` or with static ESM
 * imports (VS Code has 37 of those).
 *
 * What it does, so that a take never reaches the screen of the person using the computer:
 *
 * - On macOS the app may never activate: AppKit then refuses every activation, the native one
 *   inside `BrowserWindow.show()` included.
 * - Every window is created hidden, or the app is ended before Electron can show it: see "The
 *   window trap" below. A window made hidden keeps painting; one shown and then hidden stops.
 * - Whatever would show, raise or focus a window, open a dialog or a notification, open a link in
 *   the browser, take a global shortcut or relaunch the app is recorded and does nothing.
 * - Native menus are recorded, not shown: screenplay picks their items from the main process, and
 *   the compositor draws them.
 * - The app is not ready until screenplay has attached, so its page scripts apply from the first
 *   document of every window.
 * - An interval re-hides any window that shows anyway, and records it, which fails the take.
 *
 * The function is serialised and evaluated in the app, so it closes over nothing and imports
 * nothing. Its state lives on `globalThis.__screenplay`, which screenplay calls through the
 * inspector for the rest of the run.
 */

/** What the hook needs to know from screenplay. */
export interface HookOptions {
  /** The take's profile folder: the app's userData and sessionData. */
  profile: string;
  /** The window's content size in CSS px, and the device scale it is drawn at. */
  width: number;
  height: number;
  deviceScaleFactor: number;
  /** How long the app's `ready` may wait for screenplay before it goes ahead anyway, in ms. */
  gateMs: number;
  /** screenplay's own process: the app exits when it is gone, so a crash never leaves it running. */
  parentPid: number;
}

/**
 * Guards the hook must install for a take to be safe. Missing any of them, screenplay refuses
 * before the app opens a window. The others are reported, and the take goes on.
 */
export const CRITICAL_GUARDS = [
  "window trap",
  "window methods",
  "window init",
  "menu popup",
  "single instance",
  "profile",
  "ready gate",
] as const;

/**
 * The window options the trap watches. Each is one only window options have, which Electron 45
 * reads while it makes the native window, before `_init`, and nowhere else: not from
 * webPreferences, and not in `InitFromOptions`. Each getter returns what Electron uses when the
 * key is absent, so an app that doesn't set it sees no change. An app has to set all of them for
 * its options to go unseen, and is then refused.
 */
export const TRAPPED_OPTIONS = [
  // Every window, on every OS.
  "enableLargerThanScreen",
  "titleBarStyle",
  // A BrowserWindow, as it makes its webContents; a BaseWindow too on macOS.
  "paintWhenInitiallyHidden",
  // macOS.
  "hiddenInMissionControl",
  "tabbingIdentifier",
  "zoomToPageWidth",
  "simpleFullscreen",
  "visualEffectState",
  "acceptFirstMouse",
  "disableAutoHideCursor",
  "trafficLightPosition",
  // Windows.
  "autoHideMenuBar",
] as const;

/** The hook as an expression to evaluate on the paused frame. Its value is a JSON string. */
export const hookSource = (opts: HookOptions): string =>
  // A bundler may wrap named functions in `__name()`; the hook runs without that helper.
  `(() => { const __name = (f) => f; return (${String(screenplayHook)})(${JSON.stringify({ ...opts, trapped: TRAPPED_OPTIONS })}); })()`;

// The hook runs in another process, on Electron's API, with no types for it here.
function screenplayHook(opts: HookOptions & { trapped: readonly string[] }): string {
  const g: any = globalThis;
  const proc: any = process;
  // At break-on-start the paused frame may be ESM, where `require` is not in scope.
  const load: any =
    typeof proc.getBuiltinModule === "function"
      ? proc.getBuiltinModule("module").createRequire(process.execPath)
      : require;
  const electron: any = load("electron");
  const { app, BrowserWindow, Menu } = electron;
  const BaseWindow: any = electron.BaseWindow;
  const state: any = {
    hooked: true,
    version: 1,
    platform: process.platform,
    electron: proc.versions.electron,
    /** Every window, by id, with whether the options trap fired for it. */
    windows: [] as any[],
    violations: [] as any[],
    guarded: [] as any[],
    errors: [] as string[],
    missed: [] as string[],
    popups: [] as any[],
    nextPopup: 1,
    /** Bumped on every popup's open and close, so screenplay sees a menu the app closes itself. */
    popupSeq: 0,
    /** Objects Electron read a trapped option from, since the last window was made. */
    seen: [] as any[],
    refused: null as string | null,
    gateOpen: false,
    gateTimedOut: false,
    gated: 0,
    spoofDepth: 0,
  };
  g.__screenplay = state;
  const mark = (f: any) => {
    f.__screenplay = true;
    return f;
  };
  const note = (where: string, e: any) => {
    if (state.errors.length < 50) state.errors.push(`${where}: ${e && e.message ? e.message : e}`);
  };
  /** Record what the hook stopped. `once` skips a repeat of the last entry within a second. */
  const guard = (what: string, detail?: unknown, once = false) => {
    const d = detail === undefined || detail === null ? undefined : String(detail).slice(0, 200);
    const last = state.guarded[state.guarded.length - 1];
    if (once && last && last.what === what && last.detail === d && Date.now() - last.t < 1000)
      return;
    state.guarded.push({ what, ...(d === undefined ? {} : { detail: d }), t: Date.now() });
    if (state.guarded.length > 200) state.guarded.shift();
  };
  /** Install a guard; one that throws is listed as missed, by name. */
  const install = (name: string, f: () => void) => {
    try {
      f();
    } catch (e) {
      state.missed.push(name);
      note(name, e);
    }
  };

  // The prototypes' own methods, kept before anything is patched: screenplay hides, sizes and
  // checks windows with these, whatever the app replaces.
  const BWP = BrowserWindow.prototype;
  const own = (name: string) => BWP[name] ?? (BaseWindow && BaseWindow.prototype[name]);
  const orig = {
    setOpacity: own("setOpacity"),
    hide: own("hide"),
    isVisible: own("isVisible"),
    isFocused: own("isFocused"),
    setContentSize: own("setContentSize"),
    setPath: app.setPath,
    getFocusedWindow: BrowserWindow.getFocusedWindow,
  };
  const allWindows = (): any[] =>
    (BaseWindow ? BaseWindow.getAllWindows() : BrowserWindow.getAllWindows()).filter(
      (w: any) => !w.isDestroyed(),
    );
  const windowById = (id: number) => allWindows().find((w) => w.id === id);

  // 1. On macOS the app may never activate. AppKit then refuses every activation path.
  if (process.platform === "darwin")
    install("activation policy", () => {
      app.setActivationPolicy("prohibited");
      state.policy = "prohibited";
      app.setActivationPolicy = mark(() => guard("app.setActivationPolicy"));
      if (app.dock) {
        app.dock.show = mark(() => {
          guard("app.dock.show");
          return Promise.resolve();
        });
        app.dock.bounce = mark(() => {
          guard("app.dock.bounce");
          return 0;
        });
        app.dock.setBadge = mark(() => guard("app.dock.setBadge"));
      }
    });

  // 2. The window trap. Electron 45 makes a window in this order (electron_api_browser_window.cc,
  //    electron_api_base_window.cc, native_window*.cc and .mm):
  //      1. the native window, which reads most options, among them the ones trapped below;
  //      2. for a BrowserWindow, its webContents, after `paintWhenInitiallyHidden`;
  //      3. `_init` on the JS object;
  //      4. `InitFromOptions`, which reads `opacity`, `fullscreen`, `kiosk`, then `show`, and
  //         shows the window natively. The JS `show` patched below is never called for it, and on
  //         Windows that native show also activates the window.
  //    Each read looks up the app's own options object, so a key the app didn't set reaches a
  //    getter here on `Object.prototype`, with the options as `this`. `_init` comes before
  //    `InitFromOptions`, so it rewrites those options to `show: false` and `opacity: 0` in time.
  //    It knows the options are its window's because V8 shows no frame for Electron's native
  //    constructor: the getter and `_init` both see the app's `new BrowserWindow(…)` as their
  //    caller. A window whose options it can't find that way (every trapped key set by the app,
  //    an options object with no prototype, or one that can't be rewritten) is not let through:
  //    the app is ended there, before `InitFromOptions`, and screenplay reports it as refused.
  //    The keys are TRAPPED_OPTIONS.
  const fs: any = load("fs");
  const types: any = load("util").types;
  const kill = process.kill.bind(process);
  const pid = process.pid;
  /** The frame that called `skip`, and the one under it: where the app said `new BrowserWindow`. */
  const callerOf = (skip: (...a: any[]) => any): string | null => {
    const E: any = Error;
    const prepare = E.prepareStackTrace;
    const limit = E.stackTraceLimit;
    try {
      E.stackTraceLimit = 2;
      E.prepareStackTrace = (_e: unknown, sites: any[]) => sites;
      const holder: any = {};
      E.captureStackTrace(holder, skip);
      const sites: any[] = holder.stack;
      if (!Array.isArray(sites) || !sites.length) return null;
      return sites
        .map(
          (c) =>
            `${c.getFunctionName()} ${c.getScriptNameOrSourceURL()}:${c.getLineNumber()}:${c.getColumnNumber()}`,
        )
        .join(" < ");
    } catch (e) {
      note("window trap", e);
      return null;
    } finally {
      E.prepareStackTrace = prepare;
      E.stackTraceLimit = limit;
    }
  };
  /** End the app now, before Electron goes on to show the window. Nothing after it runs. */
  const refuse = (why: string): never => {
    state.refused = why;
    try {
      fs.writeSync(2, `\nscreenplay-refused: ${why}\n`);
    } catch {
      // The reason is for screenplay's message; the app ends without it all the same.
    }
    kill(pid, "SIGKILL");
    // SIGKILL ends the process before `kill` returns. Should termination be asynchronous anywhere,
    // the main thread waits here for it rather than going back to Electron.
    const block = new Int32Array(new SharedArrayBuffer(4));
    for (;;) Atomics.wait(block, 0, 0);
  };
  const hidden = (o: any, key: string, value: unknown) =>
    Object.defineProperty(o, key, { value, writable: true, configurable: true, enumerable: false });
  /**
   * In `_init`: find the options Electron made this window from, and rewrite them so
   * `InitFromOptions` leaves it hidden, or end the app. Returns whether the window will paint.
   */
  const secure = (win: any, site: string | null): { paints: boolean } => {
    const now = Date.now();
    const mine = state.seen.filter(
      (f: any) => site !== null && f.site === site && now - f.t < 2000,
    );
    state.seen = [];
    const objects = [...new Set(mine.map((f: any) => f.options))];
    const what = `${win && win.constructor ? win.constructor.name : "window"} ${win && win.id}`;
    if (objects.length !== 1)
      return refuse(
        objects.length
          ? `the ${what} came from more than one options object, so screenplay can't tell which one Electron shows it from`
          : `screenplay could not see the ${what}'s options before Electron reads them (they set every option it watches, or have no prototype), so it can't keep the window off screen`,
      );
    const o: any = objects[0];
    if (types.isProxy(o))
      return refuse(`the ${what}'s options are a Proxy, which may answer differently each time`);
    try {
      hidden(o, "show", false);
      hidden(o, "opacity", 0);
      // Full screen or kiosk would take the screen when the window shows; neither ever does.
      for (const key of ["fullscreen", "kiosk"])
        if (o[key]) {
          delete o[key];
          if (o[key]) hidden(o, key, false);
        }
    } catch (e: any) {
      return refuse(`the ${what}'s options can't be changed (${e && e.message ? e.message : e})`);
    }
    if (o.show !== false || o.opacity !== 0 || o.fullscreen || o.kiosk)
      return refuse(
        `the ${what}'s options still ask for it to show after screenplay set show: false`,
      );
    const own = Object.prototype.hasOwnProperty.call(o, "paintWhenInitiallyHidden");
    return { paints: !own || o.paintWhenInitiallyHidden !== false };
  };
  install("window trap", () => {
    for (const key of opts.trapped) {
      // What Electron uses when the key is absent: true for this one, undefined for the rest.
      const absent = key === "paintWhenInitiallyHidden" ? true : undefined;
      Object.defineProperty(Object.prototype, key, {
        configurable: true,
        enumerable: false,
        get: function trapped(this: any) {
          if (this !== null && typeof this === "object") {
            state.seen.push({ options: this, site: callerOf(trapped), t: Date.now() });
            if (state.seen.length > 40) state.seen.shift();
          }
          return absent;
        },
        set(this: any, v: any) {
          Object.defineProperty(this, key, {
            value: v,
            writable: true,
            configurable: true,
            enumerable: true,
          });
        },
      });
    }
  });

  // 3. What would show, raise, focus or resize a window is recorded and does nothing. The size is
  //    the viewport's, set by screenplay with the methods kept above.
  install("window methods", () => {
    const quiet = [
      "show",
      "showInactive",
      "focus",
      "moveTop",
      "maximize",
      "minimize",
      "restore",
      "setFullScreen",
      "setSimpleFullScreen",
      "setKiosk",
      "flashFrame",
      "setAlwaysOnTop",
      "previewFile",
      "setOpacity",
      "setSize",
      "setContentSize",
      "setBounds",
      "setContentBounds",
    ];
    for (const proto of [BWP, BaseWindow && BaseWindow.prototype].filter(Boolean))
      for (const name of quiet)
        if (typeof proto[name] === "function")
          proto[name] = mark(function () {
            guard(`BrowserWindow.${name}`);
          });
  });

  // Keep hidden windows painting: the switches Playwright's Electron loader adds. The device scale
  // is on the command line screenplay starts the app with, because Chromium reads it before this.
  install("switches", () => {
    for (const sw of [
      "disable-renderer-backgrounding",
      "disable-background-timer-throttling",
      "disable-backgrounding-occluded-windows",
    ])
      app.commandLine.appendSwitch(sw);
  });

  // 4. The app is not ready until screenplay has attached, so it makes no window before then, and
  //    screenplay's page scripts apply from the first document of every window. Holding the app's
  //    loads instead would leave each window without a renderer, which DevTools reports as crashed
  //    to Playwright as it attaches. Playwright's own Electron launcher holds `ready` the same way.
  //    A gate that is never released opens on its own, so the app isn't stuck.
  install("ready gate", () => {
    const ready = app.whenReady();
    const emit = app.emit.bind(app);
    let held: any[] | null = null;
    let readyNow = false;
    let resolveReady: (event: any) => void = () => {};
    const whenReady = new Promise((done) => {
      resolveReady = done;
    });
    app.emit = mark(function (event: string, ...args: any[]) {
      if (event !== "ready" || state.gateOpen) return emit(event, ...args);
      held = args;
      state.gated++;
      state.gateTimer = setTimeout(() => {
        state.gateTimedOut = true;
        state.release();
      }, opts.gateMs);
      return app.listenerCount("ready") > 0;
    });
    app.isReady = mark(() => readyNow);
    app.whenReady = mark(() => whenReady);
    state.release = () => {
      if (state.gateOpen) return true;
      state.gateOpen = true;
      if (state.gateTimer) clearTimeout(state.gateTimer);
      ready.then((event: any) => {
        readyNow = true;
        // Made as the app got ready, so `session-created` has secured it; this is in case not.
        if (state.secureSession) state.secureSession(electron.session.defaultSession);
        resolveReady(event);
        if (held) emit("ready", ...held);
      });
      return true;
    };
  });
  // DevTools would open a window of its own, and printing a system dialog or a printer.
  const quietWebContents = (proto: any) => {
    if (!proto || state.webContentsQuiet) return;
    state.webContentsQuiet = true;
    for (const name of ["openDevTools", "toggleDevTools", "print"])
      if (typeof proto[name] === "function")
        proto[name] = mark(function () {
          guard(`webContents.${name}`);
        });
  };
  install("devtools and print", () =>
    quietWebContents(proc._linkedBinding("electron_browser_web_contents").WebContents.prototype),
  );

  // 5. Each window, as it is made: invisible, click-through, at the viewport's size, painting.
  const unthrottle = (wc: any) => {
    const on = () => {
      try {
        wc.setBackgroundThrottling(false);
      } catch (e) {
        note("unthrottle", e);
      }
    };
    on();
    for (const ev of ["did-start-navigation", "dom-ready", "did-finish-load"]) wc.on(ev, on);
  };
  const adopt = (win: any, paints: boolean) => {
    state.windows.push({ id: win.id, trapped: true, paints });
    try {
      orig.setOpacity.call(win, 0);
      win.setIgnoreMouseEvents(true);
      orig.setContentSize.call(win, opts.width, opts.height);
    } catch (e) {
      note("adopt", e);
    }
    const wc = win.webContents;
    if (wc) {
      quietWebContents(Object.getPrototypeOf(wc));
      unthrottle(wc);
    }
    // After InitFromOptions, which set the opacity the options now ask for: 0.
    setImmediate(() => {
      try {
        if (win.isDestroyed()) return;
        orig.setOpacity.call(win, 0);
        if (orig.isVisible.call(win)) orig.hide.call(win);
      } catch (e) {
        note("adopt hide", e);
      }
    });
  };
  // Electron calls `_init` on every new window, BrowserWindow or BaseWindow, before it reads
  // `show`. A BaseWindow has no `_init` of its own, so the prototype gets one.
  install("window init", () => {
    const init = BWP._init;
    BWP._init = mark(function browserWindowInit(this: any, ...args: any[]) {
      const { paints } = secure(this, callerOf(browserWindowInit));
      const r = init.apply(this, args);
      adopt(this, paints);
      return r;
    });
    if (BaseWindow) {
      const baseInit = BaseWindow.prototype._init;
      BaseWindow.prototype._init = mark(function baseWindowInit(this: any, ...args: any[]) {
        // A BrowserWindow is secured by its own `_init`, whatever calls this one.
        if (this instanceof BrowserWindow)
          return typeof baseInit === "function" ? baseInit.apply(this, args) : undefined;
        secure(this, callerOf(baseWindowInit));
        const r = typeof baseInit === "function" ? baseInit.apply(this, args) : undefined;
        adopt(this, true);
        return r;
      });
    }
  });

  // 6. The app, its profile and its single-instance lock. Its userData and sessionData are the
  //    take's profile, whatever the app sets later, so it never uses the person's real profile. The
  //    lock is never taken, so the person's own running copy never hears from this one.
  install("app", () => {
    app.focus = mark(() => guard("app.focus"));
    app.show = mark(() => guard("app.show"));
    app.relaunch = mark(() => guard("app.relaunch"));
    app.showAboutPanel = mark(() => guard("app.showAboutPanel"));
    app.setLoginItemSettings = mark(() => guard("app.setLoginItemSettings"));
    app.setAsDefaultProtocolClient = mark(() => {
      guard("app.setAsDefaultProtocolClient");
      return true;
    });
    app.moveToApplicationsFolder = mark(() => {
      guard("app.moveToApplicationsFolder");
      return false;
    });
    // The recent documents and the Windows jump list belong to the app's id, which the person's
    // own copy shares.
    app.addRecentDocument = mark(() => guard("app.addRecentDocument"));
    app.clearRecentDocuments = mark(() => guard("app.clearRecentDocuments"));
    if (process.platform === "win32") {
      app.setJumpList = mark(() => {
        guard("app.setJumpList");
        return "ok";
      });
      app.setUserTasks = mark(() => {
        guard("app.setUserTasks");
        return true;
      });
    }
  });
  install("single instance", () => {
    app.requestSingleInstanceLock = mark(() => true);
    app.hasSingleInstanceLock = mark(() => true);
    app.releaseSingleInstanceLock = mark(() => {});
  });
  install("profile", () => {
    orig.setPath.call(app, "userData", opts.profile);
    orig.setPath.call(app, "sessionData", opts.profile);
    app.setPath = mark(function (this: any, name: string, path: string) {
      if (name === "userData" || name === "sessionData") return guard(`app.setPath(${name})`, path);
      return orig.setPath.call(this, name, path);
    });
  });

  // 7. Nothing the app does reaches the screen: no browser, Finder or Explorer window, no dialog,
  //    notification, global shortcut, update or media prompt.
  const resolved = (what: string, value: any) =>
    mark(() => {
      guard(what);
      return Promise.resolve(value);
    });
  install("shell", () => {
    const { shell } = electron;
    shell.openExternal = mark((url: string) => {
      guard("shell.openExternal", String(url).slice(0, 200));
      return Promise.resolve();
    });
    shell.openPath = mark((p: string) => {
      guard("shell.openPath", String(p).slice(0, 200));
      return Promise.resolve("");
    });
    shell.showItemInFolder = mark(() => guard("shell.showItemInFolder"));
    shell.beep = mark(() => guard("shell.beep"));
  });
  install("dialog", () => {
    const { dialog } = electron;
    // Each takes a window first or not: the options are the last object given.
    const optionsOf = (args: any[]) => {
      const last = args[args.length - 1];
      return last && typeof last === "object" && typeof last.isDestroyed !== "function" ? last : {};
    };
    dialog.showOpenDialog = resolved("dialog.showOpenDialog", { canceled: true, filePaths: [] });
    dialog.showOpenDialogSync = mark(() => guard("dialog.showOpenDialogSync"));
    dialog.showSaveDialog = resolved("dialog.showSaveDialog", { canceled: true, filePath: "" });
    dialog.showSaveDialogSync = mark(() => {
      guard("dialog.showSaveDialogSync");
      return "";
    });
    dialog.showMessageBox = mark((...args: any[]) => {
      const o = optionsOf(args);
      guard("dialog.showMessageBox", o.message);
      return Promise.resolve({ response: o.cancelId ?? 0, checkboxChecked: false });
    });
    dialog.showMessageBoxSync = mark((...args: any[]) => {
      const o = optionsOf(args);
      guard("dialog.showMessageBoxSync", o.message);
      return o.cancelId ?? 0;
    });
    dialog.showErrorBox = mark((title: string) => guard("dialog.showErrorBox", title));
    if (typeof dialog.showCertificateTrustDialog === "function")
      dialog.showCertificateTrustDialog = resolved("dialog.showCertificateTrustDialog", undefined);
  });
  install("notification", () => {
    electron.Notification.prototype.show = mark(function (this: any) {
      guard("Notification.show", this && this.title);
    });
  });

  // Pages reach the OS through Chromium, not these modules: a page's `new Notification`, its full
  // screen, pointer and keyboard lock, camera, microphone, screen capture, location, and a link
  // that opens another app each ask for a permission first. Every session refuses those, before
  // any page loads, whatever handlers the app sets: its handlers still decide the rest.
  const DENIED = new Set([
    "notifications",
    "fullscreen",
    "automatic-fullscreen",
    "openExternal",
    "pointerLock",
    "keyboardLock",
    "media",
    "display-capture",
    "geolocation",
    "geolocation-approximate",
  ]);
  const PRELOAD_ID = "screenplay-guards";
  install("page permissions", () => {
    const secured = new WeakSet();
    const appHandlers = new WeakMap<any, { request?: any; check?: any }>();
    const handlersOf = (ses: any) => {
      let h = appHandlers.get(ses);
      if (!h) appHandlers.set(ses, (h = {}));
      return h;
    };
    const refused = (permission: string, url: unknown) => guard(`page.${permission}`, url, true);
    const request = (ses: any) =>
      function (this: any, wc: any, permission: string, callback: any, details: any) {
        if (DENIED.has(permission)) {
          refused(permission, details && (details.externalURL || details.requestingUrl));
          return callback(false);
        }
        const own = handlersOf(ses).request;
        // Without a handler, Electron grants every request.
        return own ? own.call(this, wc, permission, callback, details) : callback(true);
      };
    const check = (ses: any) =>
      function (this: any, wc: any, permission: string, origin: string, details: any) {
        if (DENIED.has(permission)) {
          refused(permission, origin);
          return false;
        }
        const own = handlersOf(ses).check;
        // Without a handler, Electron allows every check but this one.
        return own
          ? own.call(this, wc, permission, origin, details)
          : permission !== "deprecated-sync-clipboard-read";
      };
    let originals: any;
    const secureSession = (ses: any) => {
      if (!ses || secured.has(ses)) return;
      secured.add(ses);
      const proto = Object.getPrototypeOf(ses);
      if (!originals) {
        originals = {
          request: proto.setPermissionRequestHandler,
          check: proto.setPermissionCheckHandler,
          unregister: proto.unregisterPreloadScript,
        };
        const setter = (which: "request" | "check") =>
          mark(function (this: any, handler: any) {
            if (handler !== null && typeof handler !== "function")
              throw new TypeError("Must pass null or function");
            secureSession(this);
            handlersOf(this)[which] = handler || undefined;
          });
        proto.setPermissionRequestHandler = setter("request");
        proto.setPermissionCheckHandler = setter("check");
        // `setPreloads` drops every frame preload through this: screenplay's stays.
        proto.unregisterPreloadScript = mark(function (this: any, id: string) {
          if (id === PRELOAD_ID) return;
          return originals.unregister.call(this, id);
        });
      }
      originals.request.call(ses, request(ses));
      originals.check.call(ses, check(ses));
      if (state.preload) {
        try {
          ses.registerPreloadScript({ type: "frame", id: PRELOAD_ID, filePath: state.preload });
        } catch (e) {
          note("page preload", e);
        }
      }
    };
    state.secureSession = secureSession;
    app.on("session-created", secureSession);
  });

  // A renderer with Node (nodeIntegration, or a preload that isn't sandboxed) has its own
  // `shell`, which opens links and files from the renderer process. Every session's frames run
  // this preload before the app's, which quiets it and tells the hook.
  install("page preload", () => {
    const file = load("path").join(opts.profile, "screenplay-preload.js");
    fs.writeFileSync(
      file,
      `"use strict";
(() => {
  let electron;
  try { electron = require("electron"); } catch { return; }
  const report = (what, detail) => {
    try { electron.ipcRenderer.send("screenplay:guarded", what, detail === undefined ? undefined : String(detail).slice(0, 200)); } catch {}
  };
  let shell;
  try { shell = electron.shell; } catch {}
  if (!shell) return;
  const quiet = (name, result) => {
    const f = function (arg) { report("shell." + name, arg); return result(); };
    f.__screenplay = true;
    try { shell[name] = f; } catch {}
  };
  quiet("openExternal", () => Promise.resolve());
  quiet("openPath", () => Promise.resolve(""));
  quiet("showItemInFolder", () => undefined);
  quiet("beep", () => undefined);
})();
`,
    );
    state.preload = file;
    electron.ipcMain.on("screenplay:guarded", (_e: any, what: unknown, detail: unknown) => {
      if (typeof what === "string" && /^shell\.\w+$/.test(what)) guard(what, detail);
    });
  });
  install("global shortcuts", () => {
    const { globalShortcut } = electron;
    globalShortcut.register = mark((acc: string) => {
      guard("globalShortcut.register", String(acc));
      return true;
    });
    globalShortcut.registerAll = mark(() => guard("globalShortcut.registerAll"));
  });
  install("updates", () => {
    const { autoUpdater } = electron;
    autoUpdater.checkForUpdates = mark(() => guard("autoUpdater.checkForUpdates"));
    autoUpdater.quitAndInstall = mark(() => guard("autoUpdater.quitAndInstall"));
  });
  if (process.platform === "darwin")
    install("media access", () => {
      electron.systemPreferences.askForMediaAccess = resolved(
        "systemPreferences.askForMediaAccess",
        false,
      );
    });

  // 8. Native menus are recorded, not shown. A popup emits what a real one does, and closes when
  //    screenplay picks from it or closes it.
  const event = (sender: any) => ({ preventDefault() {}, sender });
  const closePopup = (p: any) => {
    if (!p.open) return;
    p.open = false;
    p.closedAt = Date.now();
    p.seq = ++state.popupSeq;
    setImmediate(() => {
      try {
        p.menu.emit("menu-will-close", event(p.menu));
      } catch (e) {
        note("menu-will-close", e);
      }
      try {
        if (p.callback) p.callback();
      } catch (e) {
        note("popup callback", e);
      }
    });
  };
  install("menu popup", () => {
    Menu.prototype.popup = mark(function (this: any, o: any) {
      const options = o || {};
      const win = options.window && !options.window.isDestroyed() ? options.window : null;
      const p = {
        id: state.nextPopup++,
        menu: this,
        x: typeof options.x === "number" ? options.x : null,
        y: typeof options.y === "number" ? options.y : null,
        window: win ? win.id : null,
        callback: typeof options.callback === "function" ? options.callback : null,
        open: true,
        openedAt: Date.now(),
        closedAt: null as number | null,
        seq: 0,
      };
      // One popup at a time, as on screen: a new one closes the last.
      for (const q of state.popups) closePopup(q);
      p.seq = ++state.popupSeq;
      state.popups.push(p);
      if (state.popups.length > 50) state.popups.shift();
      try {
        this.emit("menu-will-show", event(this));
      } catch (e) {
        note("menu-will-show", e);
      }
    });
    Menu.prototype.closePopup = mark(function (this: any) {
      for (const p of state.popups) if (p.menu === this) closePopup(p);
    });
  });

  // 9. A window that shows anyway is hidden again within 50 ms, and the take fails for it.
  const check = () => {
    for (const win of allWindows()) {
      try {
        const visible = orig.isVisible.call(win);
        if (visible) {
          const opacity = win.getOpacity();
          orig.setOpacity.call(win, 0);
          orig.hide.call(win);
          state.violations.push({
            window: win.id,
            what: opacity > 0 ? "shown on screen" : "shown at opacity 0",
            t: Date.now(),
          });
        }
        if (orig.isFocused.call(win) && state.spoofDepth === 0)
          state.violations.push({ window: win.id, what: "focused", t: Date.now() });
      } catch (e) {
        note("guard", e);
      }
    }
    if (state.violations.length > 100) state.violations.splice(50, state.violations.length - 100);
  };
  install("guard", () => {
    const timer = setInterval(check, 50);
    if (timer.unref) timer.unref();
  });
  // screenplay gone (killed, or crashed past its own cleanup): the app goes too. Only a pid that
  // names one process is watched: 0 or a negative one would name a process group.
  install("parent watch", () => {
    if (!Number.isInteger(opts.parentPid) || opts.parentPid <= 1)
      throw new Error(`no parent process to watch (${opts.parentPid})`);
    const timer = setInterval(() => {
      try {
        process.kill(opts.parentPid, 0);
      } catch (e: any) {
        if (!e || e.code !== "ESRCH") return;
        // Nothing is left to clean up after the app, so it takes its helpers with it: on Windows
        // they outlive its own exit. Its process group is its own (screenplay started it so).
        try {
          if (process.platform === "win32")
            load("child_process").spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], {
              windowsHide: true,
              timeout: 5000,
            });
          else kill(-pid, "SIGKILL");
        } catch (err) {
          note("parent watch", err);
        }
        app.exit(0);
      }
    }, 1000);
    if (timer.unref) timer.unref();
  });

  // ---------------------------------------------------------------------------
  // What screenplay calls through the inspector
  // ---------------------------------------------------------------------------

  const TYPES = new Set(["normal", "separator", "checkbox", "radio", "submenu"]);
  /** A menu's items as the person would see them: visible ones only, with their submenus. */
  const describe = (menu: any, depth: number): any[] =>
    menu.items
      .filter((i: any) => i.visible !== false)
      .map((i: any) => {
        const type = i.submenu ? "submenu" : TYPES.has(i.type) ? i.type : "normal";
        return {
          label: String(i.label || ""),
          type,
          enabled: i.enabled !== false,
          ...(type === "checkbox" || type === "radio" ? { checked: !!i.checked } : {}),
          ...(i.accelerator ? { accelerator: String(i.accelerator) } : {}),
          ...(i.role ? { role: String(i.role).toLowerCase() } : {}),
          ...(i.submenu && depth < 6 ? { submenu: describe(i.submenu, depth + 1) } : {}),
        };
      });
  /** The popups that opened or closed since change `after`, as they are now. */
  state.popupsAfter = (after: number) =>
    state.popups
      .filter((p: any) => p.seq > after)
      .map((p: any) => ({
        id: p.id,
        seq: p.seq,
        x: p.x,
        y: p.y,
        window: p.window,
        open: p.open,
        openedAt: p.openedAt,
        closedAt: p.closedAt,
        items: describe(p.menu, 0),
      }));
  state.appMenu = () => {
    const menu = Menu.getApplicationMenu();
    return menu ? describe(menu, 0) : null;
  };
  state.closePopup = (id: number) => {
    for (const p of state.popups) if (p.id === id) closePopup(p);
    return true;
  };

  // Roles a person's click runs in the page. On macOS AppKit runs them natively, and a click from
  // here would do nothing, so screenplay runs them itself.
  const PAGE_ROLES: Record<string, (wc: any) => void> = {
    undo: (wc) => wc.undo(),
    redo: (wc) => wc.redo(),
    cut: (wc) => wc.cut(),
    copy: (wc) => wc.copy(),
    paste: (wc) => wc.paste(),
    pasteandmatchstyle: (wc) => wc.pasteAndMatchStyle(),
    delete: (wc) => wc.delete(),
    selectall: (wc) => wc.selectAll(),
    reload: (wc) => wc.reload(),
    forcereload: (wc) => wc.reloadIgnoringCache(),
    resetzoom: (wc) => wc.setZoomLevel(0),
    zoomin: (wc) => wc.setZoomLevel(wc.getZoomLevel() + 0.5),
    zoomout: (wc) => wc.setZoomLevel(wc.getZoomLevel() - 0.5),
  };
  /** Report the window as focused for a moment, as a click on the real menu bar would leave it. */
  const asFocused = (win: any, f: () => void) => {
    state.spoofDepth++;
    BrowserWindow.getFocusedWindow = () => win;
    win.isFocused = () => true;
    try {
      f();
    } finally {
      setTimeout(() => {
        if (--state.spoofDepth > 0) return;
        BrowserWindow.getFocusedWindow = orig.getFocusedWindow;
        delete win.isFocused;
      }, 500);
    }
  };
  /** Click the item at `path` (indexes into each menu's visible items) of a popup or the app menu. */
  state.click = (req: { popup: number | null; path: number[]; window: number }) => {
    const popup = req.popup === null ? null : state.popups.find((p: any) => p.id === req.popup);
    if (req.popup !== null && (!popup || !popup.open)) return { error: "closed" };
    let menu = popup ? popup.menu : Menu.getApplicationMenu();
    if (!menu) return { error: "no app menu" };
    let item: any;
    for (const i of req.path) {
      item = menu && menu.items.filter((x: any) => x.visible !== false)[i];
      if (!item) return { error: "changed" };
      menu = item.submenu;
    }
    const win = windowById(req.window);
    const wc = win && win.webContents;
    const role = item.role ? String(item.role).toLowerCase() : "";
    try {
      if (PAGE_ROLES[role]) {
        if (wc) PAGE_ROLES[role](wc);
      } else asFocused(win, () => item.click({ triggeredByAccelerator: false }, win, wc));
    } catch (e: any) {
      return { error: `the item's handler threw: ${e && e.message ? e.message : e}` };
    } finally {
      if (popup) closePopup(popup);
    }
    return { ok: true };
  };

  /** Quit as the app's own menu would, once this call has answered. */
  state.quit = () => {
    setImmediate(() => app.quit());
    return true;
  };

  /** The windows, for screenplay's check that every one is hidden and was made hidden. */
  state.report = () => ({
    windows: allWindows().map((w) => {
      const entry = state.windows.find((e: any) => e.id === w.id);
      return {
        id: w.id,
        visible: orig.isVisible.call(w),
        focused: orig.isFocused.call(w),
        opacity: w.getOpacity(),
        trapped: entry ? entry.trapped : false,
        paints: entry ? entry.paints : true,
        adopted: !!entry,
        title: w.getTitle(),
      };
    }),
    violations: state.violations,
    guarded: state.guarded,
    errors: state.errors,
    gate: { open: state.gateOpen, timedOut: state.gateTimedOut, gated: state.gated },
  });
  /** The window showing a DevTools target, and its content and minimum sizes. */
  state.windowOf = (targetId: string) => {
    const wc = electron.webContents.fromDevToolsTargetId
      ? electron.webContents.fromDevToolsTargetId(targetId)
      : null;
    const win = wc && BrowserWindow.fromWebContents(wc);
    return win ? state.sizeOf(win.id) : null;
  };
  state.sizeOf = (id: number) => {
    const win = windowById(id);
    return win
      ? { id: win.id, content: win.getContentSize(), minimum: win.getMinimumSize() }
      : null;
  };
  state.resize = (id: number, width: number, height: number) => {
    const win = windowById(id);
    if (win) orig.setContentSize.call(win, width, height);
    return state.sizeOf(id);
  };

  return JSON.stringify({
    ok: true,
    platform: process.platform,
    electron: proc.versions.electron,
    policy: state.policy,
    missed: state.missed,
    errors: state.errors,
  });
}
