import { assert, describe, it } from "@effect/vitest";
import { createCanvas, Image, Path2D } from "@napi-rs/canvas";
import { Effect } from "effect";
import { paintBackground } from "../src/compositor/background.js";
import { unsupportedByBlood } from "../src/compositor/blood-bridge.js";
import { deviceLayout } from "../src/compositor/device.js";
import { drawComposite, type DrawEnv } from "../src/compositor/draw.js";
import { formatOfFile, videoEncoder } from "../src/compositor/outputs.js";
import { extractTouches, touchesAt } from "../src/compositor/plan.js";
import { planRender } from "../src/compositor/render.js";
import { resolveConfig, viewports } from "../src/config.js";
import { BrowserError } from "../src/errors.js";
import {
  acquireAndroidDemoMode,
  buildDemoEnterCommands,
  buildDemoExitCommands,
  buildScreencapArgs,
  buildSwipeArgs,
  buildTapArgs,
  buildTextArgs,
  buildUiDumpArgs,
  escapeAdbText,
  parseAdbDevices,
  parseUiAutomatorXml,
  selectAndroidDevice,
} from "../src/mobile/adb.js";
import { describeMobileTools, openMobileDevice, type CommandRunner } from "../src/mobile/driver.js";
import { compileMaestroToScenario, parseMaestroYaml } from "../src/mobile/maestro.js";
import {
  acquireCleanIosStatusBar,
  buildBootArgs,
  buildIdbDescribeAllArgs,
  buildIdbSwipeArgs,
  buildIdbTapArgs,
  buildInstallAppArgs,
  buildLaunchAppArgs,
  buildRecordVideoArgs,
  buildScreenshotArgs,
  buildStatusBarClearArgs,
  buildStatusBarOverrideArgs,
  parseIdbAccessibilityTree,
  parseSimctlDevices,
  selectIosSimulator,
} from "../src/mobile/simctl.js";
import {
  playFeatureSafeZone,
  storePlanFromConfig,
  validateStoreDeliverable,
} from "../src/mobile/store-validator.js";
import { presets } from "../src/presets.js";
import { decodeUserConfig } from "../src/schema/config.js";
import { decodeManifest } from "../src/schema/manifest.js";
import type { DeviceConfig, RecordedEvent } from "../src/types.js";
import { manifest } from "./helpers.js";

/** Plain recording CommandRunner helper for exercising simulator command sequences without spawning tools. */
function makeRecordingRunner(
  handler: (
    cmd: string,
    args: readonly string[],
  ) => {
    stdout?: string;
    stderr?: string;
    exitCode?: number;
    error?: string;
  },
): { runner: CommandRunner; calls: Array<{ cmd: string; args: readonly string[] }> } {
  const calls: Array<{ cmd: string; args: readonly string[] }> = [];
  const runner: CommandRunner = {
    run: (cmd, args) => {
      calls.push({ cmd, args });
      const res = handler(cmd, args);
      if (res.error) return Effect.fail(new BrowserError({ message: res.error }));
      return Effect.succeed({
        stdout: res.stdout ?? "",
        stderr: res.stderr ?? "",
        exitCode: res.exitCode ?? 0,
      });
    },
    runBinary: (cmd, args) => {
      calls.push({ cmd, args });
      const res = handler(cmd, args);
      if (res.error) return Effect.fail(new BrowserError({ message: res.error }));
      return Effect.succeed(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
    },
  };
  return { runner, calls };
}

const SAMPLE_SIMCTL_JSON = JSON.stringify({
  devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [
      {
        udid: "AAA-111",
        name: "iPhone 16 Pro Max",
        state: "Shutdown",
        isAvailable: true,
      },
      {
        udid: "BBB-222",
        name: "iPhone 16 Pro Max",
        state: "Booted",
        isAvailable: true,
      },
      {
        udid: "CCC-333",
        name: "iPhone 11",
        state: "Shutdown",
        isAvailable: false,
      },
    ],
  },
});

const SAMPLE_IDB_JSON = JSON.stringify([
  {
    AXLabel: "Sign In",
    AXUniqueId: "auth.signin",
    type: "Button",
    enabled: true,
    frame: { x: 24, y: 520, width: 342, height: 48 },
  },
  {
    AXLabel: "Email",
    AXValue: "user@example.com",
    role: "AXTextField",
    enabled: true,
    frame: { x: 24, y: 380, width: 342, height: 44 },
  },
]);

const SAMPLE_ADB_DEVICES = `List of devices attached
emulator-5554          device product:sdk_gphone64_arm64 model:Pixel_8 device:emu64a transport_id:1
R5CT1234567            offline transport_id:2
emulator-5556          device product:sdk_gphone64_arm64 model:Pixel_9_Pro device:emu64a transport_id:3
`;

const SAMPLE_UIAUTOMATOR_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="com.example:id/root" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]" enabled="true" clickable="false">
    <node index="1" text="Save &amp; Continue" content-desc="" resource-id="com.example:id/save_btn" class="android.widget.Button" bounds="[64,1800][1016,1944]" enabled="true" clickable="true" focused="false" scrollable="false" checked="false" selected="false" />
    <node index="2" text="hello@example.com" content-desc="Email &quot;field&quot;" resource-id="com.example:id/email" class="android.widget.EditText" bounds="[64,900][1016,1040]" enabled="true" clickable="true" focused="true" scrollable="false" checked="false" selected="false" />
  </node>
</hierarchy>`;

describe("iOS simctl and idb adapter", () => {
  it("builds exact xcrun simctl and idb command vectors", () => {
    assert.deepStrictEqual(buildBootArgs("BBB-222"), ["simctl", "boot", "BBB-222"]);
    assert.deepStrictEqual(buildStatusBarOverrideArgs("BBB-222"), [
      "simctl",
      "status_bar",
      "BBB-222",
      "override",
      "--time",
      "9:41",
      "--batteryState",
      "charged",
      "--batteryLevel",
      "100",
      "--wifiBars",
      "3",
      "--cellularBars",
      "4",
    ]);
    assert.deepStrictEqual(buildStatusBarClearArgs("BBB-222"), [
      "simctl",
      "status_bar",
      "BBB-222",
      "clear",
    ]);
    assert.deepStrictEqual(buildInstallAppArgs("BBB-222", "/tmp/App.app"), [
      "simctl",
      "install",
      "BBB-222",
      "/tmp/App.app",
    ]);
    assert.deepStrictEqual(buildLaunchAppArgs("BBB-222", "com.example.app"), [
      "simctl",
      "launch",
      "BBB-222",
      "com.example.app",
    ]);
    assert.deepStrictEqual(buildScreenshotArgs("BBB-222", "/tmp/f.jpg", "jpeg"), [
      "simctl",
      "io",
      "BBB-222",
      "screenshot",
      "--type",
      "jpeg",
      "/tmp/f.jpg",
    ]);
    assert.deepStrictEqual(buildRecordVideoArgs("BBB-222", "/tmp/out.mov", "hevc"), [
      "simctl",
      "io",
      "BBB-222",
      "recordVideo",
      "--codec",
      "hevc",
      "--force",
      "/tmp/out.mov",
    ]);
    assert.deepStrictEqual(buildIdbDescribeAllArgs("BBB-222"), [
      "ui",
      "describe-all",
      "--udid",
      "BBB-222",
      "--json",
    ]);
    assert.deepStrictEqual(buildIdbTapArgs("BBB-222", 120.4, 340.6, 600), [
      "ui",
      "tap",
      "--udid",
      "BBB-222",
      "120",
      "341",
      "--duration",
      "0.600",
    ]);
    assert.deepStrictEqual(buildIdbSwipeArgs("BBB-222", 10, 20, 300, 400, 250), [
      "ui",
      "swipe",
      "--udid",
      "BBB-222",
      "10",
      "20",
      "300",
      "400",
      "--duration",
      "0.250",
    ]);
  });

  it.effect("decodes simctl devices, prefers booted match, and parses idb accessibility JSON", () =>
    Effect.gen(function* () {
      const devices = yield* parseSimctlDevices(SAMPLE_SIMCTL_JSON);
      assert.strictEqual(devices.length, 3);
      const picked = selectIosSimulator(devices, { device: "iPhone 16 Pro Max" });
      assert.isFalse("error" in picked);
      if (!("error" in picked)) assert.strictEqual(picked.udid, "BBB-222");

      const missing = selectIosSimulator(devices, { udid: "DOES-NOT-EXIST" });
      assert.isTrue("error" in missing);

      const nodes = yield* parseIdbAccessibilityTree(SAMPLE_IDB_JSON);
      assert.strictEqual(nodes.length, 2);
      assert.deepStrictEqual(nodes[0], {
        id: "auth.signin",
        role: "button",
        name: "Sign In",
        bounds: { x: 24, y: 520, width: 342, height: 48 },
        enabled: true,
        resourceId: "auth.signin",
        platform: "ios",
      });
      assert.strictEqual(nodes[1].role, "textbox");
      assert.strictEqual(nodes[1].value, "user@example.com");
    }),
  );

  it.effect("clears iOS status bar override on both success and failure exits", () =>
    Effect.gen(function* () {
      const ok = makeRecordingRunner(() => ({ stdout: "" }));
      yield* Effect.scoped(acquireCleanIosStatusBar("BBB-222", ok.runner));
      assert.strictEqual(ok.calls.length, 2);
      assert.strictEqual(ok.calls[0].args[3], "override");
      assert.strictEqual(ok.calls[1].args[3], "clear");

      const fail = makeRecordingRunner(() => ({ stdout: "" }));
      const exited = yield* Effect.result(
        Effect.scoped(
          Effect.gen(function* () {
            yield* acquireCleanIosStatusBar("BBB-222", fail.runner);
            return yield* Effect.fail(new BrowserError({ message: "boom" }));
          }),
        ),
      );
      assert.strictEqual(fail.calls.length, 2);
      assert.strictEqual(fail.calls[1].args[3], "clear");
      assert.strictEqual(exited._tag, "Failure");
    }),
  );
});

describe("Android adb and uiautomator adapter", () => {
  it("builds SystemUI demo mode enter/exit and input command sequences", () => {
    const enter = buildDemoEnterCommands("emulator-5554");
    assert.deepStrictEqual(enter[0], [
      "-s",
      "emulator-5554",
      "shell",
      "settings",
      "put",
      "global",
      "sysui_demo_allowed",
      "1",
    ]);
    assert.isTrue(enter.some((c) => c.includes("hhmm") && c.includes("0941")));
    assert.isTrue(enter.some((c) => c.includes("battery") && c.includes("100")));
    assert.isTrue(enter.some((c) => c.includes("wifi") && c.includes("show")));

    const exit = buildDemoExitCommands("emulator-5554");
    assert.strictEqual(exit.length, 2);
    assert.isTrue(exit[0].includes("exit"));
    assert.isTrue(exit[1].includes("0"));

    assert.deepStrictEqual(buildScreencapArgs("emulator-5554"), [
      "-s",
      "emulator-5554",
      "exec-out",
      "screencap",
      "-p",
    ]);
    assert.deepStrictEqual(buildUiDumpArgs("emulator-5554"), [
      "-s",
      "emulator-5554",
      "shell",
      "uiautomator",
      "dump",
      "/sdcard/screenplay_window_dump.xml",
    ]);
    assert.deepStrictEqual(buildTapArgs("emulator-5554", 10.2, 20.8), [
      "-s",
      "emulator-5554",
      "shell",
      "input",
      "tap",
      "10",
      "21",
    ]);
    assert.deepStrictEqual(buildSwipeArgs("emulator-5554", 0, 100, 0, 500, 280), [
      "-s",
      "emulator-5554",
      "shell",
      "input",
      "swipe",
      "0",
      "100",
      "0",
      "500",
      "280",
    ]);
    assert.strictEqual(escapeAdbText("hello world & friends"), "hello%sworld%s\\&%sfriends");
    assert.deepStrictEqual(buildTextArgs("emulator-5554", "a b"), [
      "-s",
      "emulator-5554",
      "shell",
      "input",
      "text",
      "a%sb",
    ]);
  });

  it("parses adb devices -l and uiautomator XML with entities, bounds, and roles", () => {
    const devices = parseAdbDevices(SAMPLE_ADB_DEVICES);
    assert.strictEqual(devices.length, 3);
    const picked = selectAndroidDevice(devices, { device: "Pixel_9_Pro" });
    assert.isFalse("error" in picked);
    if (!("error" in picked)) assert.strictEqual(picked.serial, "emulator-5556");
    assert.isTrue("error" in selectAndroidDevice(devices, { udid: "R5CT1234567" }));

    const nodes = parseUiAutomatorXml(SAMPLE_UIAUTOMATOR_XML);
    assert.strictEqual(nodes.length, 3);
    assert.strictEqual(nodes[1].role, "button");
    assert.strictEqual(nodes[1].name, "Save & Continue");
    assert.deepStrictEqual(nodes[1].bounds, { x: 64, y: 1800, width: 952, height: 144 });
    assert.strictEqual(nodes[1].clickable, true);
    assert.strictEqual(nodes[2].role, "textbox");
    assert.strictEqual(nodes[2].name, 'Email "field"');
    assert.strictEqual(nodes[2].value, "hello@example.com");
    assert.strictEqual(nodes[2].focused, true);
  });

  it.effect("exits Android demo mode on teardown and reports missing tools in doctor", () =>
    Effect.gen(function* () {
      const ok = makeRecordingRunner(() => ({ stdout: "" }));
      yield* Effect.scoped(acquireAndroidDemoMode("emulator-5554", ok.runner));
      assert.strictEqual(ok.calls.length, buildDemoEnterCommands("emulator-5554").length + 2);
      assert.isTrue(ok.calls.at(-2)!.args.includes("exit"));
      assert.isTrue(ok.calls.at(-1)!.args.includes("0"));

      const iosOpen = makeRecordingRunner((cmd, args) => {
        if (cmd === "xcrun" && args[1] === "list") return { stdout: SAMPLE_SIMCTL_JSON };
        return { stdout: "" };
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* openMobileDevice(
            { platform: "ios", device: "iPhone 16 Pro Max", bundleId: "com.example.app" },
            { runner: iosOpen.runner },
          );
          assert.strictEqual(handle.deviceId, "BBB-222");
        }),
      );
      assert.isTrue(iosOpen.calls.some((c) => c.args[3] === "override"));
      assert.isTrue(iosOpen.calls.some((c) => c.args[3] === "clear"));

      const missing = makeRecordingRunner((cmd) => ({
        error: `Command "${cmd}" was not found on PATH.`,
      }));
      const report = yield* describeMobileTools(missing.runner);
      assert.isFalse(report.ios.simctl.available);
      assert.isFalse(report.ios.idb.available);
      assert.isFalse(report.android.adb.available);
      assert.include(report.ios.simctl.error ?? "", "Xcode");
      assert.include(report.android.adb.error ?? "", "platform-tools");
    }),
  );
});

describe("Maestro YAML importer", () => {
  it("parses Maestro YAML flows and compiles idiomatic defineScenario TypeScript", () => {
    const yaml = `
appId: com.example.shop
name: Checkout Flow
---
- launchApp
- assertVisible: "Home"
- tapOn:
    id: search_button
- inputText: "Running Shoes"
- scroll
- swipe: { direction: LEFT, duration: 250 }
- swipe:
    start: 20%,80%
    end: 20%,20%
    duration: 400
- longPressOn:
    text: "Item 1"
    duration: 800
- hideKeyboard
- back
- waitForAnimationToEnd:
    timeout: 900
- customUnsupportedStep
`;
    const flow = parseMaestroYaml(yaml);
    assert.strictEqual(flow.appId, "com.example.shop");
    assert.strictEqual(flow.name, "Checkout Flow");
    assert.strictEqual(flow.steps.length, 12);

    const compiled = compileMaestroToScenario(flow, { platform: "android" });
    assert.strictEqual(compiled.scenarioName, "Checkout Flow");
    assert.deepStrictEqual(compiled.unsupportedCommands, ["customUnsupportedStep"]);
    assert.include(compiled.code, 'platform: "android"');
    assert.include(compiled.code, 'bundleId: "com.example.shop"');
    assert.include(compiled.code, "demoMode: true");
    assert.include(compiled.code, 'await s.waitFor({ text: "Home" });');
    assert.include(compiled.code, 'await s.tap({ id: "search_button" });');
    assert.include(compiled.code, 'await s.type("Running Shoes");');
    assert.include(compiled.code, 'await s.fling("left", { duration: 250 });');
    assert.include(
      compiled.code,
      'await s.swipe({ x: "20%", y: "80%" }, { x: "20%", y: "20%" }, { duration: 400 });',
    );
    assert.include(compiled.code, 'await s.longPress({ text: "Item 1" }, { duration: 800 });');
    assert.include(compiled.code, "await s.wait(900);");
    assert.include(compiled.code, "// Unsupported Maestro step: customUnsupportedStep");
  });
});

describe("multi-touch planning and rendering", () => {
  it.effect(
    "decodes touch contact events, tracks simultaneous fingers, and paints trails/ripples",
    () =>
      Effect.gen(function* () {
        const events: RecordedEvent[] = [
          {
            type: "touch",
            t: 200,
            phase: "start",
            points: [
              { id: 1, x: 140, y: 400 },
              { id: 2, x: 250, y: 400 },
            ],
          },
          {
            type: "touch",
            t: 300,
            phase: "move",
            points: [
              { id: 1, x: 100, y: 400 },
              { id: 2, x: 290, y: 400 },
            ],
          },
          {
            type: "touch",
            t: 400,
            phase: "end",
            points: [
              { id: 1, x: 80, y: 400 },
              { id: 2, x: 310, y: 400 },
            ],
          },
        ];
        const cfg = resolveConfig({
          viewport: viewports.phone,
          output: { width: 390, height: 844, motionBlur: { enabled: false } },
          frame: { padding: 0, borderRadius: 0, shadow: false, device: false, fit: "fill" },
        });
        const raw = manifest(events, { config: cfg, viewport: viewports.phone, duration: 1000 });
        const decoded = yield* decodeManifest(raw);
        const tracks = extractTouches(decoded.events);
        assert.strictEqual(tracks.length, 2);

        const mid = touchesAt(tracks, 350);
        assert.strictEqual(mid.length, 2);
        assert.closeTo(mid[0].x, 90, 1e-6);
        assert.closeTo(mid[1].x, 300, 1e-6);
        assert.isTrue(mid[0].trail.length >= 2);
        assert.isNotNull(mid[0].ripple);

        const plan = planRender(decoded, cfg);
        const frame = plan.instructions[Math.round((350 * 60) / 1000)];
        assert.strictEqual(frame.touches?.length, 2);
        assert.isNull(frame.cursor, "legacy single cursor suppressed while multi-touch active");

        const canvas = createCanvas(390, 844);
        const src = createCanvas(390, 844);
        const sctx = src.getContext("2d");
        sctx.fillStyle = "#101820";
        sctx.fillRect(0, 0, 390, 844);
        const img = new Image();
        img.src = src.toBuffer("image/png");
        const env: DrawEnv = {
          ctx: canvas.getContext("2d"),
          canvas,
          setup: plan.setup,
          img,
          bg: null,
          makeCanvas: (w, h) => createCanvas(w, h),
          makePath: (p) => new Path2D(p),
          cache: {},
        };
        drawComposite(env, frame);
        const p1 = Array.from(
          canvas.getContext("2d").getImageData(Math.round(frame.touches![0].x), 400, 1, 1).data,
        );
        const p2 = Array.from(
          canvas.getContext("2d").getImageData(Math.round(frame.touches![1].x), 400, 1, 1).data,
        );
        assert.isAbove(p1[0] + p1[1] + p1[2], 0x10 + 0x18 + 0x20 + 20);
        assert.isAbove(p2[0] + p2[1] + p2[2], 0x10 + 0x18 + 0x20 + 20);
      }),
  );
});

describe("App Store & Play Store presets, .mov/ProRes, and validator", () => {
  it("defines frameless store presets and .mov/ProRes encoder flags", () => {
    assert.deepStrictEqual(
      [
        presets["appstore-iphone-69"].config.output?.width,
        presets["appstore-iphone-69"].config.output?.height,
        presets["appstore-iphone-69"].config.output?.fps,
      ],
      [886, 1920, 30],
    );
    assert.strictEqual(presets["appstore-iphone-69"].config.frame?.device, false);
    assert.deepStrictEqual(
      [
        presets["appstore-iphone-55"].config.output?.width,
        presets["appstore-iphone-55"].config.output?.height,
      ],
      [1080, 1920],
    );
    assert.deepStrictEqual(
      [
        presets["appstore-iphone-47"].config.output?.width,
        presets["appstore-iphone-47"].config.output?.height,
      ],
      [750, 1334],
    );
    assert.deepStrictEqual(
      [
        presets["appstore-ipad-13"].config.output?.width,
        presets["appstore-ipad-13"].config.output?.height,
      ],
      [1200, 1600],
    );
    assert.deepStrictEqual(
      [
        presets["play-promo"].config.output?.width,
        presets["play-promo"].config.output?.height,
        presets["play-promo"].config.output?.fps,
      ],
      [1920, 1080, 30],
    );
    assert.deepStrictEqual(
      [
        presets["play-feature-graphic"].config.output?.width,
        presets["play-feature-graphic"].config.output?.height,
      ],
      [1024, 500],
    );

    assert.strictEqual(formatOfFile("master.mov"), "mov");
    const proresCfg = resolveConfig({ output: { format: "mov", codec: "prores" } });
    assert.deepStrictEqual(videoEncoder(proresCfg, 20, false), [
      "-c:v",
      "prores_ks",
      "-profile:v",
      "3",
      "-vendor",
      "apl0",
      "-pix_fmt",
      "yuv422p10le",
    ]);
    assert.isDefined(unsupportedByBlood(proresCfg));
  });

  it("enforces strict Apple App Store and Google Play preflight rules", () => {
    const validCfg = resolveConfig(presets["appstore-iphone-69"].config);
    const pass = validateStoreDeliverable(
      storePlanFromConfig(validCfg, {
        durationMs: 22_000,
        bytes: 42_000_000,
        audio: { codec: "aac", sampleRate: 48_000, bitrateKbps: 192 },
      }),
      "appstore-iphone-69",
    );
    assert.isTrue(pass.ok);
    assert.strictEqual(pass.errors.length, 0);

    const fail = validateStoreDeliverable(
      {
        width: 1080,
        height: 1920,
        fps: 60,
        durationMs: 10_000,
        bytes: 600_000_000,
        hasDeviceFrame: true,
        audio: { codec: "mp3", sampleRate: 22_050, bitrateKbps: 320 },
      },
      "appstore-iphone-69",
    );
    assert.isFalse(fail.ok);
    assert.isTrue(fail.errors.length >= 6);

    const safeZone = playFeatureSafeZone(1024, 500);
    const playWarn = validateStoreDeliverable(
      {
        width: 1024,
        height: 500,
        hasAlpha: true,
        focalBoxes: [{ x: safeZone.x + 10, y: safeZone.y + 10, width: 40, height: 40 }],
      },
      "play-feature-graphic",
    );
    assert.isFalse(playWarn.ok);
    assert.strictEqual(playWarn.warnings.length, 1);
  });
});

describe("DeviceConfig overlay, platform chrome, and 3D tilt", () => {
  it.effect("supports statusBarMode overlay, iOS/Android chrome, battery 100%, and 3D tilt", () =>
    Effect.gen(function* () {
      const parsed = yield* decodeUserConfig({
        frame: {
          device: {
            kind: "phone",
            statusBarMode: "overlay",
            platform: "android",
            time: "9:41",
            battery: 100,
          },
          tilt: true,
        },
      });
      assert.isDefined(parsed.frame);

      const overlayLook: DeviceConfig = {
        kind: "phone",
        color: "dark",
        statusBar: true,
        statusBarMode: "overlay",
        platform: "android",
        time: "9:41",
        battery: 100,
        camera: "hole",
        homeIndicator: true,
      };
      const overlayLayout = deviceLayout(overlayLook, 1080, 1920, 96, 390, 844, false);
      assert.deepStrictEqual(overlayLayout.page, overlayLayout.screen);
      assert.isNotNull(overlayLayout.status);
      assert.strictEqual(overlayLayout.platform, "android");
      assert.strictEqual(overlayLayout.battery, 100);
      assert.strictEqual(overlayLayout.status!.time, "9:41");

      const cfg = resolveConfig({
        viewport: viewports.phone,
        output: { width: 360, height: 640, motionBlur: { enabled: false } },
        frame: {
          device: overlayLook,
          tilt: { maxDeg: 6, perspective: 1200 },
          shadow: false,
          background: "#203040",
        },
      });
      const events: RecordedEvent[] = [
        {
          type: "zoom",
          t: 0,
          target: { cx: 80, cy: 180, scale: 1.8 },
          duration: 200,
          easing: "smooth",
          source: "manual",
        },
      ];
      const plan = planRender(manifest(events, { config: cfg, viewport: viewports.phone }), cfg);
      const tilted = plan.instructions[30];
      assert.isDefined(tilted.cam.tilt, "tilt applies even when frame.device is set");
      assert.isDefined(unsupportedByBlood(cfg, plan.setup));

      const canvas = createCanvas(360, 640);
      const bg = createCanvas(360, 640);
      paintBackground(bg.getContext("2d"), "#203040", 360, 640);
      const src = createCanvas(390, 844);
      const sctx = src.getContext("2d");
      sctx.fillStyle = "#ffffff";
      sctx.fillRect(0, 0, 390, 844);
      const img = new Image();
      img.src = src.toBuffer("image/png");
      const env: DrawEnv = {
        ctx: canvas.getContext("2d"),
        canvas,
        setup: plan.setup,
        img,
        bg,
        makeCanvas: (w, h) => createCanvas(w, h),
        makePath: (p) => new Path2D(p),
        cache: {},
      };
      drawComposite(env, tilted);
      const center = canvas.getContext("2d").getImageData(180, 320, 1, 1).data;
      assert.isAbove(center[0], 180, "rendered tilted device screen is visible");
    }),
  );
});
