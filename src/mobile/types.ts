/**
 * Shared types and command-runner interface for native mobile simulator drivers (`xcrun simctl`,
 * `idb`, and `adb`). Injecting `CommandRunner` keeps all command construction, teardown, and
 * output parsing pure and testable without Xcode or the Android SDK installed.
 */
import { execFile } from "node:child_process";
import { Effect } from "effect";
import { BrowserError, messageOf } from "../errors.js";
import type { Rect } from "../types.js";

export interface CommandOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface CommandOptions {
  readonly timeoutMs?: number;
  readonly allowNonZero?: boolean;
}

export interface CommandRunner {
  readonly run: (
    command: string,
    args: readonly string[],
    opts?: CommandOptions,
  ) => Effect.Effect<CommandOutput, BrowserError>;
  readonly runBinary?: (
    command: string,
    args: readonly string[],
    opts?: CommandOptions,
  ) => Effect.Effect<Uint8Array, BrowserError>;
}

export interface MobileAccessibilityNode {
  readonly id: string;
  readonly role: string;
  readonly name: string;
  readonly bounds: Rect;
  readonly enabled: boolean;
  readonly value?: string;
  readonly resourceId?: string;
  readonly clickable?: boolean;
  readonly focused?: boolean;
  readonly scrollable?: boolean;
  readonly checked?: boolean;
  readonly selected?: boolean;
  readonly platform: "ios" | "android";
}

export interface MobileInventory {
  readonly platform: "ios" | "android";
  readonly deviceId: string;
  readonly nodes: MobileAccessibilityNode[];
}

const DEFAULT_TIMEOUT_MS = 15_000;

/** Run an external CLI command with `node:child_process.execFile` (no shell). */
export const nodeCommandRunner: CommandRunner = {
  run: (command, args, opts = {}) =>
    Effect.callback<CommandOutput, BrowserError>((resume) => {
      const child = execFile(
        command,
        [...args],
        {
          timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          maxBuffer: 32 * 1024 * 1024,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          if (!error) {
            resume(Effect.succeed({ stdout, stderr, exitCode: 0 }));
            return;
          }
          const rawCode = error.code;
          const status =
            "status" in error && typeof error.status === "number" ? error.status : undefined;
          const code = typeof rawCode === "number" ? rawCode : (status ?? -1);
          if (opts.allowNonZero && rawCode !== "ENOENT") {
            resume(Effect.succeed({ stdout: stdout ?? "", stderr: stderr ?? "", exitCode: code }));
            return;
          }
          const enoent = (error as NodeJS.ErrnoException).code === "ENOENT";
          resume(
            Effect.fail(
              new BrowserError({
                message: enoent
                  ? `Command "${command}" was not found on PATH.`
                  : `${command} ${args.join(" ")} failed (exit ${code}): ${(stderr || messageOf(error)).trim()}`,
                cause: error,
              }),
            ),
          );
        },
      );
      return Effect.sync(() => {
        if (child.exitCode === null) child.kill("SIGTERM");
      });
    }),
  runBinary: (command, args, opts = {}) =>
    Effect.callback<Uint8Array, BrowserError>((resume) => {
      const child = execFile(
        command,
        [...args],
        {
          timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          maxBuffer: 64 * 1024 * 1024,
          encoding: "buffer",
        },
        (error, stdout, stderr) => {
          if (!error) {
            resume(Effect.succeed(new Uint8Array(stdout)));
            return;
          }
          const enoent = (error as NodeJS.ErrnoException).code === "ENOENT";
          const detail = stderr ? stderr.toString("utf8").trim() : messageOf(error);
          resume(
            Effect.fail(
              new BrowserError({
                message: enoent
                  ? `Command "${command}" was not found on PATH.`
                  : `${command} ${args.join(" ")} failed: ${detail}`,
                cause: error,
              }),
            ),
          );
        },
      );
      return Effect.sync(() => {
        if (child.exitCode === null) child.kill("SIGTERM");
      });
    }),
};

/** Run a command and fail with `BrowserError` if its exit code is non-zero. */
export const runChecked = (
  runner: CommandRunner,
  command: string,
  args: readonly string[],
  opts?: CommandOptions,
): Effect.Effect<CommandOutput, BrowserError> =>
  runner.run(command, args, opts).pipe(
    Effect.filterOrFail(
      (out) => out.exitCode === 0,
      (out) =>
        new BrowserError({
          message: `${command} ${args.join(" ")} exited with ${out.exitCode}: ${(out.stderr || out.stdout).trim()}`,
        }),
    ),
  );
