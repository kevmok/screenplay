/**
 * iOS Simulator adapter backed by `xcrun simctl` and Meta's `idb` CLI. Command builders are pure
 * functions, JSON outputs are decoded with Effect `Schema`, and clean status-bar overrides are
 * released automatically via `Effect.acquireRelease`.
 */
import { Effect, Schema, type Scope } from "effect";
import { BrowserError, messageOf } from "../errors.js";
import { runChecked, type CommandRunner, type MobileAccessibilityNode } from "./types.js";

export interface IosStatusBarOptions {
  readonly time?: string;
  readonly batteryState?: "charged" | "charging" | "discharging";
  readonly batteryLevel?: number;
  readonly wifiBars?: 0 | 1 | 2 | 3;
  readonly cellularBars?: 0 | 1 | 2 | 3 | 4;
}

export const SimctlDevice = Schema.Struct({
  udid: Schema.String,
  name: Schema.String,
  state: Schema.String,
  isAvailable: Schema.optional(Schema.Boolean),
  deviceTypeIdentifier: Schema.optional(Schema.String),
});
export interface SimctlDevice {
  readonly udid: string;
  readonly name: string;
  readonly state: string;
  readonly isAvailable?: boolean;
  readonly deviceTypeIdentifier?: string;
  readonly runtime?: string;
}

const SimctlDeviceList = Schema.Struct({
  devices: Schema.Record(Schema.String, Schema.Array(SimctlDevice)),
});

const decodeSimctlList = Schema.decodeUnknownEffect(Schema.fromJsonString(SimctlDeviceList));

const IdbFrame = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite,
  height: Schema.Finite,
});

const IdbRawNode = Schema.Struct({
  AXLabel: Schema.optional(Schema.NullOr(Schema.String)),
  AXValue: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
  AXUniqueId: Schema.optional(Schema.NullOr(Schema.String)),
  type: Schema.optional(Schema.NullOr(Schema.String)),
  role: Schema.optional(Schema.NullOr(Schema.String)),
  role_description: Schema.optional(Schema.NullOr(Schema.String)),
  title: Schema.optional(Schema.NullOr(Schema.String)),
  enabled: Schema.optional(Schema.Boolean),
  frame: Schema.optional(IdbFrame),
});

const decodeIdbTree = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(IdbRawNode)));

/** Build args for `xcrun simctl list devices --json`. */
export const buildListDevicesArgs = (): readonly string[] => [
  "simctl",
  "list",
  "devices",
  "--json",
];

/** Build args for `xcrun simctl boot <udid>`. */
export const buildBootArgs = (udid: string): readonly string[] => ["simctl", "boot", udid];

/** Build args for a clean 9:41 / 100% battery / full signal status bar override. */
export const buildStatusBarOverrideArgs = (
  udid: string,
  opts: IosStatusBarOptions = {},
): readonly string[] => [
  "simctl",
  "status_bar",
  udid,
  "override",
  "--time",
  opts.time ?? "9:41",
  "--batteryState",
  opts.batteryState ?? "charged",
  "--batteryLevel",
  String(opts.batteryLevel ?? 100),
  "--wifiBars",
  String(opts.wifiBars ?? 3),
  "--cellularBars",
  String(opts.cellularBars ?? 4),
];

/** Build args for `xcrun simctl status_bar <udid> clear`. */
export const buildStatusBarClearArgs = (udid: string): readonly string[] => [
  "simctl",
  "status_bar",
  udid,
  "clear",
];

/** Build args for `xcrun simctl install <udid> <appPath>`. */
export const buildInstallAppArgs = (udid: string, appPath: string): readonly string[] => [
  "simctl",
  "install",
  udid,
  appPath,
];

/** Build args for `xcrun simctl launch <udid> <bundleId>`. */
export const buildLaunchAppArgs = (udid: string, bundleId: string): readonly string[] => [
  "simctl",
  "launch",
  udid,
  bundleId,
];

/** Build args for `xcrun simctl io <udid> screenshot --type <fmt> <outPath>`. */
export const buildScreenshotArgs = (
  udid: string,
  outPath: string,
  type: "jpeg" | "png" = "jpeg",
): readonly string[] => ["simctl", "io", udid, "screenshot", "--type", type, outPath];

/** Build args for `xcrun simctl io <udid> recordVideo --codec <codec> --force <outPath>`. */
export const buildRecordVideoArgs = (
  udid: string,
  outPath: string,
  codec: "h264" | "hevc" = "h264",
): readonly string[] => ["simctl", "io", udid, "recordVideo", "--codec", codec, "--force", outPath];

/** Build args for `idb ui describe-all --udid <udid> --json`. */
export const buildIdbDescribeAllArgs = (udid: string): readonly string[] => [
  "ui",
  "describe-all",
  "--udid",
  udid,
  "--json",
];

/** Build args for `idb ui tap --udid <udid> <x> <y> [--duration <s>]`. */
export const buildIdbTapArgs = (
  udid: string,
  x: number,
  y: number,
  durationMs?: number,
): readonly string[] => [
  "ui",
  "tap",
  "--udid",
  udid,
  String(Math.round(x)),
  String(Math.round(y)),
  ...(durationMs !== undefined && durationMs > 0
    ? ["--duration", (durationMs / 1000).toFixed(3)]
    : []),
];

/** Build args for `idb ui swipe --udid <udid> <x1> <y1> <x2> <y2> [--duration <s>]`. */
export const buildIdbSwipeArgs = (
  udid: string,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  durationMs = 300,
): readonly string[] => [
  "ui",
  "swipe",
  "--udid",
  udid,
  String(Math.round(x1)),
  String(Math.round(y1)),
  String(Math.round(x2)),
  String(Math.round(y2)),
  "--duration",
  (Math.max(1, durationMs) / 1000).toFixed(3),
];

/** Build args for `idb ui text --udid <udid> <text>`. */
export const buildIdbTextArgs = (udid: string, text: string): readonly string[] => [
  "ui",
  "text",
  "--udid",
  udid,
  text,
];

/** Build args for `idb ui key --udid <udid> <keycode>`. */
export const buildIdbKeyArgs = (udid: string, keycode: number): readonly string[] => [
  "ui",
  "key",
  "--udid",
  udid,
  String(keycode),
];

/** Decode the JSON stdout of `xcrun simctl list devices --json`. */
export const parseSimctlDevices = (stdout: string): Effect.Effect<SimctlDevice[], BrowserError> =>
  decodeSimctlList(stdout).pipe(
    Effect.map((parsed) => {
      const devices: SimctlDevice[] = [];
      for (const [runtime, list] of Object.entries(parsed.devices)) {
        for (const d of list) {
          devices.push({
            udid: d.udid,
            name: d.name,
            state: d.state,
            isAvailable: d.isAvailable,
            deviceTypeIdentifier: d.deviceTypeIdentifier,
            runtime,
          });
        }
      }
      return devices;
    }),
    Effect.mapError(
      (cause) =>
        new BrowserError({
          message: `Could not parse \`xcrun simctl list devices --json\` output: ${messageOf(cause)}`,
          cause,
        }),
    ),
  );

const mapIosRole = (raw: string | null | undefined): string => {
  const lower = (raw ?? "").toLowerCase();
  if (lower.includes("button")) return "button";
  if (lower.includes("textfield") || lower.includes("securetextfield") || lower.includes("search"))
    return "textbox";
  if (lower.includes("statictext") || lower === "text") return "text";
  if (lower.includes("switch") || lower.includes("toggle")) return "switch";
  if (lower.includes("checkbox")) return "checkbox";
  if (lower.includes("image")) return "img";
  if (lower.includes("link")) return "link";
  if (lower.includes("tab")) return "tab";
  if (lower.includes("slider")) return "slider";
  if (lower.includes("cell") || lower.includes("listitem")) return "listitem";
  if (lower.includes("scroll") || lower.includes("table") || lower.includes("collection"))
    return "region";
  return lower || "generic";
};

/** Decode `idb ui describe-all --json` into normalized mobile accessibility nodes. */
export const parseIdbAccessibilityTree = (
  stdout: string,
): Effect.Effect<MobileAccessibilityNode[], BrowserError> =>
  decodeIdbTree(stdout).pipe(
    Effect.map((items) =>
      items.map((node, index): MobileAccessibilityNode => {
        const name = (node.AXLabel || node.title || "").trim();
        const value =
          node.AXValue === null || node.AXValue === undefined ? undefined : String(node.AXValue);
        const frame = node.frame ?? { x: 0, y: 0, width: 0, height: 0 };
        return {
          id: node.AXUniqueId || `ios-${index}`,
          role: mapIosRole(node.role ?? node.type ?? node.role_description),
          name: name || value || "",
          bounds: { x: frame.x, y: frame.y, width: frame.width, height: frame.height },
          enabled: node.enabled ?? true,
          ...(value !== undefined ? { value } : {}),
          ...(node.AXUniqueId ? { resourceId: node.AXUniqueId } : {}),
          platform: "ios",
        };
      }),
    ),
    Effect.mapError(
      (cause) =>
        new BrowserError({
          message: `Could not parse \`idb ui describe-all --json\` output: ${messageOf(cause)}`,
          cause,
        }),
    ),
  );

/** Pick an available simulator matching `udid` or `device` name, preferring already-booted ones. */
export function selectIosSimulator(
  devices: readonly SimctlDevice[],
  opts: { udid?: string; device?: string } = {},
): SimctlDevice | { error: string } {
  const available = devices.filter((d) => d.isAvailable !== false);
  if (!available.length) {
    return {
      error:
        "No available iOS Simulators found. Install a simulator runtime in Xcode > Settings > Components, then try again.",
    };
  }
  if (opts.udid) {
    const match = available.find((d) => d.udid.toLowerCase() === opts.udid!.toLowerCase());
    if (!match) {
      return {
        error: `No iOS Simulator found with UDID "${opts.udid}". Run \`xcrun simctl list devices available\` to list valid UDIDs.`,
      };
    }
    return match;
  }
  if (opts.device) {
    const needle = opts.device.toLowerCase();
    const matches = available.filter((d) => d.name.toLowerCase() === needle);
    if (!matches.length) {
      const names = [...new Set(available.map((d) => d.name))].slice(0, 8).join(", ");
      return {
        error: `No iOS Simulator named "${opts.device}". Available devices include: ${names}.`,
      };
    }
    return matches.find((d) => d.state === "Booted") ?? matches[0];
  }
  return available.find((d) => d.state === "Booted") ?? available[0];
}

/**
 * Override the iOS Simulator status bar to 9:41 / 100% battery / full signal for the duration of
 * the scope, and automatically clear the override on exit (success, failure, or interrupt).
 */
export const acquireCleanIosStatusBar = (
  udid: string,
  runner: CommandRunner,
  opts: IosStatusBarOptions & { onCleanupError?: (err: BrowserError) => void } = {},
): Effect.Effect<void, BrowserError, Scope.Scope> =>
  Effect.acquireRelease(
    runChecked(runner, "xcrun", buildStatusBarOverrideArgs(udid, opts)).pipe(Effect.asVoid),
    () =>
      runChecked(runner, "xcrun", buildStatusBarClearArgs(udid)).pipe(
        Effect.asVoid,
        // Best-effort cleanup during scope teardown so the simulator doesn't stay stuck at 9:41.
        Effect.catchTag("BrowserError", (err) =>
          Effect.sync(() => {
            opts.onCleanupError?.(err);
          }),
        ),
      ),
  );

export interface IosToolProbe {
  readonly simctl: { readonly available: boolean; readonly error?: string };
  readonly idb: { readonly available: boolean; readonly error?: string };
  readonly bootedCount: number;
  readonly devices: SimctlDevice[];
}

/** Probe whether `xcrun simctl` and `idb` are installed and list available iOS simulators. */
export const probeIosTools = (runner: CommandRunner): Effect.Effect<IosToolProbe> =>
  Effect.gen(function* () {
    const simRes = yield* Effect.result(runChecked(runner, "xcrun", buildListDevicesArgs()));
    let devices: SimctlDevice[] = [];
    let simctl: IosToolProbe["simctl"];
    if (simRes._tag === "Success") {
      const parsed = yield* Effect.result(parseSimctlDevices(simRes.success.stdout));
      if (parsed._tag === "Success") {
        devices = parsed.success.filter((d) => d.isAvailable !== false);
        simctl = { available: true };
      } else {
        simctl = { available: false, error: parsed.failure.message };
      }
    } else {
      simctl = {
        available: false,
        error: `${simRes.failure.message} Install Xcode Command Line Tools (\`xcode-select --install\`) and Xcode Simulator runtimes on macOS.`,
      };
    }

    const idbRes = yield* Effect.result(runChecked(runner, "idb", ["--version"]));
    const idb: IosToolProbe["idb"] =
      idbRes._tag === "Success"
        ? { available: true }
        : {
            available: false,
            error: `${idbRes.failure.message} Install \`fb-idb\` (\`brew install idb-companion && pip install fb-idb\`) for iOS accessibility inspection and touch injection.`,
          };

    return {
      simctl,
      idb,
      bootedCount: devices.filter((d) => d.state === "Booted").length,
      devices,
    };
  });
