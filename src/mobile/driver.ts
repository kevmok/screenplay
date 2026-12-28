/**
 * Unified native mobile simulator/emulator driver: opens an iOS Simulator (`xcrun simctl` + `idb`)
 * or Android Emulator (`adb` + `uiautomator`), manages clean status-bar/demo-mode teardown via
 * Effect `Scope`, exposes a `TakeCapture` adapter, and reports availability for `doctor`.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Fiber, Option, type Scope } from "effect";
import { BrowserError, CaptureError, messageOf } from "../errors.js";
import { createTimelineClock } from "../runner/clock.js";
import { framesOnDisk, type TakeCapture } from "../runner/capture.js";
import type { CaptureConfig, FrameIndexEntry, MobileConfig } from "../types.js";
import {
  acquireAndroidDemoMode,
  buildAdbDevicesArgs,
  buildInstallApkArgs,
  buildKeyeventArgs,
  buildLaunchPackageArgs,
  buildScreencapArgs,
  buildSwipeArgs,
  buildTapArgs,
  buildTextArgs,
  buildUiDumpArgs,
  buildUiDumpReadArgs,
  parseAdbDevices,
  parseUiAutomatorXml,
  probeAndroidTools,
  selectAndroidDevice,
  type AndroidToolProbe,
} from "./adb.js";
import {
  acquireCleanIosStatusBar,
  buildBootArgs,
  buildIdbDescribeAllArgs,
  buildIdbKeyArgs,
  buildIdbSwipeArgs,
  buildIdbTapArgs,
  buildIdbTextArgs,
  buildInstallAppArgs,
  buildLaunchAppArgs,
  buildListDevicesArgs,
  buildScreenshotArgs,
  parseIdbAccessibilityTree,
  parseSimctlDevices,
  probeIosTools,
  selectIosSimulator,
  type IosToolProbe,
} from "./simctl.js";
import {
  nodeCommandRunner,
  runChecked,
  type CommandRunner,
  type MobileInventory,
} from "./types.js";

export type {
  CommandOutput,
  CommandRunner,
  MobileAccessibilityNode,
  MobileInventory,
} from "./types.js";

export interface MobileDriverHandle {
  readonly platform: "ios" | "android";
  readonly deviceId: string;
  readonly label: string;
  readonly runner: CommandRunner;
  readonly captureFrame: (
    outPath: string,
    format: "jpeg" | "png",
  ) => Effect.Effect<void, BrowserError>;
  readonly inventory: Effect.Effect<MobileInventory, BrowserError>;
  readonly tap: (x: number, y: number, durationMs?: number) => Effect.Effect<void, BrowserError>;
  readonly longPress: (
    x: number,
    y: number,
    durationMs?: number,
  ) => Effect.Effect<void, BrowserError>;
  readonly swipe: (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    durationMs?: number,
  ) => Effect.Effect<void, BrowserError>;
  readonly pinch: (
    cx: number,
    cy: number,
    scale: number,
    durationMs?: number,
  ) => Effect.Effect<void, BrowserError>;
  readonly rotate: (
    cx: number,
    cy: number,
    degrees: number,
    durationMs?: number,
  ) => Effect.Effect<void, BrowserError>;
  readonly shake: Effect.Effect<void, BrowserError>;
  readonly inputText: (text: string) => Effect.Effect<void, BrowserError>;
  readonly back: Effect.Effect<void, BrowserError>;
  readonly hideKeyboard: Effect.Effect<void, BrowserError>;
  readonly launchApp: (appOrBundleId: string) => Effect.Effect<void, BrowserError>;
}

const makeIosHandle = (udid: string, label: string, runner: CommandRunner): MobileDriverHandle => ({
  platform: "ios",
  deviceId: udid,
  label,
  runner,
  captureFrame: (outPath, format) =>
    runChecked(runner, "xcrun", buildScreenshotArgs(udid, outPath, format)).pipe(Effect.asVoid),
  inventory: runChecked(runner, "idb", buildIdbDescribeAllArgs(udid)).pipe(
    Effect.flatMap((out) => parseIdbAccessibilityTree(out.stdout)),
    Effect.map((nodes): MobileInventory => ({ platform: "ios", deviceId: udid, nodes })),
  ),
  tap: (x, y, durationMs) =>
    runChecked(runner, "idb", buildIdbTapArgs(udid, x, y, durationMs)).pipe(Effect.asVoid),
  longPress: (x, y, durationMs = 600) =>
    runChecked(runner, "idb", buildIdbTapArgs(udid, x, y, durationMs)).pipe(Effect.asVoid),
  swipe: (x1, y1, x2, y2, durationMs = 300) =>
    runChecked(runner, "idb", buildIdbSwipeArgs(udid, x1, y1, x2, y2, durationMs)).pipe(
      Effect.asVoid,
    ),
  // idb does not expose simultaneous multi-touch pinch/rotate over its CLI; perform the primary
  // radial swipe vector so the simulator responds, while screenplay's compositor renders both
  // fingers from the logged `touch` events.
  pinch: (cx, cy, scale, durationMs = 400) => {
    const startOffset = scale >= 1 ? 40 : 120;
    const endOffset = scale >= 1 ? Math.min(240, 40 * scale) : Math.max(20, 120 * scale);
    return runChecked(
      runner,
      "idb",
      buildIdbSwipeArgs(udid, cx + startOffset, cy, cx + endOffset, cy, durationMs),
    ).pipe(Effect.asVoid);
  },
  rotate: (cx, cy, degrees, durationMs = 400) => {
    const r = 80;
    const rad = (degrees * Math.PI) / 180;
    return runChecked(
      runner,
      "idb",
      buildIdbSwipeArgs(
        udid,
        cx + r,
        cy,
        cx + r * Math.cos(rad),
        cy + r * Math.sin(rad),
        durationMs,
      ),
    ).pipe(Effect.asVoid);
  },
  shake: runChecked(runner, "xcrun", [
    "simctl",
    "spawn",
    udid,
    "notifyutil",
    "-p",
    "com.apple.UIKit.deviceMotionShake",
  ]).pipe(Effect.asVoid),
  inputText: (text) => runChecked(runner, "idb", buildIdbTextArgs(udid, text)).pipe(Effect.asVoid),
  // iOS has no system back key; send edge swipe from the left bezel.
  back: runChecked(runner, "idb", buildIdbSwipeArgs(udid, 4, 420, 320, 420, 220)).pipe(
    Effect.asVoid,
  ),
  // HID key 40 is Return; dismiss keyboard reliably via tapping top edge if needed or Escape (41).
  hideKeyboard: runChecked(runner, "idb", buildIdbKeyArgs(udid, 41)).pipe(Effect.asVoid),
  launchApp: (bundleId) =>
    runChecked(runner, "xcrun", buildLaunchAppArgs(udid, bundleId)).pipe(Effect.asVoid),
});

const makeAndroidHandle = (
  serial: string,
  label: string,
  runner: CommandRunner,
): MobileDriverHandle => ({
  platform: "android",
  deviceId: serial,
  label,
  runner,
  captureFrame: (outPath) => {
    if (!runner.runBinary) {
      return Effect.fail(
        new BrowserError({
          message: "Android screencap requires CommandRunner.runBinary to write raw PNG bytes.",
        }),
      );
    }
    return runner.runBinary("adb", buildScreencapArgs(serial)).pipe(
      Effect.flatMap((bytes) =>
        Effect.try({
          try: () => writeFileSync(outPath, bytes),
          catch: (cause) =>
            new BrowserError({
              message: `Could not write Android screencap to ${outPath}: ${messageOf(cause)}`,
              cause,
            }),
        }),
      ),
    );
  },
  inventory: runChecked(runner, "adb", buildUiDumpArgs(serial)).pipe(
    Effect.andThen(runChecked(runner, "adb", buildUiDumpReadArgs(serial))),
    Effect.map((out): MobileInventory => ({
      platform: "android",
      deviceId: serial,
      nodes: parseUiAutomatorXml(out.stdout),
    })),
  ),
  tap: (x, y) => runChecked(runner, "adb", buildTapArgs(serial, x, y)).pipe(Effect.asVoid),
  longPress: (x, y, durationMs = 600) =>
    runChecked(runner, "adb", buildSwipeArgs(serial, x, y, x, y, durationMs)).pipe(Effect.asVoid),
  swipe: (x1, y1, x2, y2, durationMs = 300) =>
    runChecked(runner, "adb", buildSwipeArgs(serial, x1, y1, x2, y2, durationMs)).pipe(
      Effect.asVoid,
    ),
  pinch: (cx, cy, scale, durationMs = 400) => {
    const startOffset = scale >= 1 ? 40 : 120;
    const endOffset = scale >= 1 ? Math.min(240, 40 * scale) : Math.max(20, 120 * scale);
    return runChecked(
      runner,
      "adb",
      buildSwipeArgs(serial, cx + startOffset, cy, cx + endOffset, cy, durationMs),
    ).pipe(Effect.asVoid);
  },
  rotate: (cx, cy, degrees, durationMs = 400) => {
    const r = 80;
    const rad = (degrees * Math.PI) / 180;
    return runChecked(
      runner,
      "adb",
      buildSwipeArgs(
        serial,
        cx + r,
        cy,
        cx + r * Math.cos(rad),
        cy + r * Math.sin(rad),
        durationMs,
      ),
    ).pipe(Effect.asVoid);
  },
  // Send a brief menu/shake intent broadcast recognized by common React Native / debug hosts.
  shake: runChecked(runner, "adb", [
    "-s",
    serial,
    "shell",
    "am",
    "broadcast",
    "-a",
    "android.intent.action.DEVICE_SHAKE",
  ]).pipe(Effect.asVoid),
  inputText: (text) => runChecked(runner, "adb", buildTextArgs(serial, text)).pipe(Effect.asVoid),
  // Android KEYCODE_BACK = 4.
  back: runChecked(runner, "adb", buildKeyeventArgs(serial, 4)).pipe(Effect.asVoid),
  // Android KEYCODE_ESCAPE = 111.
  hideKeyboard: runChecked(runner, "adb", buildKeyeventArgs(serial, 111)).pipe(Effect.asVoid),
  launchApp: (pkg) =>
    runChecked(runner, "adb", buildLaunchPackageArgs(serial, pkg)).pipe(Effect.asVoid),
});

export interface OpenMobileOptions {
  readonly runner?: CommandRunner;
  readonly log?: (msg: string) => void;
}

/**
 * Open an iOS Simulator or Android Emulator matching `config`, install/launch the app when set,
 * and acquire clean status-bar / SystemUI demo mode with automatic teardown on scope exit.
 */
export const openMobileDevice = Effect.fn("Mobile.openDevice")(function* (
  config: MobileConfig,
  opts: OpenMobileOptions = {},
): Effect.fn.Return<MobileDriverHandle, BrowserError, Scope.Scope> {
  const runner = opts.runner ?? nodeCommandRunner;
  const log = opts.log ?? (() => {});

  if (config.platform === "ios") {
    const listOut = yield* runChecked(runner, "xcrun", buildListDevicesArgs()).pipe(
      Effect.mapError(
        (err) =>
          new BrowserError({
            message: `${err.message} iOS Simulator recording requires macOS with Xcode installed.`,
            cause: err,
          }),
      ),
    );
    const devices = yield* parseSimctlDevices(listOut.stdout);
    const picked = selectIosSimulator(devices, { udid: config.udid, device: config.device });
    if ("error" in picked) return yield* new BrowserError({ message: picked.error });

    if (picked.state !== "Booted") {
      log(`Booting iOS Simulator "${picked.name}" (${picked.udid})...`);
      yield* runChecked(runner, "xcrun", buildBootArgs(picked.udid));
    }
    if (config.cleanStatusBar !== false) {
      yield* acquireCleanIosStatusBar(picked.udid, runner, {
        onCleanupError: (err) => log(`Warning: failed to clear iOS status bar: ${err.message}`),
      });
    }
    if (config.app) {
      yield* runChecked(runner, "xcrun", buildInstallAppArgs(picked.udid, config.app));
    }
    if (config.bundleId) {
      yield* runChecked(runner, "xcrun", buildLaunchAppArgs(picked.udid, config.bundleId));
    }
    log(`Attached to iOS Simulator "${picked.name}" (${picked.udid}).`);
    return makeIosHandle(picked.udid, picked.name, runner);
  }

  const listOut = yield* runChecked(runner, "adb", buildAdbDevicesArgs()).pipe(
    Effect.mapError(
      (err) =>
        new BrowserError({
          message: `${err.message} Android recording requires Android SDK platform-tools (\`adb\`).`,
          cause: err,
        }),
    ),
  );
  const devices = parseAdbDevices(listOut.stdout);
  const picked = selectAndroidDevice(devices, { udid: config.udid, device: config.device });
  if ("error" in picked) return yield* new BrowserError({ message: picked.error });

  if (config.demoMode !== false) {
    yield* acquireAndroidDemoMode(picked.serial, runner, {
      onCleanupError: (err) => log(`Warning: failed to exit Android demo mode: ${err.message}`),
    });
  }
  if (config.app) {
    yield* runChecked(runner, "adb", buildInstallApkArgs(picked.serial, config.app));
  }
  if (config.bundleId) {
    yield* runChecked(runner, "adb", buildLaunchPackageArgs(picked.serial, config.bundleId));
  }
  const label = picked.model ?? picked.serial;
  log(`Attached to Android device "${label}" (${picked.serial}).`);
  return makeAndroidHandle(picked.serial, label, runner);
});

const readImageSize = (
  buf: Buffer,
  format: "jpeg" | "png",
): { width: number; height: number } | null => {
  if (format === "png" && buf.length >= 24 && buf.toString("ascii", 12, 16) === "IHDR") {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  let i = 2;
  while (i < buf.length - 9) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = buf[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
};

/**
 * Polling frame capture backed by `simctl io screenshot` (iOS) or `adb exec-out screencap`
 * (Android), returning screenplay's standard `TakeCapture` contract.
 */
export const mobileCapture = Effect.fn("Mobile.capture")(function* (
  handle: MobileDriverHandle,
  framesDir: string,
  cfg: CaptureConfig,
): Effect.fn.Return<TakeCapture, CaptureError, Scope.Scope> {
  mkdirSync(framesDir, { recursive: true });
  const origin = Date.now();
  const timeline = createTimelineClock(origin, "realtime");
  // Android `screencap -p` always outputs PNG; iOS supports JPEG and PNG.
  const format: "jpeg" | "png" = handle.platform === "android" ? "png" : cfg.format;
  const ext = format === "jpeg" ? "jpg" : "png";
  const intervalMs = Math.max(16, Math.round(1000 / Math.max(1, cfg.fps)));
  let writing = true;
  let index = 0;
  let frameSize: { width: number; height: number } | null = null;
  let lastError: string | undefined;
  const frames: FrameIndexEntry[] = [];
  let running = true;

  const snapOnce = Effect.gen(function* () {
    if (!writing) return;
    const t = Math.round(timeline.now());
    const file = `f${String(index).padStart(6, "0")}-t${t}.${ext}`;
    const fullPath = join(framesDir, file);
    const res = yield* Effect.result(handle.captureFrame(fullPath, format));
    if (res._tag === "Failure") {
      lastError = res.failure.message;
      return;
    }
    index++;
    if (!frameSize) {
      const sized = yield* Effect.try({
        try: () => readImageSize(readFileSync(fullPath), format),
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null));
      if (sized) frameSize = sized;
    }
    frames.push({ t, file });
  });

  const pump = yield* Effect.gen(function* () {
    while (running) {
      yield* snapOnce;
      if (!running) break;
      yield* Effect.sleep(intervalMs);
    }
  }).pipe(Effect.forkScoped);

  let stopped: FrameIndexEntry[] | null = null;
  const stop = Effect.suspend(() => {
    if (stopped) return Effect.succeed(stopped);
    running = false;
    return Fiber.interrupt(pump).pipe(
      Effect.timeoutOption(2_500),
      Effect.map((done) => {
        if (Option.isNone(done)) return [...frames];
        stopped = [...frames].sort((a, b) => a.t - b.t);
        return stopped;
      }),
    );
  });

  yield* Effect.addFinalizer(() => stop.pipe(Effect.ignore));

  return {
    origin,
    get frameSize() {
      return frameSize;
    },
    timeline,
    now: timeline.now,
    notes: () => (lastError ? [`Mobile capture encountered an error: ${lastError}`] : []),
    setWriting(on: boolean) {
      writing = on;
    },
    written: framesOnDisk(framesDir, format).pipe(Effect.map((r) => r.frames)),
    stop,
  } satisfies TakeCapture;
});

export interface MobileDoctorReport {
  readonly ios: IosToolProbe;
  readonly android: AndroidToolProbe;
}

/** Diagnostic report for `screenplay doctor` covering Xcode simctl, idb, and adb. */
export const describeMobileTools = (
  runner: CommandRunner = nodeCommandRunner,
): Effect.Effect<MobileDoctorReport> =>
  Effect.gen(function* () {
    const [ios, android] = yield* Effect.all([probeIosTools(runner), probeAndroidTools(runner)]);
    return { ios, android };
  });
