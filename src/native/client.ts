/**
 * Effect-scoped JSON-lines RPC client for the Blood native engine (`screenplay-engine native`, or
 * legacy `screenplay-native`). Spawns one engine process, correlates replies by request id, and
 * closes any running capture and exits cleanly when its Effect Scope closes.
 */
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { Effect, Schema, type Scope } from "effect";
import { BrowserError, messageOf } from "../errors.js";
import type { Rect } from "../types.js";
import { findNativeBinary, usesNativeSubcommand } from "./binary.js";

// ---------------------------------------------------------------------------
// Wire types (blood-render/blood_native/PROTOCOL.md)
// ---------------------------------------------------------------------------

export interface NativePermissionHost {
  name: string;
  bundleId: string;
  path: string;
  pid: number;
}

export interface NativeHello {
  os: string;
  arch: string;
  version: string;
  permissions: {
    accessibility: boolean;
    screenRecording: boolean;
  };
  permissionHost?: NativePermissionHost | null;
  screenLocked: boolean;
}

export interface NativeAppSelector {
  bundleId?: string;
  name?: string;
  pid?: number;
  exe?: string;
  path?: string;
}

export interface NativeWindow {
  windowId: string;
  pid: number;
  title: string;
  bounds: Rect;
  scale: number;
  onScreen: boolean;
  minimized: boolean;
}

export interface NativeNode {
  ref: string;
  role: string;
  nativeRole: string;
  name: string;
  id?: string;
  value?: unknown;
  selection?: { start: number; length: number };
  rect: Rect | null;
  enabled: boolean;
  focused: boolean;
  actions: string[];
}

export interface NativeInventoryResult {
  nodes: NativeNode[];
  complete: boolean;
}

export type NativeTarget =
  | { ref: string }
  | { id: string }
  | { role: string; name?: string; nth?: number };

export type NativeVerb =
  | "press"
  | "type"
  | "setValue"
  | "selectAll"
  | "menu"
  | "scroll"
  | "increment"
  | "decrement"
  | "setRange";

export interface NativeActParams {
  windowId: string;
  target?: NativeTarget;
  verb: NativeVerb;
  args?: Record<string, unknown>;
}

export interface NativeReceipt {
  route: string;
  ms: number;
  verified: boolean;
  effect: string;
  state?: unknown;
}

export interface NativeRectsResult {
  t: number;
  rects: (Rect | null)[];
  bounds?: Rect;
  minimized?: boolean;
}

export interface NativeCaptureStartParams {
  windowId: string;
  dir: string;
  format: "jpeg";
  quality?: number;
  cursor?: boolean;
  fps?: number;
  filter?: string;
}

export interface NativeScreenshotParams extends Omit<NativeCaptureStartParams, "dir" | "fps"> {
  path: string;
}

export interface NativeScreenshotResult {
  width: number;
  height: number;
}

export interface NativeCaptureStartResult {
  origin: number;
  width: number;
  height: number;
  scale: number;
  stage: { width: number; height: number };
  bounds?: Rect;
  filter: string;
  startMs: number;
}

export interface NativeCaptureStopResult {
  frames: { t: number; file: string; arrived?: number }[];
  frameSize: { width: number; height: number };
  dropped: number;
  stats: Record<string, unknown>;
}

/** A protocol error returned by the Blood native engine (`ok: false`). */
export class NativeProtocolError extends Schema.TaggedError<
  NativeProtocolError,
  { readonly brand: unique symbol }
>()("NativeProtocolError", {
  code: Schema.String,
  message: Schema.String,
}) {}

export interface NativeClient {
  readonly binary: string;
  readonly hello: Effect.Effect<NativeHello, NativeProtocolError | BrowserError>;
  windows(
    app: NativeAppSelector,
  ): Effect.Effect<NativeWindow[], NativeProtocolError | BrowserError>;
  inventory(
    windowId: string,
    max?: number,
  ): Effect.Effect<NativeInventoryResult, NativeProtocolError | BrowserError>;
  act(params: NativeActParams): Effect.Effect<NativeReceipt, NativeProtocolError | BrowserError>;
  rects(
    windowId: string,
    targets: NativeTarget[],
  ): Effect.Effect<NativeRectsResult, NativeProtocolError | BrowserError>;
  screenshot(
    params: NativeScreenshotParams,
  ): Effect.Effect<NativeScreenshotResult, NativeProtocolError | BrowserError>;
  captureStart(
    params: NativeCaptureStartParams,
  ): Effect.Effect<NativeCaptureStartResult, NativeProtocolError | BrowserError>;
  readonly captureStop: Effect.Effect<NativeCaptureStopResult, NativeProtocolError | BrowserError>;
  readonly quit: Effect.Effect<void, NativeProtocolError | BrowserError>;
  /** Raw protocol request, for tests and diagnostics. */
  request<T = unknown>(
    cmd: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Effect.Effect<T, NativeProtocolError | BrowserError>;
  /** Synchronously kill the helper process if it is still running. */
  kill(): void;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const QUIT_TIMEOUT_MS = 2_000;

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: NativeProtocolError | BrowserError) => void;
  timer: NodeJS.Timeout;
}

/** Spawn the Blood native engine in the current Effect Scope, closing it cleanly on release. */
export const acquireNativeClient = Effect.fnUntraced(function* (
  opts: { binary?: string; env?: Record<string, string> } = {},
): Effect.fn.Return<NativeClient, BrowserError, Scope.Scope> {
  const binary = opts.binary
    ? opts.binary
    : (() => {
        const found = findNativeBinary();
        return "error" in found ? found : found.path;
      })();
  if (typeof binary !== "string") {
    return yield* new BrowserError({ message: binary.error });
  }

  const unifiedEnvPath = process.env.SCREENPLAY_ENGINE_BINARY?.trim();
  const nativeEnvPath = process.env.SCREENPLAY_NATIVE_BINARY?.trim();
  const fromUnifiedEnv =
    Boolean(unifiedEnvPath) && !nativeEnvPath && resolve(binary) === resolve(unifiedEnvPath!);
  const args = fromUnifiedEnv || usesNativeSubcommand(binary) ? ["native"] : [];
  const child = yield* Effect.try({
    try: () =>
      spawn(binary, args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, ...opts.env },
      }),
    catch: (cause) =>
      new BrowserError({
        message: `Could not start Blood native engine at ${binary}: ${messageOf(cause)}`,
        cause,
      }),
  });

  let nextId = 1;
  let closed = false;
  let exitReason: string | null = null;
  const stderrLines: string[] = [];
  const pending = new Map<number, Pending>();

  const rejectAll = (reason: string) => {
    closed = true;
    exitReason = reason;
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new BrowserError({ message: reason }));
    }
    pending.clear();
  };

  const onStderr = createInterface({ input: child.stderr! });
  onStderr.on("line", (line) => {
    if (stderrLines.length >= 20) stderrLines.shift();
    stderrLines.push(line);
  });

  const onStdout = createInterface({ input: child.stdout! });
  onStdout.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof msg.id !== "number") return; // Event line (no id)
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.ok === true) {
      entry.resolve(msg.result);
    } else {
      const err = msg.error as { code?: unknown; message?: unknown } | undefined;
      entry.reject(
        new NativeProtocolError({
          code: typeof err?.code === "string" ? err.code : "unknown_error",
          message:
            typeof err?.message === "string"
              ? err.message
              : "Blood native engine returned an unknown error.",
        }),
      );
    }
  });

  child.on("error", (err) => {
    rejectAll(`Blood native engine failed to run: ${err.message}`);
  });

  child.on("exit", (code, signal) => {
    const tail = stderrLines.length ? ` (${stderrLines.slice(-3).join(" | ")})` : "";
    rejectAll(
      `Blood native engine exited (${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`})${tail}.`,
    );
  });

  const kill = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      child.kill();
    } catch {
      // ignore
    }
  };

  const onProcessExit = () => kill();
  process.once("exit", onProcessExit);

  const request = <T = unknown>(
    cmd: string,
    params: Record<string, unknown> = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Effect.Effect<T, NativeProtocolError | BrowserError> =>
    Effect.callback<T, NativeProtocolError | BrowserError>((resume) => {
      if (closed || !child.stdin || child.stdin.destroyed) {
        resume(
          Effect.fail(
            new BrowserError({
              message: exitReason ?? "Blood native engine is no longer running.",
            }),
          ),
        );
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        if (!pending.delete(id)) return;
        resume(
          Effect.fail(
            new BrowserError({
              message: `Blood native engine did not answer "${cmd}" within ${timeoutMs} ms.`,
            }),
          ),
        );
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => resume(Effect.succeed(v as T)),
        reject: (e) => resume(Effect.fail(e)),
        timer,
      });
      try {
        child.stdin.write(`${JSON.stringify({ id, cmd, ...params })}\n`);
      } catch (cause) {
        pending.delete(id);
        clearTimeout(timer);
        resume(
          Effect.fail(
            new BrowserError({
              message: `Could not send "${cmd}" to Blood native engine: ${messageOf(cause)}`,
              cause,
            }),
          ),
        );
        return;
      }
      return Effect.sync(() => {
        if (pending.delete(id)) clearTimeout(timer);
      });
    });

  const client: NativeClient = {
    binary,
    request,
    kill,
    hello: request<NativeHello>("hello"),
    windows: (app) => request<NativeWindow[]>("windows", { app }),
    inventory: (windowId, max) =>
      request<NativeInventoryResult>(
        "inventory",
        max !== undefined ? { windowId, max } : { windowId },
      ),
    act: (params) =>
      request<NativeReceipt>(
        "act",
        {
          windowId: params.windowId,
          ...(params.target ? { target: params.target } : {}),
          verb: params.verb,
          ...(params.args ? { args: params.args } : {}),
        },
        Math.max(
          DEFAULT_TIMEOUT_MS,
          ((params.args?.verifyMs as number | undefined) ?? 1000) + 10_000,
        ),
      ),
    rects: (windowId, targets) => request<NativeRectsResult>("rects", { windowId, targets }),
    screenshot: (params) => request<NativeScreenshotResult>("screenshot", { ...params }),
    captureStart: (params) => request<NativeCaptureStartResult>("captureStart", { ...params }),
    captureStop: request<NativeCaptureStopResult>("captureStop", {}, 10_000),
    quit: request<void>("quit", {}, QUIT_TIMEOUT_MS),
  };

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      process.off("exit", onProcessExit);
      if (!closed) {
        yield* client.quit.pipe(Effect.ignore);
      }
      kill();
      onStdout.close();
      onStderr.close();
    }),
  );

  return client;
});
