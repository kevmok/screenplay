/**
 * High-level native app driver: app selection, permission/lock checks, window matching, pinned
 * bounds verification, `TakeCapture` backed by `screenplay-native`, and `doctor` diagnostics.
 */
import { existsSync, mkdirSync } from "node:fs";
import { basename, resolve } from "node:path";
import { Effect, type Scope } from "effect";
import { BrowserError, CaptureError, ConfigError, messageOf } from "../errors.js";
import { createTimelineClock } from "../runner/clock.js";
import { framesOnDisk, type TakeCapture } from "../runner/capture.js";
import type { AppConfig, CaptureConfig, FrameIndexEntry, Rect } from "../types.js";
import { findNativeBinary, isElectronBinaryPath } from "./binary.js";
import {
  acquireNativeClient,
  NativeProtocolError,
  type NativeAppSelector,
  type NativeClient,
  type NativeHello,
  type NativePermissionHost,
  type NativeWindow,
} from "./client.js";

/** Pick the string for `platform` from a string or `{ mac, windows }` value. */
export function pickPlatformString(
  v: string | { mac?: string; windows?: string } | undefined,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v === "string") return v;
  return platform === "darwin" ? v.mac : platform === "win32" ? v.windows : undefined;
}

/**
 * Turn a CLI/MCP `--app` argument into an `AppConfig`: an existing path (or `.app`/`.exe`/slash
 * path) becomes `path`, a dotted macOS bundle id (`com.apple.TextEdit`) becomes `bundleId`, and
 * anything else (`Calculator`, `TextEdit`, `notepad`) becomes `name`.
 */
export function appConfigFromArg(
  raw: string,
  opts: {
    driver?: "auto" | "electron" | "native";
    cua?: boolean;
    args?: readonly string[];
    platform?: NodeJS.Platform;
  } = {},
): AppConfig {
  const platform = opts.platform ?? process.platform;
  const trimmed = raw.trim();
  const base: AppConfig = {
    ...(opts.driver ? { driver: opts.driver } : {}),
    ...(opts.cua ? { cua: true } : {}),
    ...(opts.args?.length ? { args: [...opts.args] } : {}),
  };
  if (
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    /\.(app|exe)$/i.test(trimmed) ||
    existsSync(resolve(trimmed))
  ) {
    return { ...base, path: resolve(trimmed) };
  }
  if (platform === "darwin" && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(trimmed)) {
    return { ...base, bundleId: trimmed };
  }
  return { ...base, name: trimmed };
}

/**
 * Whether `app` should use the native helper instead of the hidden Electron launcher.
 * - `driver: "native"` → native helper.
 * - `driver: "electron"` → Electron launcher.
 * - `driver: "auto"` (default) → Electron when `path` points to an Electron app on disk,
 *   otherwise native when a native selector (`bundleId`, `name`, `exe`, `pid`) or a non-Electron
 *   `path` is provided.
 */
export function isNativeAppConfig(
  app: AppConfig,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (app.driver === "native") return true;
  if (app.driver === "electron") return false;
  const path = pickPlatformString(app.path, platform);
  if (path && isElectronBinaryPath(path, platform)) return false;
  if (app.bundleId || app.name || app.exe || app.pid !== undefined) return true;
  if (path) return true;
  return false;
}

/** Build the helper's `AppSelector` from a scenario's `AppConfig`. */
export function resolveNativeAppSelector(
  app: AppConfig,
  platform: NodeJS.Platform = process.platform,
): { selector: NativeAppSelector; label: string } | { error: string } {
  if (platform !== "darwin" && platform !== "win32") {
    return {
      error: `Native desktop app recording is supported on macOS and Windows; this machine runs ${platform}.`,
    };
  }
  const os = platform === "darwin" ? "mac" : "windows";
  const path = pickPlatformString(app.path, platform);
  const name = pickPlatformString(app.name, platform);

  const selector: NativeAppSelector = {};
  if (app.pid !== undefined) selector.pid = app.pid;
  if (platform === "darwin" && app.bundleId) selector.bundleId = app.bundleId;
  if (name) selector.name = name;
  if (app.exe) selector.exe = app.exe;
  if (path) {
    selector.path = path;
    if (platform === "win32" && !selector.exe) selector.exe = path;
  }

  if (
    selector.pid === undefined &&
    !selector.bundleId &&
    !selector.name &&
    !selector.exe &&
    !selector.path
  ) {
    const hasOtherOs =
      (typeof app.path === "object" && app.path !== null) ||
      (typeof app.name === "object" && app.name !== null);
    return {
      error: hasOtherOs
        ? `app has no ${os} entry, so this scenario can't record on ${os === "mac" ? "macOS" : "Windows"}. Add a ${os} value under app.path or app.name.`
        : "app must specify at least one of path, bundleId, name, exe or pid.",
    };
  }

  const label =
    selector.name ??
    selector.bundleId ??
    (selector.path ? basename(selector.path, ".app") : undefined) ??
    selector.exe ??
    `pid ${selector.pid}`;
  return { selector, label };
}

/** How to explain a missing macOS permission to the user, naming the responsible host app. */
export function macPermissionMessage(hello: NativeHello): string | null {
  if (hello.os !== "macos") return null;
  const missing: string[] = [];
  if (!hello.permissions.accessibility) missing.push("Accessibility");
  if (!hello.permissions.screenRecording) missing.push("Screen Recording");
  if (!missing.length) return null;
  const host = hello.permissionHost?.name
    ? `"${hello.permissionHost.name}"`
    : "the app that started screenplay (such as Terminal, VS Code or T3 Code)";
  return `${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} off for ${host}: turn ${missing.length > 1 ? "them" : "it"} on in System Settings > Privacy & Security > ${missing.join(" and ")}, then restart ${host} if macOS asks.`;
}

/** Whether two window bounds rectangles agree within 1 logical unit. */
export function boundsEqual(a: Rect, b: Rect): boolean {
  return (
    Math.abs(a.x - b.x) <= 1 &&
    Math.abs(a.y - b.y) <= 1 &&
    Math.abs(a.width - b.width) <= 1 &&
    Math.abs(a.height - b.height) <= 1
  );
}

/** Pick the single window to record from `windows`, matching `filter` if given. */
export function selectNativeWindow(
  windows: readonly NativeWindow[],
  label: string,
  filter?: string,
): NativeWindow | { error: string } {
  if (!windows.length) {
    return {
      error: `No open window found for ${label}. Native background mode cannot launch apps without raising a window over your desktop: open ${label} first (it can stay behind your windows), then try again.`,
    };
  }
  const matched = filter
    ? windows.filter((w) => w.title.toLowerCase().includes(filter.toLowerCase()))
    : [...windows];
  if (!matched.length) {
    const titles = windows.map((w) => JSON.stringify(w.title || "(untitled)")).join(", ");
    return {
      error: `No window of ${label} matches app.window "${filter}". Open windows: ${titles}.`,
    };
  }
  const active = matched.filter((w) => !w.minimized);
  if (!active.length) {
    return {
      error: `${label}'s window is minimized, and minimized native windows stop painting frames. Un-minimize it (it can stay behind your windows) and try again.`,
    };
  }
  // Prefer the largest non-minimized window (skips tiny utility/tooltip windows).
  active.sort((a, b) => b.bounds.width * b.bounds.height - a.bounds.width * a.bounds.height);
  return active[0];
}

export interface NativeAppHandle {
  readonly client: NativeClient;
  readonly hello: NativeHello;
  readonly window: NativeWindow;
  readonly selector: NativeAppSelector;
  readonly label: string;
  readonly allowCua: boolean;
  /** The pinned window bounds captured when recording started (or on open). */
  pinnedBounds: Rect;
  /** Verify the window has not moved, resized or minimized since `pinnedBounds`. */
  readonly assertPinned: Effect.Effect<void, BrowserError>;
}

const mapProto = (e: NativeProtocolError | BrowserError): BrowserError =>
  e instanceof NativeProtocolError ? new BrowserError({ message: e.message, cause: e }) : e;

/** Connect to `screenplay-native`, verify permissions & lock state, and bind to one open window. */
export const openNativeApp = Effect.fnUntraced(function* (
  app: AppConfig,
  log: (s: string) => void = () => {},
  opts: { binary?: string; platform?: NodeJS.Platform } = {},
): Effect.fn.Return<NativeAppHandle, BrowserError | ConfigError, Scope.Scope> {
  const resolved = resolveNativeAppSelector(app, opts.platform);
  if ("error" in resolved) {
    return yield* new ConfigError({ message: resolved.error, path: "app" });
  }
  const { selector, label } = resolved;
  const client = yield* acquireNativeClient({ binary: opts.binary });
  const hello = yield* client.hello.pipe(Effect.mapError(mapProto));

  if (hello.screenLocked) {
    return yield* new BrowserError({
      message:
        "The screen is locked: the OS hides app windows from accessibility while locked. Unlock the machine and try again.",
    });
  }
  const permErr = macPermissionMessage(hello);
  if (permErr) {
    return yield* new BrowserError({ message: permErr });
  }

  const windows = yield* client
    .windows(selector)
    .pipe(
      Effect.catchTag("NativeProtocolError", (e) =>
        e.code === "app_not_found"
          ? Effect.succeed([] as NativeWindow[])
          : Effect.fail(new BrowserError({ message: e.message, cause: e })),
      ),
    );
  const win = selectNativeWindow(windows, label, app.window);
  if ("error" in win) {
    return yield* new BrowserError({ message: win.error });
  }

  log(
    `Attached to native app ${label} (${Math.round(win.bounds.width)}x${Math.round(win.bounds.height)} @${win.scale}x, window ${win.windowId}${win.title ? ` "${win.title}"` : ""})`,
  );

  let pinnedBounds = { ...win.bounds };
  const handle: NativeAppHandle = {
    client,
    hello,
    window: win,
    selector,
    label,
    allowCua: app.cua === true,
    get pinnedBounds() {
      return pinnedBounds;
    },
    set pinnedBounds(b: Rect) {
      pinnedBounds = { ...b };
    },
    assertPinned: client.rects(win.windowId, []).pipe(
      Effect.mapError(mapProto),
      Effect.flatMap((res) => {
        if (res.minimized) {
          return Effect.fail(
            new BrowserError({
              message: `${label}'s window was minimized during the take, which stops frame capture.`,
            }),
          );
        }
        if (res.bounds && !boundsEqual(pinnedBounds, res.bounds)) {
          return Effect.fail(
            new BrowserError({
              message: `${label}'s window moved or resized during the take (expected ${Math.round(pinnedBounds.x)},${Math.round(pinnedBounds.y)} ${Math.round(pinnedBounds.width)}x${Math.round(pinnedBounds.height)}, now ${Math.round(res.bounds.x)},${Math.round(res.bounds.y)} ${Math.round(res.bounds.width)}x${Math.round(res.bounds.height)}). Keep the target window still while recording.`,
            }),
          );
        }
        return Effect.void;
      }),
    ),
  };

  return handle;
});

/**
 * Start a native window capture backed by `screenplay-native`, returning screenplay's standard
 * `TakeCapture` contract so the runner and compositor work unchanged.
 */
export const nativeCapture = Effect.fnUntraced(function* (
  handle: NativeAppHandle,
  framesDir: string,
  cfg: CaptureConfig,
): Effect.fn.Return<TakeCapture, BrowserError | CaptureError, Scope.Scope> {
  mkdirSync(framesDir, { recursive: true });
  const started = yield* handle.client
    .captureStart({
      windowId: handle.window.windowId,
      dir: framesDir,
      format: "jpeg",
      quality: cfg.quality,
      cursor: false,
      fps: cfg.fps,
      filter: "window",
    })
    .pipe(
      Effect.mapError(
        (e) =>
          new CaptureError({
            message: `Could not start native window capture for ${handle.label}: ${e.message}`,
            cause: e,
          }),
      ),
    );

  if (started.bounds) {
    handle.pinnedBounds = started.bounds;
  }

  let frameSize: { width: number; height: number } | null = {
    width: started.width,
    height: started.height,
  };
  // The helper only sends its frame index at stop. Until it streams activity,
  // silence here cannot distinguish a still window from a live animation.
  const timeline = createTimelineClock(started.origin, "realtime");
  const pauses: { start: number; end: number }[] = [];
  const mapped = (frames: FrameIndexEntry[]) => {
    const kept: FrameIndexEntry[] = [];
    let index = 0;
    for (const pause of pauses) {
      while (index < frames.length && frames[index].t < pause.start) kept.push(frames[index++]);
      const first = index;
      while (index < frames.length && frames[index].t < pause.end) index++;
      // A paused window may never repaint after resume.
      if (index > first && Number.isFinite(pause.end))
        kept.push({ ...frames[index - 1], t: pause.end });
    }
    for (; index < frames.length; index++) kept.push(frames[index]);
    return kept;
  };
  let stopped: FrameIndexEntry[] | null = null;
  let dropped = 0;

  const stop = Effect.suspend(() => {
    if (stopped) return Effect.succeed(stopped);
    return handle.client.captureStop.pipe(
      Effect.map((res) => {
        frameSize = res.frameSize;
        dropped = res.dropped;
        // Convert absolute epoch ms timestamps to ms relative to capture origin.
        const entries = mapped(
          res.frames
            .map((f) => ({ t: Math.max(0, f.t - started.origin), file: f.file }))
            .sort((a, b) => a.t - b.t),
        );
        stopped = entries;
        return entries;
      }),
      Effect.mapError(
        (e) =>
          new CaptureError({
            message: `Native capture did not stop cleanly: ${messageOf(e)}`,
            cause: e,
          }),
      ),
    );
  });

  yield* Effect.addFinalizer(() => stop.pipe(Effect.ignore));

  return {
    origin: started.origin,
    get frameSize() {
      return frameSize;
    },
    timeline,
    now: timeline.now,
    notes: () =>
      dropped > 0 ? [`Native capture dropped ${dropped} frame${dropped === 1 ? "" : "s"}.`] : [],
    setWriting(on: boolean) {
      const last = pauses.at(-1);
      const t = Date.now() - started.origin;
      if (last?.end === Infinity) {
        if (on) last.end = t;
      } else if (!on) pauses.push({ start: t, end: Infinity });
    },
    written: framesOnDisk(framesDir, "jpeg").pipe(Effect.map((r) => mapped(r.frames))),
    stop,
  } satisfies TakeCapture;
});

/** Diagnostic report for `screenplay doctor` and `screenplay setup`. */
export interface NativeDoctorReport {
  available: boolean;
  binary?: string;
  source?: "env" | "package" | "local";
  packageName?: string;
  error?: string;
  os?: string;
  arch?: string;
  version?: string;
  permissions?: { accessibility: boolean; screenRecording: boolean };
  permissionHost?: NativePermissionHost | null;
  permissionWarning?: string | null;
  screenLocked?: boolean;
  app?: {
    label: string;
    windows: number;
    selectedWindow?: {
      windowId: string;
      title: string;
      width: number;
      height: number;
      scale: number;
    };
    accessibilityNodes?: number;
    complete?: boolean;
    error?: string;
  };
}

export const describeNativeHelper = Effect.fnUntraced(function* (
  app?: AppConfig,
): Effect.fn.Return<NativeDoctorReport, never, Scope.Scope> {
  const found = findNativeBinary();
  if ("error" in found) {
    return { available: false, error: found.error };
  }
  const clientResult = yield* Effect.result(acquireNativeClient({ binary: found.path }));
  if (clientResult._tag === "Failure") {
    return {
      available: false,
      binary: found.path,
      source: found.source,
      packageName: found.packageName,
      error: messageOf(clientResult.failure),
    };
  }
  const client = clientResult.success;
  const helloResult = yield* Effect.result(client.hello);
  if (helloResult._tag === "Failure") {
    return {
      available: false,
      binary: found.path,
      source: found.source,
      packageName: found.packageName,
      error: messageOf(helloResult.failure),
    };
  }
  const hello = helloResult.success;
  const report: NativeDoctorReport = {
    available: true,
    binary: found.path,
    source: found.source,
    packageName: found.packageName,
    os: hello.os,
    arch: hello.arch,
    version: hello.version,
    permissions: hello.permissions,
    permissionHost: hello.permissionHost ?? null,
    permissionWarning: macPermissionMessage(hello),
    screenLocked: hello.screenLocked,
  };

  if (app) {
    const sel = resolveNativeAppSelector(app);
    if ("error" in sel) {
      report.app = { label: "app", windows: 0, error: sel.error };
    } else if (hello.screenLocked) {
      report.app = { label: sel.label, windows: 0, error: "Screen is locked." };
    } else if (report.permissionWarning) {
      report.app = { label: sel.label, windows: 0, error: report.permissionWarning };
    } else {
      const winsRes = yield* Effect.result(client.windows(sel.selector));
      if (winsRes._tag === "Failure") {
        report.app = { label: sel.label, windows: 0, error: messageOf(winsRes.failure) };
      } else {
        const wins = winsRes.success;
        const picked = selectNativeWindow(wins, sel.label, app.window);
        if ("error" in picked) {
          report.app = { label: sel.label, windows: wins.length, error: picked.error };
        } else {
          const invRes = yield* Effect.result(client.inventory(picked.windowId, 500));
          report.app = {
            label: sel.label,
            windows: wins.length,
            selectedWindow: {
              windowId: picked.windowId,
              title: picked.title,
              width: Math.round(picked.bounds.width),
              height: Math.round(picked.bounds.height),
              scale: picked.scale,
            },
            ...(invRes._tag === "Success"
              ? {
                  accessibilityNodes: invRes.success.nodes.length,
                  complete: invRes.success.complete,
                }
              : { error: messageOf(invRes.failure) }),
          };
        }
      }
    }
  }

  return report;
});
