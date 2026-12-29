import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Effect } from "effect";
import { resolveConfig, resolveWindow } from "../src/config.js";
import { decodeUserConfig } from "../src/schema/config.js";
import {
  findNativeBinary,
  isElectronBinaryPath,
  NATIVE_PLATFORM_PACKAGES,
  platformPackagesFor,
} from "../src/native/binary.js";
import {
  appConfigFromArg,
  boundsEqual,
  isNativeAppConfig,
  macPermissionMessage,
  openNativeApp,
  resolveNativeAppSelector,
  selectNativeWindow,
} from "../src/native/driver.js";
import { acquireNativeClient, type NativeNode } from "../src/native/client.js";
import {
  captureNativeStill,
  durableNativeSelector,
  expandFailClosed,
  matchNativeNodes,
  nativeInventoryPage,
} from "../src/native/session-ops.js";
import { nativeAddressFor, stepToCode } from "../src/runner/live.js";
import { Session } from "../src/runner/session.js";
import { layout } from "../src/compositor/render.js";

const tmp = mkdtempSync(join(tmpdir(), "screenplay-native-unit-"));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("native binary resolution", () => {
  it("maps macOS arm64/x64 and Windows x64/arm64 to @screenplay-video/native-* packages", () => {
    expect(NATIVE_PLATFORM_PACKAGES.map((p) => p.packageName)).toEqual([
      "@screenplay-video/native-darwin-arm64",
      "@screenplay-video/native-darwin-x64",
      "@screenplay-video/native-win32-x64",
    ]);
    expect(platformPackagesFor("darwin", "arm64")[0]?.packageName).toBe(
      "@screenplay-video/native-darwin-arm64",
    );
    expect(platformPackagesFor("darwin", "x64")[0]?.packageName).toBe(
      "@screenplay-video/native-darwin-x64",
    );
    expect(platformPackagesFor("win32", "x64")[0]?.packageName).toBe(
      "@screenplay-video/native-win32-x64",
    );
    // Windows ARM64 falls back to the x64 helper under emulation.
    expect(platformPackagesFor("win32", "arm64")[0]?.packageName).toBe(
      "@screenplay-video/native-win32-x64",
    );
    expect(platformPackagesFor("linux", "x64")).toEqual([]);
  });

  it("honours SCREENPLAY_NATIVE_BINARY override and reports missing paths clearly", () => {
    const fakeBin = join(tmp, "fake-helper");
    writeFileSync(fakeBin, "#!/bin/sh\n");
    const found = findNativeBinary({ env: { SCREENPLAY_NATIVE_BINARY: fakeBin } });
    expect(found).toEqual({ path: fakeBin, source: "env" });

    const missing = findNativeBinary({
      env: { SCREENPLAY_NATIVE_BINARY: join(tmp, "does-not-exist") },
    });
    expect("error" in missing).toBe(true);
  });

  it("resolves installed optional npm package when present (and falls back to legacy screenplay-native)", () => {
    const pkgBin = join(tmp, "pkg-bin");
    writeFileSync(pkgBin, "");
    const asked: string[] = [];
    const found = findNativeBinary({
      platform: "darwin",
      arch: "arm64",
      env: {},
      resolveModule: (id) => {
        asked.push(id);
        return pkgBin;
      },
    });
    expect(asked).toEqual(["@screenplay-video/native-darwin-arm64/bin/screenplay-engine"]);
    expect(found).toEqual({
      path: pkgBin,
      source: "package",
      packageName: "@screenplay-video/native-darwin-arm64",
    });

    const legacyAsked: string[] = [];
    const legacy = findNativeBinary({
      platform: "darwin",
      arch: "arm64",
      env: {},
      resolveModule: (id) => {
        legacyAsked.push(id);
        if (id.endsWith("/bin/screenplay-engine")) throw new Error("missing");
        return pkgBin;
      },
    });
    expect(legacyAsked).toEqual([
      "@screenplay-video/native-darwin-arm64/bin/screenplay-engine",
      "@screenplay-video/native-darwin-arm64/bin/screenplay-native",
    ]);
    expect(legacy).toEqual({
      path: pkgBin,
      source: "package",
      packageName: "@screenplay-video/native-darwin-arm64",
    });
  });

  it("honours SCREENPLAY_ENGINE_BINARY with SCREENPLAY_NATIVE_BINARY taking precedence", () => {
    const engineBin = join(tmp, "screenplay-engine-env");
    const nativeBin = join(tmp, "screenplay-native-env");
    writeFileSync(engineBin, "#!/bin/sh\n");
    writeFileSync(nativeBin, "#!/bin/sh\n");

    expect(findNativeBinary({ env: { SCREENPLAY_ENGINE_BINARY: engineBin } })).toEqual({
      path: engineBin,
      source: "env",
    });
    expect(
      findNativeBinary({
        env: { SCREENPLAY_NATIVE_BINARY: nativeBin, SCREENPLAY_ENGINE_BINARY: engineBin },
      }),
    ).toEqual({
      path: nativeBin,
      source: "env",
    });
    expect(
      "error" in findNativeBinary({ env: { SCREENPLAY_ENGINE_BINARY: join(tmp, "missing") } }),
    ).toBe(true);
  });

  it("refuses Linux cleanly when no env override is set", () => {
    const res = findNativeBinary({ platform: "linux", arch: "x64", env: {} });
    expect("error" in res && res.error).toContain("macOS and Windows");
  });

  it("distinguishes Electron bundles from native macOS apps", () => {
    const nativeApp = join(tmp, "Notes.app");
    mkdirSync(join(nativeApp, "Contents", "MacOS"), { recursive: true });
    expect(isElectronBinaryPath(nativeApp, "darwin")).toBe(false);

    const electronApp = join(tmp, "Code.app");
    mkdirSync(join(electronApp, "Contents", "Frameworks", "Electron Framework.framework"), {
      recursive: true,
    });
    expect(isElectronBinaryPath(electronApp, "darwin")).toBe(true);
  });
});

describe("native config, schema and window chrome", () => {
  it("accepts frame.window: 'native' and draws no synthetic browser title bar", () => {
    const cfg = resolveConfig({ frame: { window: "native" } });
    expect(resolveWindow(cfg.frame.window)).toBeNull();
    const laid = layout(cfg, 1280, 800);
    expect(laid.bar).toBeNull();
    expect(laid.window).toEqual(laid.content);
  });

  it("decodes native app config fields through the config schema", async () => {
    const decoded = await Effect.runPromise(
      decodeUserConfig(
        {
          app: {
            driver: "native",
            bundleId: "com.apple.TextEdit",
            name: { mac: "TextEdit", windows: "notepad" },
            cua: true,
            window: "Untitled",
          },
          frame: { window: "native" },
        },
        "test",
      ),
    );
    expect(decoded.app?.driver).toBe("native");
    expect(decoded.app?.bundleId).toBe("com.apple.TextEdit");
    expect(decoded.app?.cua).toBe(true);
    expect(decoded.frame?.window).toBe("native");
  });

  it("parses CLI/MCP --app arguments into path, bundleId or name", () => {
    expect(appConfigFromArg("/System/Applications/Calculator.app", { platform: "darwin" })).toEqual(
      {
        path: "/System/Applications/Calculator.app",
      },
    );
    expect(appConfigFromArg("com.apple.TextEdit", { platform: "darwin", cua: true })).toEqual({
      bundleId: "com.apple.TextEdit",
      cua: true,
    });
    expect(appConfigFromArg("Calculator", { platform: "darwin", driver: "native" })).toEqual({
      driver: "native",
      name: "Calculator",
    });
    expect(appConfigFromArg("C:\\Windows\\notepad.exe", { platform: "win32" }).path).toContain(
      "notepad.exe",
    );
  });

  it("routes Electron vs native apps cleanly in auto mode", () => {
    const electronApp = join(tmp, "ElectronDemo.app");
    mkdirSync(join(electronApp, "Contents", "Frameworks", "Electron Framework.framework"), {
      recursive: true,
    });
    expect(isNativeAppConfig({ path: electronApp }, "darwin")).toBe(false);
    expect(isNativeAppConfig({ path: electronApp, driver: "native" }, "darwin")).toBe(true);
    expect(isNativeAppConfig({ bundleId: "com.apple.TextEdit" }, "darwin")).toBe(true);
    expect(isNativeAppConfig({ name: "Calculator" }, "darwin")).toBe(true);
  });

  it("resolves platform-specific selectors and refuses missing OS entries", () => {
    const mac = resolveNativeAppSelector(
      { bundleId: "com.apple.TextEdit", name: { mac: "TextEdit", windows: "notepad" } },
      "darwin",
    );
    expect("selector" in mac && mac.selector).toEqual({
      bundleId: "com.apple.TextEdit",
      name: "TextEdit",
    });

    const win = resolveNativeAppSelector(
      { bundleId: "com.apple.TextEdit", name: { mac: "TextEdit", windows: "notepad" } },
      "win32",
    );
    expect("selector" in win && win.selector).toEqual({ name: "notepad" });

    const missing = resolveNativeAppSelector({ name: { mac: "TextEdit" } }, "win32");
    expect("error" in missing).toBe(true);
  });

  it("formats macOS permission messages with the responsible host app name", () => {
    const msg = macPermissionMessage({
      os: "macos",
      arch: "aarch64",
      version: "0.0.1",
      permissions: { accessibility: false, screenRecording: true },
      permissionHost: {
        name: "T3 Code",
        bundleId: "com.t3tools.t3code",
        path: "/Applications/T3 Code.app",
        pid: 123,
      },
      screenLocked: false,
    });
    expect(msg).toContain("Accessibility");
    expect(msg).toContain('"T3 Code"');
    expect(msg).not.toContain("Screen Recording");

    expect(
      macPermissionMessage({
        os: "macos",
        arch: "aarch64",
        version: "0.0.1",
        permissions: { accessibility: true, screenRecording: true },
        screenLocked: false,
      }),
    ).toBeNull();
  });

  it("selects the largest non-minimized matching window and rejects minimized/missing ones", () => {
    const empty = selectNativeWindow([], "TextEdit");
    expect("error" in empty && empty.error).toContain("open TextEdit first");

    const minimized = selectNativeWindow(
      [
        {
          windowId: "1",
          pid: 10,
          title: "Doc",
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          scale: 2,
          onScreen: false,
          minimized: true,
        },
      ],
      "TextEdit",
    );
    expect("error" in minimized && minimized.error).toContain("minimized");

    const picked = selectNativeWindow(
      [
        {
          windowId: "1",
          pid: 10,
          title: "Small",
          bounds: { x: 0, y: 0, width: 200, height: 100 },
          scale: 2,
          onScreen: true,
          minimized: false,
        },
        {
          windowId: "2",
          pid: 10,
          title: "Main Document",
          bounds: { x: 100, y: 100, width: 1000, height: 700 },
          scale: 2,
          onScreen: true,
          minimized: false,
        },
      ],
      "TextEdit",
    );
    expect("windowId" in picked && picked.windowId).toBe("2");
  });

  it("expands fail-closed redaction boxes with safety margin or full stage", () => {
    expect(
      expandFailClosed([{ x: 100, y: 100, width: 200, height: 40 }], { width: 800, height: 600 }),
    ).toEqual([{ x: 68, y: 68, width: 264, height: 104 }]);
    expect(expandFailClosed(undefined, { width: 800, height: 600 })).toEqual([
      { x: 0, y: 0, width: 800, height: 600 },
    ]);
    expect(
      boundsEqual(
        { x: 10, y: 20, width: 800, height: 600 },
        { x: 10.5, y: 20, width: 800, height: 600 },
      ),
    ).toBe(true);
    expect(
      boundsEqual(
        { x: 10, y: 20, width: 800, height: 600 },
        { x: 40, y: 20, width: 800, height: 600 },
      ),
    ).toBe(false);
  });

  it("matches native nodes by id, role+name, text and prefers unique id for durable addresses", () => {
    const nodes: NativeNode[] = [
      {
        ref: "1.0",
        role: "button",
        nativeRole: "AXButton",
        name: "Increment",
        id: "increment",
        rect: { x: 10, y: 10, width: 80, height: 30 },
        enabled: true,
        focused: false,
        actions: ["press"],
      },
      {
        ref: "1.1",
        role: "textbox",
        nativeRole: "AXTextField",
        name: "Title",
        rect: { x: 10, y: 60, width: 200, height: 30 },
        enabled: true,
        focused: false,
        actions: ["type", "setValue", "selectAll"],
      },
    ];
    expect(matchNativeNodes(nodes, { id: "increment" })).toHaveLength(1);
    expect(matchNativeNodes(nodes, { role: "button", name: "Increment" })).toHaveLength(1);
    expect(matchNativeNodes(nodes, { text: "Title" })).toHaveLength(1);
    expect(matchNativeNodes(nodes, "id=increment")).toHaveLength(1);
    expect(durableNativeSelector(nodes[0], nodes)).toEqual({ id: "increment" });
    expect(durableNativeSelector(nodes[1], nodes)).toEqual({ role: "textbox", name: "Title" });

    const sampleEl = {
      handle: "@e1",
      tag: "AXButton",
      role: "button",
      name: "Increment",
      nameFrom: "accessibility",
      disabled: false,
      x: 10,
      y: 10,
      width: 80,
      height: 30,
      stable: { kind: "id", value: "increment" },
    };
    expect(nativeAddressFor(sampleEl, [sampleEl])).toEqual({ id: "increment" });
    expect(stepToCode({ verb: "setValue", target: { id: "title" }, value: "Launch" })).toBe(
      'await s.setValue({ id: "title" }, "Launch");',
    );
    expect(stepToCode({ verb: "selectAll", target: { id: "title" } })).toBe(
      'await s.selectAll({ id: "title" });',
    );
    expect(stepToCode({ verb: "setRange", target: { id: "slider" }, value: 75 })).toBe(
      'await s.setRange({ id: "slider" }, 75);',
    );
  });
});

describe("native client and session over mock helper", () => {
  const mockHelper = join(tmp, "mock-screenplay-native.mjs");
  const script = `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

let bounds = { x: 100, y: 100, width: 640, height: 480 };
let count = 0;
let text = "";
let slider = 50;
let capture = null;

const rl = createInterface({ input: process.stdin });
const reply = (id, result) => process.stdout.write(JSON.stringify({ id, ok: true, result }) + "\\n");
const fail = (id, code, message) => process.stdout.write(JSON.stringify({ id, ok: false, error: { code, message } }) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const { id, cmd } = req;
  if (cmd === "hello") {
    return reply(id, {
      os: "macos",
      arch: "arm64",
      version: "0.0.1",
      permissions: { accessibility: true, screenRecording: true },
      permissionHost: { name: "TestHost", bundleId: "com.test.host", path: "/Applications/TestHost.app", pid: 1 },
      screenLocked: false,
    });
  }
  if (cmd === "windows") {
    return reply(id, [
      { windowId: "42", pid: 999, title: "Mock App", bounds, scale: 2, onScreen: true, minimized: false },
    ]);
  }
  if (cmd === "inventory") {
    return reply(id, {
      complete: true,
      nodes: [
        { ref: "1.0", role: "button", nativeRole: "AXButton", name: "Increment", id: "inc", rect: { x: 20, y: 20, width: 100, height: 32 }, enabled: true, focused: false, actions: ["press"] },
        { ref: "1.1", role: "textbox", nativeRole: "AXTextField", name: "Notes", id: "notes", value: text, rect: { x: 20, y: 70, width: 240, height: 32 }, enabled: true, focused: false, actions: ["type", "setValue", "selectAll"] },
        { ref: "1.2", role: "slider", nativeRole: "AXSlider", name: "Volume", id: "vol", value: slider, rect: { x: 20, y: 120, width: 200, height: 24 }, enabled: true, focused: false, actions: ["setRange", "increment", "decrement"] },
        { ref: "1.3", role: "scrollarea", nativeRole: "AXScrollArea", name: "List", id: "list", rect: { x: 20, y: 160, width: 300, height: 200 }, enabled: true, focused: false, actions: ["scroll"] },
      ],
    });
  }
  if (cmd === "act") {
    if (req.verb === "press") { count++; return reply(id, { route: "AXPress", ms: 5, verified: true, effect: "count -> " + count }); }
    if (req.verb === "type") { text += req.args.text; return reply(id, { route: "AXSelectedText", ms: 4, verified: true, effect: "typed" }); }
    if (req.verb === "setValue") { text = String(req.args.value); return reply(id, { route: "AXValue", ms: 4, verified: true, effect: "value set" }); }
    if (req.verb === "selectAll") { return reply(id, { route: "AXSelectedTextRange", ms: 3, verified: true, effect: "selected all" }); }
    if (req.verb === "setRange") { slider = req.args.value; return reply(id, { route: "AXValue", ms: 3, verified: true, effect: "slider -> " + slider }); }
    if (req.verb === "increment") { slider += 1; return reply(id, { route: "AXIncrement", ms: 3, verified: true, effect: "slider -> " + slider }); }
    if (req.verb === "decrement") { slider -= 1; return reply(id, { route: "AXDecrement", ms: 3, verified: true, effect: "slider -> " + slider }); }
    if (req.verb === "scroll") { return reply(id, { route: "AXScrollBar.AXValue", ms: 4, verified: true, effect: "scrolled" }); }
    if (req.verb === "menu") {
      if (req.args.path[1] === "MoveWindow") {
        bounds = { ...bounds, x: bounds.x + 120 };
      }
      if (req.args.path[1] === "NeedsCua" && !req.args.allowCua) {
        return fail(id, "menu_item_disabled", "Disabled in background; pass allowCua: true");
      }
      return reply(id, { route: req.args.allowCua ? "cua.invoke_menu" : "AXPress", ms: 6, verified: true, effect: "menu picked" });
    }
    return fail(id, "unknown_verb", "unknown verb");
  }
  if (cmd === "rects") {
    const rects = req.targets.map((t) => {
      if (t.id === "inc") return { x: 20, y: 20, width: 100, height: 32 };
      if (t.id === "notes") return { x: 20, y: 70, width: 240, height: 32 };
      return null;
    });
    return reply(id, { t: Date.now(), rects, bounds, minimized: false });
  }
  if (cmd === "screenshot") {
    if (req.windowId !== "42" || req.format !== "jpeg" || req.cursor !== false || req.filter !== "window") {
      return fail(id, "bad_params", "invalid still options");
    }
    if (req.quality === 70) return fail(id, "unknown_cmd", "old helper");
    if (req.quality === 71) return fail(id, "unknown_command", "old helper");
    if (req.quality === 72) return fail(id, "permission_denied", "no capture");
    if (req.quality !== 73) writeFileSync(req.path, Buffer.from([0xff, 0xd8, req.quality, 0xff, 0xd9]));
    return reply(id, { width: 1280, height: 960 });
  }
  if (cmd === "captureStart") {
    const origin = Date.now();
    const file = "f000000-t0.jpg";
    writeFileSync(join(req.dir, file), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    capture = { origin, file };
    return reply(id, { origin, width: 1280, height: 960, scale: 2, stage: { width: 640, height: 480 }, bounds, filter: "window", startMs: 1 });
  }
  if (cmd === "captureStop") {
    const c = capture;
    capture = null;
    return reply(id, { frames: c ? [{ t: c.origin + 16, file: c.file }] : [], frameSize: { width: 1280, height: 960 }, dropped: 0, stats: {} });
  }
  if (cmd === "quit") {
    reply(id, {});
    process.exit(0);
  }
  fail(id, "unknown_cmd", "unknown");
});
`;
  writeFileSync(mockHelper, script);
  chmodSync(mockHelper, 0o755);

  it("takes one still and falls back to recording only on an unknown command", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* openNativeApp({ name: "Mock App", driver: "native" }, () => {}, {
            binary: mockHelper,
            platform: "darwin",
          });
          expect(yield* captureNativeStill(handle)).toEqual(
            Buffer.from([0xff, 0xd8, 88, 0xff, 0xd9]),
          );
          for (const quality of [70, 71]) {
            expect(yield* captureNativeStill(handle, quality)).toEqual(
              Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
            );
          }
          expect(yield* captureNativeStill(handle, 72)).toBeNull();
          expect(yield* captureNativeStill(handle, 73)).toBeNull();
        }),
      ),
    );
  });

  it("drives verbs, redaction, opt-in Cua, and catches window movement mid-take", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* openNativeApp({ name: "Mock App", driver: "native" }, () => {}, {
            binary: mockHelper,
            platform: "darwin",
          });
          const cfg = resolveConfig({
            viewport: { width: 640, height: 480, deviceScaleFactor: 2 },
            frame: { window: "native" },
          });
          const t0 = Date.now();
          const session = new Session(null, cfg, () => Date.now() - t0, {
            dry: true,
            fast: true,
            native: handle,
          });

          const inv = yield* nativeInventoryPage(handle);
          expect(inv.elements.length).toBeGreaterThanOrEqual(4);

          yield* Effect.promise(() => session.startRecording());
          yield* Effect.promise(() => session.click({ id: "inc" }));
          yield* Effect.promise(() => session.type({ id: "notes" }, "Hello"));
          yield* Effect.promise(() => session.selectAll({ id: "notes" }));
          yield* Effect.promise(() => session.setValue({ id: "notes" }, "Replaced"));
          yield* Effect.promise(() => session.setRange({ id: "vol" }, 80));
          yield* Effect.promise(() => session.increment({ id: "vol" }));
          yield* Effect.promise(() => session.decrement({ id: "vol" }));
          yield* Effect.promise(() => session.scroll({ dy: 120 }));
          yield* Effect.promise(() => session.menu(["File", "Export"]));
          yield* Effect.promise(() => session.redact({ id: "notes" }));
          const redacted = yield* session.redactedRectsEffect();
          expect(redacted).toEqual([{ x: 20, y: 70, width: 240, height: 32 }]);
          yield* Effect.promise(() => session.unredact({ id: "notes" }));

          // Unsafe verbs fail cleanly with isolated mode guidance.
          yield* Effect.promise(() =>
            expect(session.hover({ id: "inc" })).rejects.toThrow(/isolated mode/),
          );
          yield* Effect.promise(() =>
            expect(session.drag({ id: "inc" }, { id: "vol" })).rejects.toThrow(/isolated mode/),
          );
          yield* Effect.promise(() =>
            expect(session.click({ id: "inc" }, { button: "right" })).rejects.toThrow(
              /isolated mode/,
            ),
          );
          yield* Effect.promise(() =>
            expect(session.menu(["File", "NeedsCua"])).rejects.toThrow(/allowCua/),
          );

          // Moving the window mid-take fails the step via assertPinned.
          yield* Effect.promise(() =>
            expect(session.menu(["File", "MoveWindow"])).rejects.toThrow(/moved or resized/),
          );

          session.stopNativePolling();
        }),
      ),
    );
  });

  it("allows Cua routes when app.cua: true is opted in", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* openNativeApp(
            { name: "Mock App", driver: "native", cua: true },
            () => {},
            { binary: mockHelper, platform: "darwin" },
          );
          const cfg = resolveConfig({
            viewport: { width: 640, height: 480, deviceScaleFactor: 2 },
          });
          const session = new Session(null, cfg, () => 0, {
            dry: true,
            fast: true,
            native: handle,
          });
          yield* Effect.promise(() => session.menu(["File", "NeedsCua"]));
          expect(session.events.some((e) => e.type === "menuPick")).toBe(true);
        }),
      ),
    );
  });

  it("returns NativeProtocolError on unknown commands", async () => {
    const err = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* acquireNativeClient({ binary: mockHelper });
          return yield* Effect.flip(client.request("bogus"));
        }),
      ),
    );
    expect(err).toMatchObject({ _tag: "NativeProtocolError", code: "unknown_cmd" });
  });
});
