import { Effect, Layer, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { StepError } from "../errors.js";
import type { TerminalConfig } from "./config.js";

// Set the window size in the child before exec so even a short-lived command
// sees the requested geometry. The shell has its own controlling terminal and
// process group, outside the spawner's group.
const bridge = String.raw`
import os, sys, signal, select, struct, errno
rows, cols = map(int, sys.argv[1:3])
args = sys.argv[3:]
try:
    import pty, fcntl, termios
    pid, master = pty.fork()
except (ImportError, OSError):
    os.execvp(args[0], args)
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
    os.execvp(args[0], args)

def stop(*_):
    try:
        foreground = os.tcgetpgrp(master)
        if foreground > 0 and foreground != os.getpgrp():
            os.killpg(foreground, signal.SIGKILL)
    except OSError:
        pass
    try:
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    os.close(master)
    os.waitpid(pid, 0)
    sys.exit(1)

signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGHUP, stop)
while True:
    ready, _, _ = select.select([master, 0], [], [])
    if master in ready:
        try:
            data = os.read(master, 65536)
        except OSError as e:
            if e.errno != errno.EIO:
                raise
            break
        if not data:
            break
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()
    if 0 in ready:
        data = os.read(0, 65536)
        if not data:
            stop()
        while data:
            data = data[os.write(master, data):]
_, status = os.waitpid(pid, 0)
sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status))
`;

const layer = NodeChildProcessSpawner.layer.pipe(
  Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
);
const failure = () =>
  new StepError({
    step: "terminal",
    message: "Terminal I/O failed. Check the shell executable and working directory.",
  });

export const launch = Effect.fn("Terminal.launch")(function* (
  config: TerminalConfig,
  command: string | undefined,
  output: (chunk: string) => Promise<void>,
  done: (code: number) => Promise<void>,
  failed: (error: StepError) => void,
) {
  const windows = process.platform === "win32";
  const shell = config.shell ?? (windows ? (process.env.ComSpec ?? "cmd.exe") : "/bin/sh");
  const args = command === undefined ? [] : [windows ? "/c" : "-c", command];
  const options: ChildProcess.CommandOptions = {
    cwd: config.cwd,
    extendEnv: true,
    env: {
      TERM: "xterm-256color",
      HISTFILE: windows ? "NUL" : "/dev/null",
      PS1: "$ ",
      ...config.env,
    },
    stdin: { stream: "pipe", endOnDone: false },
    stdout: "pipe",
    stderr: "pipe",
    forceKillAfter: "1 second",
  };
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const piped = spawner
    .spawn(ChildProcess.make(shell, args, options))
    .pipe(Effect.map((handle) => ({ handle, pipe: true })));
  const { handle, pipe } = yield* (
    windows
      ? piped
      : spawner
          .spawn(
            ChildProcess.make(
              "python3",
              [
                "-I",
                "-c",
                bridge,
                String(config.rows ?? 24),
                String(config.cols ?? 80),
                shell,
                ...args,
              ],
              options,
            ),
          )
          .pipe(
            Effect.map((handle) => ({ handle, pipe: false })),
            // Python isn't installed on every machine. The shell still works over pipes.
            Effect.catchTag("PlatformError", () => piped),
          )
  ).pipe(Effect.mapError(failure));

  yield* Effect.gen(function* () {
    yield* handle.all.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.tryPromise({
          try: () => output(pipe ? chunk.replaceAll("\n", "\r\n") : chunk),
          catch: failure,
        }),
      ),
    );
    const code = yield* handle.exitCode;
    yield* Effect.tryPromise({ try: () => done(code), catch: failure });
  }).pipe(
    Effect.catch((e) => Effect.sync(() => failed(e._tag === "StepError" ? e : failure()))),
    Effect.forkScoped,
  );
  return (text: string) =>
    Stream.run(Stream.make(Buffer.from(text)), handle.stdin).pipe(Effect.mapError(failure));
}, Effect.provide(layer));
