/**
 * Electron apps, hidden: a take of the fixture app in test/fixtures/electron/app, and a rehearsal
 * session on it. The fixture does the worst an app can (a window shown by default, focus() and
 * app.focus({ steal: true })), and refuses to make a window unless the hook is in place.
 *
 * It needs Electron's binary, which the `electron` devDependency downloads the first time it is
 * required, so these run only on a developer's machine. On macOS, when the round-3 watchdog is
 * there (SCREENPLAY_WINDOW_MONITOR, or ~/screenplay-native-test/round3-electron-hidden/monitor), the
 * take is also watched from outside: no window of the app's may ever be on screen, nor the app
 * frontmost.
 */
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants,
  cpSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeSync,
  closeSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Effect, Exit } from "effect";
import { resolveConfig } from "../src/config.js";
import { findApp } from "../src/electron/binary.js";
import { FUSE_SENTINEL } from "../src/electron/fuses.js";
import { TRAPPED_OPTIONS } from "../src/electron/hook.js";
import { acquireApp, type AppReport } from "../src/electron/launch.js";
import { record } from "../src/runner/index.js";
import { defineScenario } from "../src/scenario.js";
import type { RecordingManifest } from "../src/types.js";
import { CLI, sessionPort } from "./e2e.js";

/** Electron's binary, downloaded by its package the first time it is asked for. */
const electron = createRequire(import.meta.url)("electron") as string;
const fixture = resolve("test/fixtures/electron/app");
const monitor =
  process.env.SCREENPLAY_WINDOW_MONITOR ??
  join(homedir(), "screenplay-native-test/round3-electron-hidden/monitor");
const watched = ["darwin", "win32"].includes(process.platform) && existsSync(monitor);
const viewport = { width: 900, height: 600, deviceScaleFactor: 2 };
const appConfig = { app: { path: electron, args: [fixture] }, viewport };

/** The watchdog on one process: every sample, and what broke the rule, if anything did. */
interface Watch {
  proc: ChildProcess;
  samples: number;
  violations: string[];
}
const windowsWatchdog = createRequire(import.meta.url)("./fixtures/electron/watchdog.cjs");
const watches: Watch[] = process.platform === "win32" ? windowsWatchdog.watches : [];
const watch = (pid: number) => {
  if (!watched) return;
  if (process.platform === "win32") {
    windowsWatchdog.watch(pid);
    return;
  }
  const w: Watch = { proc: spawn(monitor, ["120", String(pid)]), samples: 0, violations: [] };
  createInterface({ input: w.proc.stdout! }).on("line", (line) => {
    const r = JSON.parse(line) as {
      front?: number;
      event?: string;
      pid?: number;
      electronWindows?: unknown[];
    };
    w.samples++;
    if (r.electronWindows?.length) w.violations.push(`a window on screen: ${line}`);
    if (r.front === pid || (r.event === "activate" && r.pid === pid))
      w.violations.push(`frontmost: ${line}`);
  });
  watches.push(w);
};
afterAll(async () => {
  if (process.platform === "win32") await windowsWatchdog.stopAll();
  else for (const w of watches) w.proc.kill();
});

/**
 * Launch the fixture in `mode` (see main.js), and return what the hook reports once its window is
 * ready, or why the launch failed. The app is quit after.
 */
const launch = (mode: string, env: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const cfg = resolveConfig({
      ...appConfig,
      app: { ...appConfig.app, env: { SCREENPLAY_FIXTURE_MODE: mode, ...env } },
    });
    const from = watches.length;
    const exit = yield* Effect.exit(
      Effect.scoped(
        Effect.flatMap(
          acquireApp(cfg, cfg.viewport, () => {}, { onSpawn: watch }),
          ({ app }) => app.report,
        ),
      ),
    );
    // The watchdogs of this launch, whose samples go on arriving until each ends.
    const mine = watches.slice(from);
    return { exit, watched: () => mine };
  });

/** What an app's watchdogs saw that broke the rule. */
const brokeTheRule = (ws: Watch[]) => ws.flatMap((w) => w.violations);

/** The fixture's page state and its input, as the take left them. */
let finalState: Record<string, unknown> = {};

const scenario = defineScenario({ name: "electron-fixture", ...appConfig }, async (s) => {
  await s.waitFor("#b");
  await s.startRecording();
  await s.click("#b");
  await s.type("#t", "Hello from screenplay");
  await s.hover("#hover");
  await s.drag("#drag", "#drop");
  await s.click("#b", { button: "right" });
  await s.menu(["Share", "Copy link"]);
  await s.click("#hover", { button: "right" });
  await s.menu("Mark red");
  await s.click("#b", { button: "right" });
  await s.press("Escape");
  // The app closes this menu itself, 300 ms after it opens: the pick goes to the app menu.
  await s.click("#fleeting", { button: "right" });
  await s.wait(600);
  await s.menu("Test > Increment");
  await s.menu("Test > More > Mark blue");
  await s.menu("Test > Shown when focused");
  await s.click("#greedy");
  // The main process answers the greedy click last, after every handler before it has run.
  await s.page.waitForFunction(
    () => (window as unknown as { __state: { greedyDone?: boolean } }).__state.greedyDone,
  );
  finalState = {
    ...(await s.page.evaluate(
      () => (window as unknown as { __state: Record<string, unknown> }).__state,
    )),
    input: await s.page.inputValue("#t"),
  };
  await s.wait(400);
  await s.stopRecording();
});

describe("a take of an Electron app, hidden", () => {
  let take: {
    manifest: RecordingManifest;
    warnings: string[];
    frames: number;
    distinct: number;
    profilesLeft: string[];
  };
  beforeAll(
    () =>
      Effect.gen(function* () {
        const outDir = mkdtempSync(join(tmpdir(), "screenplay-electron-take-"));
        const before = readdirSync(tmpdir()).filter((f) => f.startsWith("screenplay-app-"));
        const res = yield* record(scenario, { outDir, onAppSpawn: watch });
        const files = res.manifest.frames.map((f) => join(outDir, "frames", f.file));
        take = {
          manifest: res.manifest,
          warnings: res.warnings,
          frames: files.length,
          distinct: new Set(
            files.map((f) => createHash("sha1").update(readFileSync(f)).digest("hex")),
          ).size,
          profilesLeft: readdirSync(tmpdir()).filter(
            (f) => f.startsWith("screenplay-app-") && !before.includes(f),
          ),
        };
        rmSync(outDir, { recursive: true, force: true });
      }),
    90_000,
  );

  it("records frames that differ, at the viewport's size in device pixels", () => {
    assert.isAbove(take.frames, 60);
    assert.isAbove(take.distinct, 30);
    assert.deepStrictEqual(take.manifest.frameSize, { width: 1800, height: 1200 });
  });

  it("logs each step, the native menus as they opened and closed, and the picks", () => {
    const steps = take.manifest.events.flatMap((e) =>
      e.type === "step" ? [`${e.name} ${e.detail ?? ""}`.trim()] : [],
    );
    assert.deepStrictEqual(steps, [
      "click #b",
      "click #t",
      "type Hello from screenplay",
      "move #hover",
      "drag #drag -> #drop",
      "right-click #b",
      "menu Share › Copy link",
      "right-click #hover",
      "menu Mark red",
      "right-click #b",
      "press Escape",
      "right-click #fleeting",
      "menu Test › Increment",
      "menu Test › More › Mark blue…",
      "menu Test › Shown when focused",
      "click #greedy",
    ]);
    const menus = take.manifest.events.flatMap((e) =>
      e.type === "menuOpen"
        ? [`open ${e.id} ${e.items.map((i) => i.label || "—").join("|")}`]
        : e.type === "menuPick"
          ? [`pick ${e.id ?? "app"} ${e.labels.join(">")}`]
          : e.type === "menuClose"
            ? [`close ${e.id}`]
            : [],
    );
    assert.deepStrictEqual(menus, [
      "open 1 Mark red|—|Share|Select All|Disabled thing",
      "pick 1 Share>Copy link",
      "open 2 Mark red|—|Share|Select All|Disabled thing",
      "pick 2 Mark red",
      "open 3 Mark red|—|Share|Select All|Disabled thing",
      "close 3",
      "open 4 Gone soon",
      "close 4",
      "pick app Test>Increment",
      "pick app Test>More>Mark blue…",
      "pick app Test>Shown when focused",
    ]);
    // The app's own close is logged when it closed, not when the take next looked: at its pick.
    const opened = take.manifest.events.find((e) => e.type === "menuOpen" && e.id === 4);
    const closed = take.manifest.events.find((e) => e.type === "menuClose" && e.id === 4);
    const appPick = take.manifest.events.find((e) => e.type === "menuPick" && e.id === undefined);
    assert.ok(opened && closed && appPick);
    assert.isAbove(closed.t, opened.t);
    assert.isBelow(closed.t, appPick.t);
    const open = take.manifest.events.find((e) => e.type === "menuOpen");
    assert.ok(open?.type === "menuOpen" && open.x > 0 && open.y > 0);
  });

  it("left the app as each step should have: the steps did what they say", () => {
    // Frames differ whatever the steps did, since the page draws on every frame: this is the proof.
    // `hovers` counts each entry, and `focus` is the page's focus as it loaded, before the take.
    const { hovers, focus: _focus, ...rest } = finalState;
    assert.isAbove(Number(hovers), 0);
    assert.deepStrictEqual(rest, {
      input: "Hello from screenplay",
      clicks: 1,
      drops: 1,
      // The context menus' handlers, the submenu's included, and the app menu's.
      shared: true,
      red: true,
      menu: 1,
      blue: true,
      // The app menu's handler got the take's window, as the focused one.
      focusedWindow: true,
      // Each popup's callback ran as it closed: two picks, Escape, and the one the app closed.
      menuClosed: 4,
      greedyDone: true,
    });
  });

  it("says what the app tried that never reached the screen", () => {
    for (const what of [
      "shell.openExternal (https://example.com/from-the-fixture)",
      "dialog.showMessageBox (A dialog from the fixture)",
      "Notification.show (From the fixture)",
      "globalShortcut.register",
      "app.relaunch",
    ])
      assert.ok(
        take.warnings.some((w) => w.includes(what)),
        `${what} in ${take.warnings.join("\n")}`,
      );
  });

  it("deletes the app's profile once it has quit", () => {
    assert.deepStrictEqual(take.profilesLeft, []);
  });

  it.skipIf(!watched)("never showed a window or became frontmost, watched from outside", () => {
    assert.isAbove(watches.length, 0);
    for (const w of watches) {
      assert.isAbove(w.samples, 20);
      assert.deepStrictEqual(w.violations, []);
    }
  });
});

describe("the hook's own report", () => {
  let seen: {
    report: AppReport;
    page: Record<string, unknown>;
    size: Record<string, unknown>;
    renderer: Record<string, unknown>;
  };
  beforeAll(
    () =>
      Effect.gen(function* () {
        const cfg = resolveConfig(appConfig);
        seen = yield* Effect.scoped(
          Effect.gen(function* () {
            const { page, app, context } = yield* acquireApp(cfg, cfg.viewport, () => {}, {
              onSpawn: watch,
            });
            const size = yield* Effect.promise(() =>
              page.evaluate(() => ({
                width: innerWidth,
                height: innerHeight,
                dpr: devicePixelRatio,
                focused: document.hasFocus(),
              })),
            );
            yield* Effect.promise(() => page.click("#greedy"));
            // The main process answers once it has made every call the hook stops.
            yield* Effect.promise(() =>
              page.waitForFunction(
                () =>
                  (window as unknown as { __state: { greedyDone?: boolean } }).__state.greedyDone,
              ),
            );
            const pageState = yield* Effect.promise(() =>
              page.evaluate(
                () => (window as unknown as { __state: Record<string, unknown> }).__state,
              ),
            );
            // A file input's chooser, a window the page opens (its page is the signal the main
            // process has made it), then each way the page reaches the OS by itself.
            yield* Effect.promise(() => page.click("#file"));
            const opened = context.waitForEvent("page");
            yield* Effect.promise(() => page.click("#popup"));
            yield* Effect.promise(() => opened);
            const renderer = yield* Effect.promise(() =>
              page.evaluate(() =>
                (
                  window as unknown as {
                    __tryRendererPaths: () => Promise<Record<string, unknown>>;
                  }
                ).__tryRendererPaths(),
              ),
            );
            return { report: yield* app.report, page: pageState, size, renderer };
          }),
        );
      }),
    60_000,
  );

  it("has every window hidden, unfocused, invisible and made hidden by the trap", () => {
    assert.isAbove(seen.report.windows.length, 0);
    for (const w of seen.report.windows) {
      assert.isFalse(w.visible);
      assert.isFalse(w.focused);
      assert.strictEqual(w.opacity, 0);
      assert.isTrue(w.trapped);
      assert.isTrue(w.adopted);
    }
    assert.deepStrictEqual(seen.report.violations, []);
    assert.deepStrictEqual(seen.report.errors, []);
    assert.isTrue(seen.report.gate.open);
    assert.isFalse(seen.report.gate.timedOut);
  });

  it("sizes the window to the viewport, and the page believes it has focus", () => {
    assert.deepStrictEqual(seen.size, { width: 900, height: 600, dpr: 2, focused: true });
  });

  it("refuses what a page would show by itself: a notification, a file dialog, printing, a link", () => {
    // The app's handlers grant everything; they see the permissions screenplay doesn't refuse.
    const { asked, ...renderer } = seen.renderer as { asked: string[] };
    assert.include(asked, "check midi");
    assert.deepStrictEqual(
      asked.filter((a) => a.includes("notifications")),
      [],
    );
    assert.deepStrictEqual(renderer, {
      midi: "granted",
      permission: "denied",
      requested: "denied",
      notification: "error",
      shellGuarded: true,
      confirm: false,
      printGuarded: true,
      picker: "AbortError",
    });
    const guarded = seen.report.guarded.map((g) => `${g.what}${g.detail ? ` ${g.detail}` : ""}`);
    for (const what of [
      "page.notifications",
      "shell.openExternal https://example.com/from-the-page",
      "dialog.showMessageBox A confirm from the page",
      "page.print",
      "page.showSaveFilePicker",
      "page.fileChooser",
    ])
      assert.ok(
        guarded.some((g) => g.startsWith(what)),
        `${what} in ${guarded.join(", ")}`,
      );
    // The window the page opened is the second, hidden like the first: see the test before.
    assert.strictEqual(seen.report.windows.length, 2);
  });

  it("stops what would show a window, take focus or reach the screen", () => {
    const guarded = new Set(seen.report.guarded.map((g) => g.what));
    for (const what of [
      "BrowserWindow.show",
      "BrowserWindow.focus",
      "app.focus",
      "app.setPath(userData)",
      "shell.openExternal",
      "dialog.showMessageBox",
      "Notification.show",
      "globalShortcut.register",
      "app.relaunch",
      ...(process.platform === "win32"
        ? [
            "app.setJumpList",
            "app.setUserTasks",
            "app.addRecentDocument",
            "app.clearRecentDocuments",
          ]
        : []),
    ])
      assert.ok(guarded.has(what), `${what} in ${[...guarded].join(", ")}`);
  });
});

describe("an app with a renderer menu bar", () => {
  let selected = false;
  let events: RecordingManifest["events"] = [];
  beforeAll(
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "screenplay-renderer-menu-"));
        try {
          const res = yield* record(
            defineScenario(
              {
                ...appConfig,
                app: { ...appConfig.app, env: { SCREENPLAY_FIXTURE_MODE: "renderer-menu" } },
              },
              async (s) => {
                await s.page
                  .setContent(`<div role="menubar"><button role="menuitem" onclick="document.querySelector('#menu').hidden=false">Go</button></div>
            <div role="menu" id="menu" hidden><button role="menuitem" aria-label="Go to File… Ctrl+P" onclick="document.body.dataset.picked='yes';this.parentElement.hidden=true">Go to File…</button></div>`);
                await s.startRecording();
                await s.menu("Go > Go to File...");
                selected = await s.page.evaluate(() => document.body.dataset.picked === "yes");
                await s.page.evaluate(() => {
                  document.querySelector<HTMLElement>("#menu")!.hidden = false;
                });
                await s.menu("Go to File...");
                await s.page.evaluate(() => {
                  document.querySelector<HTMLElement>("#menu")!.hidden = false;
                  document.addEventListener("keydown", (e) => {
                    if (e.key === "Escape")
                      document.querySelector<HTMLElement>("#menu")!.hidden = true;
                  });
                });
                await s.menu("Go > Go to File...");
                await s.stopRecording();
              },
            ),
            { outDir: dir, onAppSpawn: watch },
          );
          events = res.manifest.events;
        } finally {
          rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        }
      }),
    30_000,
  );
  it("picks renderer app and context menus, and logs menus already present in the frames", () => {
    assert.isTrue(selected);
    assert.deepStrictEqual(
      events.filter((e) => e.type === "menuPick").map((e) => e.labels),
      [["Go", "Go to File..."], ["Go to File..."], ["Go", "Go to File..."]],
    );
    assert.isTrue(events.some((e) => e.type === "menuOpen" && e.renderer));
  });
});

describe("an app whose windows ask to be shown", () => {
  let seen: { report: AppReport | string; watched: () => Watch[] };
  beforeAll(
    () =>
      Effect.gen(function* () {
        const { exit, watched } = yield* launch("explicit-show");
        seen = { report: Exit.isSuccess(exit) ? exit.value : String(exit.cause), watched };
      }),
    60_000,
  );

  it("keeps a BrowserWindow with show, opacity 1 and paintWhenInitiallyHidden hidden, and a full-screen BaseWindow", () => {
    assert.notStrictEqual(typeof seen.report, "string", String(seen.report));
    const report = seen.report as AppReport;
    assert.strictEqual(report.windows.length, 2);
    for (const w of report.windows) {
      assert.isFalse(w.visible, `window ${w.id}`);
      assert.isFalse(w.focused, `window ${w.id}`);
      assert.strictEqual(w.opacity, 0, `window ${w.id}`);
      assert.isTrue(w.trapped && w.adopted && w.paints, `window ${w.id}`);
    }
    assert.deepStrictEqual(report.violations, []);
    assert.deepStrictEqual(report.errors, []);
  });

  it.skipIf(!watched)("never showed either window, watched from outside", () => {
    assert.isAbove(seen.watched().length, 0);
    assert.deepStrictEqual(brokeTheRule(seen.watched()), []);
  });
});

describe("an app whose window options screenplay can't see", () => {
  /** A value for each option the trap watches, so the window's options set them all. */
  const every: Record<(typeof TRAPPED_OPTIONS)[number], unknown> = {
    enableLargerThanScreen: false,
    titleBarStyle: "default",
    paintWhenInitiallyHidden: true,
    hiddenInMissionControl: false,
    tabbingIdentifier: "screenplay-fixture",
    zoomToPageWidth: false,
    simpleFullscreen: false,
    visualEffectState: "followWindow",
    acceptFirstMouse: false,
    disableAutoHideCursor: false,
    trafficLightPosition: { x: 12, y: 12 },
    autoHideMenuBar: false,
  };
  const refused: Record<string, { message: string; watched: () => Watch[] }> = {};
  beforeAll(
    () =>
      Effect.gen(function* () {
        for (const [mode, env] of [
          ["own-options", { SCREENPLAY_FIXTURE_OWN: JSON.stringify(every) }],
          ["no-prototype", {}],
        ] as const) {
          const { exit, watched } = yield* launch(mode, env);
          refused[mode] = {
            message: Exit.isFailure(exit) ? String(exit.cause) : "it launched",
            watched,
          };
        }
      }),
    90_000,
  );

  it("is ended before Electron shows the window, and says why", () => {
    for (const [mode, { message }] of Object.entries(refused)) {
      assert.include(message, "was refused, and ended before it could show a window", mode);
      assert.include(message, "could not see the BrowserWindow", mode);
      assert.include(message, "Nothing reached the screen", mode);
    }
  });

  it.skipIf(!watched)("never showed the window, watched from outside", () => {
    for (const [mode, { watched: ws }] of Object.entries(refused)) {
      assert.isAbove(ws().length, 0, mode);
      assert.deepStrictEqual(brokeTheRule(ws()), [], mode);
    }
  });
});

describe("an app that turned off the inspect fuse", () => {
  let refused: { message: string; spawned: number };
  beforeAll(
    () =>
      Effect.gen(function* () {
        // A copy of Electron with EnableNodeCliInspectArguments off, by a byte in its fuse wire.
        // APFS clones the copy, so it costs no disk; it is never launched.
        const dir = mkdtempSync(join(tmpdir(), "screenplay-fuse-off-"));
        const bundle = electron.replace(/\/Contents\/MacOS\/[^/]+$/, "");
        const copy =
          process.platform === "darwin" ? join(dir, "Electron.app") : join(dir, "electron");
        // Symlinks are copied as they are: resolved, the framework's would point back into the
        // original, and the patch below would change it.
        cpSync(process.platform === "darwin" ? bundle : dirname(electron), copy, {
          recursive: true,
          verbatimSymlinks: true,
          mode: constants.COPYFILE_FICLONE,
        });
        const exe =
          process.platform === "darwin"
            ? join(copy, "Contents", "MacOS", "Electron")
            : join(copy, "electron.exe");
        const { fuseFile } = yield* findApp(exe);
        const real = realpathSync(fuseFile);
        if (!real.startsWith(realpathSync(dir)))
          throw new Error(
            `The copy's fuse file ${real} is outside the copy; refusing to patch it.`,
          );
        const bytes = readFileSync(real);
        const at = bytes.indexOf(Buffer.from(FUSE_SENTINEL, "latin1"));
        const fd = openSync(real, "r+");
        writeSync(fd, Buffer.from("0"), 0, 1, at + FUSE_SENTINEL.length + 2 + 3);
        closeSync(fd);
        let spawned = 0;
        const exit = yield* Effect.exit(
          record(
            defineScenario(
              { name: "fuse-off", app: { path: exe, args: [fixture] }, viewport },
              async () => {},
            ),
            { outDir: join(dir, "take"), onAppSpawn: () => spawned++ },
          ),
        );
        refused = {
          message: Exit.isFailure(exit) ? String(exit.cause) : "it recorded",
          spawned,
        };
        rmSync(dir, { recursive: true, force: true });
      }),
    60_000,
  );

  it("is refused before it starts, saying which fuse and what to do", () => {
    assert.strictEqual(refused.spawned, 0);
    assert.include(refused.message, "turned off the Electron fuse screenplay needs");
    assert.include(refused.message, "EnableNodeCliInspectArguments is off");
    assert.include(refused.message, "Nothing was launched");
  });
});

describe("a rehearsal session on an app", () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-electron-session-"));
  const env = {
    ...process.env,
    SCREENPLAY_SESSION_FILE: join(dir, "session.json"),
    ...(process.platform === "win32" && watched
      ? {
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require=${JSON.stringify(resolve("test/fixtures/electron/watchdog.cjs"))}`,
        }
      : {}),
  };
  const cli = (...args: string[]) =>
    new Promise<{ code: number; out: string }>((done) =>
      execFile(
        process.execPath,
        [...CLI, ...args],
        { env, cwd: dir, windowsHide: true },
        (error, stdout, stderr) => done({ code: error ? 1 : 0, out: stdout + stderr }),
      ),
    );
  let steps: Record<string, { code: number; out: string }> = {};
  let exported = "";
  let stopped: { left: boolean; profile: boolean };
  beforeAll(async () => {
    env.SCREENPLAY_SESSION_PORT = String(await sessionPort());
    const started = await cli(
      "session",
      "start",
      "--app",
      electron,
      "--app-arg",
      fixture,
      "--viewport",
      "900x600",
    );
    assert.strictEqual(started.code, 0, started.out);
    const info = JSON.parse(readFileSync(env.SCREENPLAY_SESSION_FILE, "utf8")) as {
      userDataDir: string;
      app: { pid: number };
    };
    // Windows CLI launches (including the daemon and export replay) are already watched at
    // spawn by the preload. A second monitor would contend for the same native evidence file.
    if (process.platform !== "win32") watch(info.app.pid);
    steps = { started };
    steps.click = await cli("do", "click", "Click me");
    steps.right = await cli("do", "right-click", "css=#hover");
    steps.pick = await cli("do", "menu", "Mark red");
    steps.app = await cli("do", "menu", "Test > Increment");
    steps.missing = await cli("do", "menu", "Test > Nope");
    steps.look = await cli("look");
    steps.export = await cli("session", "export", join(dir, "rehearsed.ts"), "--name", "rehearsed");
    exported = existsSync(join(dir, "rehearsed.ts"))
      ? readFileSync(join(dir, "rehearsed.ts"), "utf8")
      : "";
    // A menu the app closes itself: once it has, a pick goes to the app menu. After the export,
    // whose check replays the steps without their waits, before the app has closed it.
    steps.fleeting = await cli("do", "right-click", "css=#fleeting");
    steps.waited = await cli("do", "wait", "700");
    steps.afterClose = await cli("do", "menu", "Test > Increment");
    steps.stop = await cli("session", "stop");
    let alive = true;
    try {
      process.kill(info.app.pid, 0);
    } catch {
      alive = false;
    }
    stopped = { left: alive, profile: existsSync(info.userDataDir) };
  }, 120_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("starts on the app, hidden", () => {
    assert.strictEqual(steps.started.code, 0, steps.started.out);
    assert.include(steps.started.out, '"status": "started"');
    assert.include(steps.started.out, '"app": {');
  });

  it("lists a right-click's native menu, since nothing shows on screen, and picks from it", () => {
    assert.strictEqual(steps.click.code, 0, steps.click.out);
    assert.include(steps.right.out, 'await s.click("#hover", { button: "right" });');
    assert.include(steps.right.out, "native menu open (drawn in the video, not on screen)");
    assert.include(steps.right.out, '"Share" › Copy link');
    assert.include(steps.right.out, '"Disabled thing" (disabled)');
    assert.include(steps.pick.out, 'await s.menu(["Mark red"]);');
    assert.include(steps.app.out, 'await s.menu(["Test","Increment"]);');
    assert.include(steps.fleeting.out, "Gone soon");
    assert.strictEqual(steps.afterClose.code, 0, steps.afterClose.out);
    assert.include(steps.afterClose.out, 'await s.menu(["Test","Increment"]);');
    assert.notInclude(steps.afterClose.out, "native menu open");
    assert.strictEqual(steps.missing.code, 1);
    assert.include(steps.missing.out, 'The "Test" submenu has no item "Nope". Its items:');
    assert.include(steps.look.out, "view: ");
  });

  it("exports a scenario that launches the app, verified on a fresh copy", () => {
    assert.include(steps.export.out, "✓ verified");
    assert.include(
      steps.export.out,
      `a fresh copy of ${process.platform === "win32" ? "electron" : "Electron"}`,
    );
    assert.include(exported, '"args":[');
    assert.include(exported, 'await s.click("#hover", { button: "right" });');
    assert.include(exported, 'await s.menu(["Mark red"]);');
    assert.notInclude(exported, "s.goto(");
  });

  it("quits the app and deletes its profile when it stops", () => {
    assert.include(steps.stop.out, '"status": "stopped"');
    assert.deepStrictEqual(stopped, { left: false, profile: false });
  });

  it.skipIf(!watched)("never showed the app's window, watched from outside", () => {
    for (const w of watches) assert.deepStrictEqual(w.violations, []);
    if (process.platform === "win32") {
      const directory = process.env.SCREENPLAY_MONITOR_LOG_DIR!;
      const logs = readdirSync(directory).filter((f) => f.endsWith(".native.jsonl"));
      assert.isAbove(logs.length, 0);
      for (const file of logs)
        for (const line of readFileSync(join(directory, file), "utf8").trim().split(/\r?\n/))
          assert.deepStrictEqual(windowsWatchdog.violationsOf(JSON.parse(line), -1), [], file);
    }
  });
});
