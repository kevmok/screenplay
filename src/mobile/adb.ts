/**
 * Android Emulator / device adapter backed by `adb` and `uiautomator`. Command builders are pure,
 * XML dumps are parsed without external dependencies, and SystemUI Demo Mode (09:41 / 100% battery
 * / full wifi) is entered and exited via `Effect.acquireRelease`.
 */
import { Effect, type Scope } from "effect";
import { BrowserError } from "../errors.js";
import { runChecked, type CommandRunner, type MobileAccessibilityNode } from "./types.js";

export interface AndroidDemoModeOptions {
  /** Clock string in HHMM format. Default `"0941"`. */
  readonly hhmm?: string;
  /** Battery level 0..100. Default `100`. */
  readonly batteryLevel?: number;
  /** Wifi signal bars 0..4. Default `4`. */
  readonly wifiLevel?: number;
  /** Mobile signal bars 0..4. Default `4`. */
  readonly mobileLevel?: number;
}

export interface AdbDevice {
  readonly serial: string;
  readonly state: string;
  readonly model?: string;
  readonly device?: string;
  readonly product?: string;
}

const serialPrefix = (serial?: string): readonly string[] => (serial ? ["-s", serial] : []);

/** Build args for `adb devices -l`. */
export const buildAdbDevicesArgs = (): readonly string[] => ["devices", "-l"];

/** Build args to enable or disable `sysui_demo_allowed`. */
export const buildDemoAllowedArgs = (
  serial: string | undefined,
  enabled: boolean,
): readonly string[] => [
  ...serialPrefix(serial),
  "shell",
  "settings",
  "put",
  "global",
  "sysui_demo_allowed",
  enabled ? "1" : "0",
];

/** Build args for a `com.android.systemui.demo` broadcast. */
export const buildDemoBroadcastArgs = (
  serial: string | undefined,
  command: string,
  extras: Record<string, string> = {},
): readonly string[] => [
  ...serialPrefix(serial),
  "shell",
  "am",
  "broadcast",
  "-a",
  "com.android.systemui.demo",
  "-e",
  "command",
  command,
  ...Object.entries(extras).flatMap(([k, v]) => ["-e", k, v]),
];

/** Ordered `adb` arg vectors that enter SystemUI demo mode with clean 09:41 / full signal chrome. */
export const buildDemoEnterCommands = (
  serial: string | undefined,
  opts: AndroidDemoModeOptions = {},
): readonly (readonly string[])[] => [
  buildDemoAllowedArgs(serial, true),
  buildDemoBroadcastArgs(serial, "enter"),
  buildDemoBroadcastArgs(serial, "clock", { hhmm: opts.hhmm ?? "0941" }),
  buildDemoBroadcastArgs(serial, "battery", {
    level: String(opts.batteryLevel ?? 100),
    plugged: "false",
  }),
  buildDemoBroadcastArgs(serial, "network", {
    wifi: "show",
    level: String(opts.wifiLevel ?? 4),
  }),
  buildDemoBroadcastArgs(serial, "network", {
    mobile: "show",
    datatype: "none",
    level: String(opts.mobileLevel ?? 4),
  }),
  buildDemoBroadcastArgs(serial, "notifications", { visible: "false" }),
  buildDemoBroadcastArgs(serial, "status", {
    volume: "hide",
    bluetooth: "hide",
    alarm: "hide",
  }),
];

/** Ordered `adb` arg vectors that cleanly exit SystemUI demo mode. */
export const buildDemoExitCommands = (
  serial: string | undefined,
): readonly (readonly string[])[] => [
  buildDemoBroadcastArgs(serial, "exit"),
  buildDemoAllowedArgs(serial, false),
];

/** Build args for `adb [-s <serial>] exec-out screencap -p`. */
export const buildScreencapArgs = (serial?: string): readonly string[] => [
  ...serialPrefix(serial),
  "exec-out",
  "screencap",
  "-p",
];

/** Build args for `uiautomator dump` into a temp path on the device. */
export const REMOTE_UI_DUMP_PATH = "/sdcard/screenplay_window_dump.xml";

export const buildUiDumpArgs = (serial?: string): readonly string[] => [
  ...serialPrefix(serial),
  "shell",
  "uiautomator",
  "dump",
  REMOTE_UI_DUMP_PATH,
];

export const buildUiDumpReadArgs = (serial?: string): readonly string[] => [
  ...serialPrefix(serial),
  "shell",
  "cat",
  REMOTE_UI_DUMP_PATH,
];

/** Build args for `adb shell input tap <x> <y>`. */
export const buildTapArgs = (
  serial: string | undefined,
  x: number,
  y: number,
): readonly string[] => [
  ...serialPrefix(serial),
  "shell",
  "input",
  "tap",
  String(Math.round(x)),
  String(Math.round(y)),
];

/** Build args for `adb shell input swipe <x1> <y1> <x2> <y2> <durationMs>`. */
export const buildSwipeArgs = (
  serial: string | undefined,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  durationMs = 300,
): readonly string[] => [
  ...serialPrefix(serial),
  "shell",
  "input",
  "swipe",
  String(Math.round(x1)),
  String(Math.round(y1)),
  String(Math.round(x2)),
  String(Math.round(y2)),
  String(Math.max(1, Math.round(durationMs))),
];

/** Escape text for `adb shell input text` (spaces become `%s`, shell specials escaped). */
export function escapeAdbText(text: string): string {
  return text.replace(/ /g, "%s").replace(/([\\'"`$&|;()<>?*[\]{}~!#])/g, "\\$1");
}

/** Build args for `adb shell input text <escaped>`. */
export const buildTextArgs = (serial: string | undefined, text: string): readonly string[] => [
  ...serialPrefix(serial),
  "shell",
  "input",
  "text",
  escapeAdbText(text),
];

/** Build args for `adb shell input keyevent <code>`. */
export const buildKeyeventArgs = (
  serial: string | undefined,
  keycode: number | string,
): readonly string[] => [...serialPrefix(serial), "shell", "input", "keyevent", String(keycode)];

/** Build args to install an APK. */
export const buildInstallApkArgs = (
  serial: string | undefined,
  apkPath: string,
): readonly string[] => [...serialPrefix(serial), "install", "-r", apkPath];

/** Build args to launch an app package via `monkey`. */
export const buildLaunchPackageArgs = (
  serial: string | undefined,
  packageName: string,
): readonly string[] => [
  ...serialPrefix(serial),
  "shell",
  "monkey",
  "-p",
  packageName,
  "-c",
  "android.intent.category.LAUNCHER",
  "1",
];

/** Parse stdout from `adb devices -l`. */
export function parseAdbDevices(stdout: string): AdbDevice[] {
  const devices: AdbDevice[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("List of devices") || line.startsWith("*")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const [serial, state, ...rest] = parts;
    const meta: Record<string, string> = {};
    for (const token of rest) {
      const idx = token.indexOf(":");
      if (idx > 0) meta[token.slice(0, idx)] = token.slice(idx + 1);
    }
    devices.push({
      serial,
      state,
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.device ? { device: meta.device } : {}),
      ...(meta.product ? { product: meta.product } : {}),
    });
  }
  return devices;
}

const unescapeXml = (value: string): string =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)));

const BOUNDS_PATTERN = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/;

const mapAndroidRole = (className: string): string => {
  const lower = className.toLowerCase();
  if (lower.includes("imagebutton") || lower.includes("button") || lower.includes("floatingaction"))
    return "button";
  if (lower.includes("edittext") || lower.includes("autocompletetextview")) return "textbox";
  if (lower.includes("checkbox")) return "checkbox";
  if (lower.includes("radiobutton")) return "radio";
  if (lower.includes("switch") || lower.includes("togglebutton")) return "switch";
  if (lower.includes("seekbar")) return "slider";
  if (lower.includes("imageview")) return "img";
  if (lower.includes("textview")) return "text";
  if (lower.includes("recyclerview") || lower.includes("scrollview") || lower.includes("listview"))
    return "region";
  if (lower.includes("tab")) return "tab";
  if (lower.includes("progressbar")) return "progressbar";
  return "generic";
};

const parseXmlAttrs = (tagBody: string): Record<string, string> => {
  const attrs: Record<string, string> = {};
  const attrPattern = /([a-zA-Z0-9_:-]+)="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = attrPattern.exec(tagBody)) !== null) {
    attrs[match[1]] = unescapeXml(match[2]);
  }
  return attrs;
};

/** Parse Android `uiautomator dump` XML into normalized accessibility nodes. */
export function parseUiAutomatorXml(xml: string): MobileAccessibilityNode[] {
  const nodes: MobileAccessibilityNode[] = [];
  const nodeTagPattern = /<node\s+([^>]*?)\/?>/g;
  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = nodeTagPattern.exec(xml)) !== null) {
    const attrs = parseXmlAttrs(match[1]);
    const boundsMatch = BOUNDS_PATTERN.exec(attrs.bounds ?? "");
    const x1 = boundsMatch ? Number(boundsMatch[1]) : 0;
    const y1 = boundsMatch ? Number(boundsMatch[2]) : 0;
    const x2 = boundsMatch ? Number(boundsMatch[3]) : 0;
    const y2 = boundsMatch ? Number(boundsMatch[4]) : 0;
    const width = Math.max(0, x2 - x1);
    const height = Math.max(0, y2 - y1);
    const text = attrs.text ?? "";
    const contentDesc = attrs["content-desc"] ?? "";
    const resourceId = attrs["resource-id"] ?? "";
    const name = (contentDesc || text).trim();
    const className = attrs.class ?? "";
    const node: MobileAccessibilityNode = {
      id: resourceId || `android-${idx}`,
      role: mapAndroidRole(className),
      name,
      bounds: { x: x1, y: y1, width, height },
      enabled: attrs.enabled !== "false",
      ...(text ? { value: text } : {}),
      ...(resourceId ? { resourceId } : {}),
      clickable: attrs.clickable === "true",
      focused: attrs.focused === "true",
      scrollable: attrs.scrollable === "true",
      checked: attrs.checked === "true",
      selected: attrs.selected === "true",
      platform: "android",
    };
    nodes.push(node);
    idx++;
  }
  return nodes;
}

/** Pick an online Android emulator/device matching `udid` (serial) or `device` (model/device name). */
export function selectAndroidDevice(
  devices: readonly AdbDevice[],
  opts: { udid?: string; device?: string } = {},
): AdbDevice | { error: string } {
  const online = devices.filter((d) => d.state === "device");
  if (!online.length) {
    return {
      error:
        "No online Android emulators or devices found. Start an emulator (`emulator -avd <name>`) or attach a device with USB debugging enabled, then check `adb devices`.",
    };
  }
  if (opts.udid) {
    const match = online.find((d) => d.serial === opts.udid);
    if (!match) {
      return {
        error: `No online Android device with serial "${opts.udid}". Online devices: ${online.map((d) => d.serial).join(", ")}.`,
      };
    }
    return match;
  }
  if (opts.device) {
    const needle = opts.device.toLowerCase();
    const match = online.find(
      (d) =>
        d.model?.toLowerCase() === needle ||
        d.device?.toLowerCase() === needle ||
        d.product?.toLowerCase() === needle ||
        d.serial.toLowerCase() === needle,
    );
    if (!match) {
      const desc = online.map((d) => `${d.serial}${d.model ? ` (${d.model})` : ""}`).join(", ");
      return { error: `No online Android device matching "${opts.device}". Online: ${desc}.` };
    }
    return match;
  }
  return online[0];
}

/**
 * Enable Android SystemUI Demo Mode (09:41 / 100% battery / full Wi-Fi and signal) for the scope,
 * exiting cleanly on success, failure, or interruption.
 */
export const acquireAndroidDemoMode = (
  serial: string | undefined,
  runner: CommandRunner,
  opts: AndroidDemoModeOptions & { onCleanupError?: (err: BrowserError) => void } = {},
): Effect.Effect<void, BrowserError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.forEach(buildDemoEnterCommands(serial, opts), (args) =>
      runChecked(runner, "adb", args),
    ).pipe(Effect.asVoid),
    () =>
      Effect.forEach(buildDemoExitCommands(serial), (args) =>
        runChecked(runner, "adb", args).pipe(
          Effect.asVoid,
          // Best-effort exit so the emulator restores its real status bar on teardown.
          Effect.catchTag("BrowserError", (err) =>
            Effect.sync(() => {
              opts.onCleanupError?.(err);
            }),
          ),
        ),
      ).pipe(Effect.asVoid),
  );

export interface AndroidToolProbe {
  readonly adb: { readonly available: boolean; readonly version?: string; readonly error?: string };
  readonly onlineCount: number;
  readonly devices: AdbDevice[];
}

/** Probe whether `adb` is installed and list attached Android devices/emulators. */
export const probeAndroidTools = (runner: CommandRunner): Effect.Effect<AndroidToolProbe> =>
  Effect.gen(function* () {
    const verRes = yield* Effect.result(runChecked(runner, "adb", ["version"]));
    if (verRes._tag === "Failure") {
      return {
        adb: {
          available: false,
          error: `${verRes.failure.message} Install Android Studio or platform-tools (\`brew install --cask android-platform-tools\`).`,
        },
        onlineCount: 0,
        devices: [],
      };
    }
    const version = verRes.success.stdout.split(/\r?\n/)[0]?.trim();
    const listRes = yield* Effect.result(runChecked(runner, "adb", buildAdbDevicesArgs()));
    const devices = listRes._tag === "Success" ? parseAdbDevices(listRes.success.stdout) : [];
    return {
      adb: { available: true, ...(version ? { version } : {}) },
      onlineCount: devices.filter((d) => d.state === "device").length,
      devices,
    };
  });
