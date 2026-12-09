import { afterAll, assert, describe, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { mkdirSync, mkdtempSync as makeTemp, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserSettingsIgnoredByApp, resolveApp, resolveConfig } from "../src/config.js";
import {
  acquireApp,
  checkApp,
  killSurvivors,
  killTree,
  parsePs,
  parseWin32Processes,
  signalable,
  startProcess,
  treeOf,
} from "../src/electron/launch.js";
import { FUSE_SENTINEL, FuseScanner, fuseReport, readFuses } from "../src/electron/fuses.js";
import { findApp } from "../src/electron/binary.js";
import { CRITICAL_GUARDS, hookSource, TRAPPED_OPTIONS } from "../src/electron/hook.js";
import { exportScenario } from "../src/runner/live.js";
import { decodeUserConfig } from "../src/schema/config.js";

/** Folders the tests make, removed after them. */
const made: string[] = [];
const mkdtempSync = (prefix: string) => {
  const dir = makeTemp(prefix);
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** A fuse wire as Electron writes it: the sentinel, version 1, its length, and a byte per fuse. */
const wire = (fuses: string) =>
  Buffer.concat([
    Buffer.from(FUSE_SENTINEL, "latin1"),
    Buffer.from([1, fuses.length]),
    Buffer.from(fuses, "latin1"),
  ]);

/** Bytes around the wires, so a scan has to find them. */
const binary = (...wires: Buffer[]) =>
  Buffer.concat([
    Buffer.alloc(1000, 7),
    ...wires.flatMap((w) => [w, Buffer.alloc(500, 3)]),
    Buffer.alloc(300, 9),
  ]);

/** Feed `bytes` to a scanner in chunks of `size`. */
const scan = (bytes: Buffer, size: number) => {
  const scanner = new FuseScanner();
  for (let i = 0; i < bytes.length; i += size) scanner.push(bytes.subarray(i, i + size));
  return scanner.wires;
};

describe("the fuse reader", () => {
  it("finds the wire and reads each fuse, however the chunks cut it", () => {
    const bytes = binary(wire("1011r010"));
    const sentinelAt = 1000;
    // Every chunk size from one that splits the sentinel itself to one larger than the file.
    for (const size of [1, 7, 31, 32, 33, 34, 35, 40, 1001, 1020, 4096]) {
      const wires = scan(bytes, size);
      assert.strictEqual(wires.length, 1, `chunks of ${size}`);
      assert.strictEqual(wires[0].offset, sentinelAt, `chunks of ${size}`);
      assert.strictEqual(wires[0].version, 1);
      assert.deepStrictEqual(wires[0].fuses, [
        "on",
        "off",
        "on",
        "on",
        "removed",
        "off",
        "on",
        "off",
      ]);
    }
  });

  it("names the fuses and says whether the inspect fuse is on in every wire", () => {
    const on = fuseReport("x", scan(binary(wire("10010000"), wire("10010000")), 64));
    assert.strictEqual(on.wires, 2);
    assert.strictEqual(on.inspect, "on");
    assert.strictEqual(on.fuses.RunAsNode, "on");
    assert.strictEqual(on.fuses.EnableNodeCliInspectArguments, "on");
    // A universal build whose two halves disagree counts as off.
    const mixed = fuseReport("x", scan(binary(wire("10010000"), wire("10000000")), 64));
    assert.strictEqual(mixed.inspect, "off");
    assert.strictEqual(fuseReport("x", scan(binary(wire("100r")), 64)).inspect, "removed");
    // An Electron from before fuses has no wire, and its inspect flags work.
    assert.strictEqual(fuseReport("x", scan(binary(), 64)).inspect, "none");
    // A wire shorter than the inspect fuse doesn't say it is on.
    assert.strictEqual(fuseReport("x", scan(binary(wire("10")), 64)).inspect, "unknown");
  });

  it.effect("reads a file from disk", () =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(tmpdir(), "screenplay-fuses-"));
      const file = join(dir, "bin");
      writeFileSync(file, binary(wire("01110001")));
      const report = yield* readFuses(file);
      assert.strictEqual(report.inspect, "on");
      assert.strictEqual(report.fuses.GrantFileProtocolExtraPrivileges, "on");
    }),
  );
});

describe("an app's binary", () => {
  /** A Windows app on disk: its exe, with a fuse wire, beside resources\app.asar. */
  const windowsApp = (fuses: string) => {
    const dir = mkdtempSync(join(tmpdir(), "screenplay-winapp-"));
    mkdirSync(join(dir, "resources"));
    writeFileSync(join(dir, "resources", "app.asar"), "");
    writeFileSync(join(dir, "Notes.exe"), binary(wire(fuses)));
    return join(dir, "Notes.exe");
  };

  it.effect("refuses an app that turned the inspect fuse off, before launching it", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(checkApp({ path: windowsApp("10000000") }, "win32"));
      assert.include(error.message, "Notes turned off the Electron fuse screenplay needs");
      assert.include(error.message, "EnableNodeCliInspectArguments is off");
      assert.include(error.message, "Nothing was launched");
      const ok = yield* checkApp({ path: windowsApp("10010000") }, "win32");
      assert.strictEqual(ok.binary.name, "Notes");
      assert.strictEqual(ok.fuses.inspect, "on");
    }),
  );

  it.effect("refuses a path that is missing or not Electron", () =>
    Effect.gen(function* () {
      const missing = yield* Effect.flip(checkApp({ path: "/nowhere/Notes.exe" }, "win32"));
      assert.include(missing.message, "No app at /nowhere/Notes.exe");
      const dir = mkdtempSync(join(tmpdir(), "screenplay-notelectron-"));
      writeFileSync(join(dir, "Tool.exe"), "MZ");
      const plain = yield* Effect.flip(checkApp({ path: join(dir, "Tool.exe") }, "win32"));
      assert.include(plain.message, "Tool.exe is not an Electron app");
    }),
  );
});

describe("Windows Electron runtime metadata", () => {
  it.effect("reads the bundled Electron version in flat and versioned installations", () =>
    Effect.gen(function* () {
      for (const layout of ["", "fd90a6deb0"]) {
        const dir = mkdtempSync(join(tmpdir(), "screenplay-runtime-"));
        const runtime = join(dir, layout);
        mkdirSync(join(runtime, "resources", "app"), { recursive: true });
        const exe = join(dir, "Code.exe");
        writeFileSync(exe, binary(wire("10010000")));
        writeFileSync(join(runtime, "version"), "43.8.13\r\n");
        const found = yield* checkApp({ path: exe }, "win32");
        assert.strictEqual(found.binary.exe, exe);
        assert.strictEqual(found.binary.fuseFile, exe);
        assert.strictEqual(found.binary.electron, "43.8.13");
        assert.strictEqual(found.fuses.inspect, "on");
      }
    }),
  );

  it.effect("refuses ambiguous versioned installs and directories named exe", () =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(tmpdir(), "screenplay-runtime-"));
      const exe = join(dir, "Code.exe");
      writeFileSync(exe, "MZ");
      for (const hash of ["aaaaaaaaaa", "bbbbbbbbbb"])
        mkdirSync(join(dir, hash, "resources", "app"), { recursive: true });
      const ambiguous = yield* Effect.flip(findApp(exe, "win32"));
      assert.include(ambiguous.message, "several versioned Electron resource folders");
      const folder = join(dir, "Folder.exe");
      mkdirSync(folder);
      const directory = yield* Effect.flip(findApp(folder, "win32"));
      assert.include(directory.message, "No app at");
    }),
  );
});

describe("the app config", () => {
  it.effect("decodes a path for each OS, args, env, a profile, a window and a timeout", () =>
    Effect.gen(function* () {
      const app = {
        path: { mac: "/Applications/Notes.app", windows: "C:\\Notes\\Notes.exe" },
        args: ["--extensions-dir={profile}/extensions", "/work"],
        env: { NOTES_DEMO: "1" },
        profile: "demo-profile",
        window: "workbench",
        timeout: 60000,
      };
      const config = yield* decodeUserConfig({ app });
      assert.deepStrictEqual(config.app, app);
      const bad = yield* Effect.flip(
        decodeUserConfig({ app: { path: 3, timeout: -1 } }, "--config"),
      );
      assert.include(bad.message, "app.path");
      assert.include(bad.message, "app.timeout");
    }),
  );

  it("fills in this OS's path and the defaults, or says why there is none", () => {
    const app = { path: { mac: "/Applications/Notes.app" }, args: ["/work"] };
    assert.deepStrictEqual(resolveApp(app, "darwin"), {
      path: "/Applications/Notes.app",
      args: ["/work"],
      env: {},
      profile: undefined,
      window: undefined,
      timeout: 30000,
    });
    const windows = resolveApp(app, "win32");
    assert.ok("error" in windows);
    assert.include(windows.error, "app.path has no windows entry");
    const linux = resolveApp({ path: "/opt/notes" }, "linux");
    assert.ok("error" in linux && linux.error.includes("macOS and Windows"));
    assert.strictEqual(
      (resolveApp({ path: "C:\\Notes.exe" }, "win32") as { path: string }).path,
      "C:\\Notes.exe",
    );
  });

  it("names the browser settings an app does not use", () => {
    assert.deepStrictEqual(browserSettingsIgnoredByApp(resolveConfig().browser), []);
    assert.deepStrictEqual(
      browserSettingsIgnoredByApp(
        resolveConfig({
          browser: { headless: false, args: ["--x"], userDataDir: "/p", executablePath: "/c" },
        }).browser,
      ),
      ["browser.executablePath", "browser.headless", "browser.userDataDir", "browser.args"],
    );
  });
});

describe("the hook", () => {
  it("is one expression that compiles on its own, and names the guards a take can't do without", () => {
    const source = hookSource({
      profile: "/tmp/p",
      width: 1280,
      height: 800,
      deviceScaleFactor: 2,
      gateMs: 30000,
      parentPid: 4242,
    });
    // Compiled, not run: it runs only in an Electron main process.
    assert.doesNotThrow(() => new Function(`return ${source};`));
    assert.include(source, '"profile":"/tmp/p"');
    for (const guard of CRITICAL_GUARDS) assert.include(source, `install("${guard}"`);
    // The window trap watches every option the e2e test sets all of to prove a refusal.
    assert.include(source, `"trapped":${JSON.stringify(TRAPPED_OPTIONS)}`);
  });
});

describe("an app's process", () => {
  it("never signals a pid that would reach more than the one process", () => {
    // -1 is every process the user owns, 0 and other negatives a process group, 1 launchd or init.
    const bad = [-1, 0, 1, -4242, Number.NaN, 1.5, Infinity, undefined, null, "4242"];
    for (const pid of bad) assert.isFalse(signalable(pid), String(pid));
    assert.isTrue(signalable(4242));
    const signalled: number[] = [];
    for (const pid of bad)
      killTree(pid as number, (p) => {
        signalled.push(p);
        return true;
      });
    assert.deepStrictEqual(signalled, []);
  });

  it.effect("fails cleanly when the binary is missing, with no process to signal", () =>
    Effect.gen(function* () {
      const exitHandlers = process.listenerCount("exit");
      const error = yield* Effect.flip(
        startProcess("/nowhere/Ghost.app/Contents/MacOS/Ghost", [], {}, "Ghost", () => {}),
      );
      assert.include(error.message, "Ghost could not be started: there is no program at /nowhere");
      assert.include(error.message, "Nothing was launched");
      assert.strictEqual(process.listenerCount("exit"), exitHandlers);
    }),
  );

  it.skipIf(process.platform !== "darwin")(
    "refuses an app bundle whose binary is missing: no pid is watched or killed",
    async () => {
      // An Electron bundle on disk, with its fuse on, whose binary isn't there.
      const dir = mkdtempSync(join(tmpdir(), "screenplay-ghostapp-"));
      const bundle = join(dir, "Ghost.app");
      const framework = join(bundle, "Contents", "Frameworks", "Electron Framework.framework");
      mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true });
      mkdirSync(framework, { recursive: true });
      writeFileSync(
        join(bundle, "Contents", "Info.plist"),
        `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Ghost</string></dict></plist>`,
      );
      writeFileSync(join(framework, "Electron Framework"), binary(wire("10010000")));
      mkdirSync(join(framework, "Resources"));
      writeFileSync(
        join(framework, "Resources", "Info.plist"),
        `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleVersion</key><string>45.6.0</string></dict></plist>`,
      );
      const cfg = resolveConfig({ app: { path: bundle }, viewport: { width: 400, height: 300 } });
      const spawned: number[] = [];
      const exitHandlers = process.listenerCount("exit");
      const exit = await Effect.runPromiseExit(
        Effect.scoped(
          acquireApp(cfg, cfg.viewport, () => {}, { onSpawn: (pid) => spawned.push(pid) }),
        ),
      );
      assert.ok(Exit.isFailure(exit));
      assert.include(String(exit.cause), "Ghost could not be started: there is no program at");
      // No pid reached the watchers, and nothing will kill one when screenplay exits.
      assert.deepStrictEqual(spawned, []);
      assert.strictEqual(process.listenerCount("exit"), exitHandlers);
    },
  );
});

describe("cleaning up after an app", () => {
  it("lists processes with their parents and start times, from ps and from Win32_Process", () => {
    assert.deepStrictEqual(
      parsePs("    1     0 Wed Dec  2 15:54:37 2026\n  4242   777 Thu Dec  3 09:01:02 2026  \n\n"),
      [
        { pid: 1, ppid: 0, started: "Wed Dec 2 15:54:37 2026" },
        { pid: 4242, ppid: 777, started: "Thu Dec 3 09:01:02 2026" },
      ],
    );
    assert.deepStrictEqual(
      parseWin32Processes("4 0 133982000000000000\r\n6120 4 133982123456789012\r\nnoise\r\n"),
      [
        { pid: 4, ppid: 0, started: "133982000000000000" },
        { pid: 6120, ppid: 4, started: "133982123456789012" },
      ],
    );
  });

  // The app (100) with a renderer (101) whose own helper (102) is two levels down, beside a
  // process of someone else's (200).
  const before = [
    { pid: 1, ppid: 0, started: "boot" },
    { pid: 50, ppid: 1, started: "t0" },
    { pid: 100, ppid: 50, started: "t1" },
    { pid: 101, ppid: 100, started: "t2" },
    { pid: 102, ppid: 101, started: "t3" },
    { pid: 200, ppid: 1, started: "t4" },
  ];

  it("finds the app's whole tree while it runs", () => {
    assert.deepStrictEqual(
      treeOf(100, before).map((p) => p.pid),
      [100, 101, 102],
    );
  });

  it("kills only what outlived the app: same pid, same start time", () => {
    const tree = treeOf(100, before);
    // The app has exited. Its helper 101 is still running, now under pid 1, as on Windows; 102's
    // pid now belongs to a program started since; 200 was never the app's.
    const after = [
      { pid: 1, ppid: 0, started: "boot" },
      { pid: 101, ppid: 1, started: "t2" },
      { pid: 102, ppid: 1, started: "t9" },
      { pid: 200, ppid: 1, started: "t4" },
    ];
    const signalled: Array<[number, unknown]> = [];
    const taskkilled: number[] = [];
    const record = {
      kill: (pid: number, sig: unknown) => {
        signalled.push([pid, sig]);
        return true;
      },
      taskkill: (pid: number) => void taskkilled.push(pid),
    };
    assert.deepStrictEqual(killSurvivors(tree, after, { platform: "darwin", ...record }), [101]);
    assert.deepStrictEqual(signalled, [[101, "SIGKILL"]]);
    assert.deepStrictEqual(taskkilled, []);
    signalled.length = 0;
    // On Windows by taskkill /T, which a survivor still heads.
    assert.deepStrictEqual(killSurvivors(tree, after, { platform: "win32", ...record }), [101]);
    assert.deepStrictEqual(taskkilled, [101]);
    assert.deepStrictEqual(signalled, []);
    // A listing that failed is empty: nothing is killed on a guess.
    assert.deepStrictEqual(killSurvivors(tree, [], { platform: "win32", ...record }), []);
  });
});

describe("exporting a rehearsal of an app", () => {
  const app = { path: "/Applications/Notes.app", args: ["--folder", "{profile}/notes"] };
  const exported = (importFrom?: string) =>
    exportScenario({
      name: "rehearsed",
      startUrl: "file:///index.html",
      block: '    await s.click("#b");',
      importFrom,
      pkg: "screenplay-video",
      viewport: { width: 900, height: 600, deviceScaleFactor: 2 },
      app,
    });

  it("keeps the session's app over a base scenario's config, and opens no page", () => {
    // A session started as `session start --scenario base.ts --app <app>`, on a web base.
    const source = exported("./base.js");
    assert.include(
      source,
      `defineScenario({ ...base.config, name: "rehearsed", app: ${JSON.stringify(app)} }`,
    );
    assert.notInclude(source, "s.goto(");
  });

  it("names the app in a scenario of its own", () => {
    const source = exported();
    assert.include(source, `name: "rehearsed", app: ${JSON.stringify(app)}, viewport:`);
    assert.notInclude(source, "s.goto(");
  });
});
