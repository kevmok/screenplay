import { createServer, request } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Rehearsal } from "../src/code-mode/run.js";
import { DoRequest, makeSessionClient, SessionRpcs } from "../src/protocol.js";
import { CommandQueue, layerHttp, layerServe, serverPort as port } from "../src/protocol-server.js";
import {
  awaitSession,
  currentSession,
  readSessionInfo,
  sessionCommand,
  type SessionInfo,
} from "../src/runner/session-store.js";
import { describeIssue } from "../src/schema/issue.js";

/** What each command did, in order, so a test can see whether two of them overlapped. */
const trace: string[] = [];

/** Commands that only sleep, served the way the daemon serves its own. */
const handlers = SessionRpcs.toLayer(
  Effect.gen(function* () {
    const queue = yield* CommandQueue;
    const reply = (lines: string[]) => ({ ok: true, lines });
    return SessionRpcs.of({
      Shutdown: () => Effect.void,
      Do: (req) =>
        queue.run(
          req.verb,
          (req.timeout ?? 0) + (req.budget ?? 45_000),
          Effect.gen(function* () {
            trace.push(`start ${req.args?.[0]}`);
            yield* Effect.sleep(Number(req.args?.[1] ?? 0));
            trace.push(`end ${req.args?.[0]}`);
            return reply([`✓ ${req.verb} ${req.args?.join(" ") ?? ""}`]);
          }),
        ),
      Look: (req) =>
        queue.run("look", req.budget ?? 45_000, Effect.succeed(reply([`looked for ${req.role}`]))),
      Journal: () => queue.run("journal", 45_000, Effect.succeed(reply(["The journal is empty."]))),
      Export: (req) =>
        queue.run("export", req.budget ?? 45_000, Effect.succeed(reply([`Wrote ${req.file}`]))),
      Mark: (req) => queue.run("do", 45_000, Effect.succeed(reply([`✓ mark ${req.name}`]))),
      CaptureStart: (req) => Effect.succeed({ id: "1", origin: 1000 + req.target.length }),
      CaptureWritten: () => Effect.succeed({ frames: [{ t: 0, file: "000001.jpg" }] }),
      CaptureStop: () =>
        Effect.succeed({
          frames: [{ t: 0, file: "000001.jpg" }],
          frameSize: { width: 3840, height: 2160 },
        }),
    });
  }),
);

const queue = CommandQueue.layer(
  (what, budgetMs) =>
    `✗ ${what} ran out of time after ${budgetMs}ms and was stopped.\n! pageerror: boom`,
);

/** The daemon's server, with those commands. */
const server = layerServe.pipe(
  Layer.provide(handlers),
  Layer.provide(queue),
  Layer.provideMerge(layerHttp),
);

/** A session file for a daemon serving on `controlPort`. */
const session = (controlPort: number, build?: string): SessionInfo => ({
  pid: process.pid,
  port: 9302,
  cdpUrl: "http://127.0.0.1:9302",
  userDataDir: "/tmp/none",
  startedAt: new Date().toISOString(),
  controlPort,
  build,
});

describe("the session protocol", () => {
  it.live("answers a command over HTTP, and through sessionCommand", () =>
    Effect.gen(function* () {
      const controlPort = yield* port;
      const client = yield* makeSessionClient(controlPort);
      yield* client.Shutdown();
      const reply = yield* client.Do({ verb: "click", args: ["Create", "0"] });
      assert.deepStrictEqual(reply, { ok: true, lines: ["✓ click Create 0"] });
      const look = yield* sessionCommand(session(controlPort), (daemon) =>
        daemon.Look({ role: "button" }),
      );
      assert.deepStrictEqual(look, { ok: true, lines: ["looked for button"] });
      // A session take's capture, as `sessionScreencast` calls it.
      const started = yield* client.CaptureStart({ target: "abc", dir: "/tmp/x" });
      assert.deepStrictEqual(started, { id: "1", origin: 1003 });
      const stopped = yield* client.CaptureStop({ id: "1" });
      assert.deepStrictEqual(stopped, {
        frames: [{ t: 0, file: "000001.jpg" }],
        frameSize: { width: 3840, height: 2160 },
      });
    }).pipe(Effect.provide(server), Effect.scoped),
  );

  it.live("stops a command that runs out of time with a SessionTimeout", () =>
    Effect.gen(function* () {
      const controlPort = yield* port;
      const client = yield* makeSessionClient(controlPort);
      const error = yield* Effect.flip(
        client.Do({ verb: "wait-for", args: ["slow", "5000"], budget: 100 }),
      );
      assert.strictEqual(error._tag, "SessionError");
      if (error._tag !== "SessionError") return;
      assert.strictEqual(error.reason._tag, "SessionTimeout");
      assert.strictEqual(
        error.message,
        "✗ wait-for ran out of time after 100ms and was stopped.\n! pageerror: boom",
      );
      // A command answers it as a failed reply, the way the daemon always has.
      const reply = yield* sessionCommand(session(controlPort), (daemon) =>
        daemon.Do({ verb: "wait", args: ["slow", "5000"], budget: 100 }),
      );
      assert.deepStrictEqual(reply, {
        ok: false,
        lines: ["✗ wait ran out of time after 100ms and was stopped.", "! pageerror: boom"],
      });
    }).pipe(Effect.provide(server), Effect.scoped),
  );

  it.live("runs commands from two clients one at a time", () =>
    Effect.gen(function* () {
      const controlPort = yield* port;
      const [a, b] = [yield* makeSessionClient(controlPort), yield* makeSessionClient(controlPort)];
      trace.length = 0;
      yield* Effect.all(
        [a.Do({ verb: "wait", args: ["a", "150"] }), b.Do({ verb: "wait", args: ["b", "150"] })],
        { concurrency: "unbounded" },
      );
      // Whichever came first finished before the other started.
      assert.deepStrictEqual(
        trace.map((t) => t.split(" ")[0]),
        ["start", "end", "start", "end"],
      );
      assert.strictEqual(trace[0].split(" ")[1], trace[1].split(" ")[1]);
    }).pipe(Effect.provide(server), Effect.scoped),
  );

  it.live("tells a session left by an older screenplay from one that is not running", () =>
    Effect.gen(function* () {
      // A daemon from before the RPC group answers every path in its own reply shape.
      const old = createServer((_, res) =>
        res.end(JSON.stringify({ ok: false, lines: ["unknown command /rpc"] })),
      );
      yield* Effect.acquireRelease(
        Effect.callback<void>(
          (resume) => void old.listen(0, "127.0.0.1", () => resume(Effect.void)),
        ),
        () => Effect.sync(() => old.close()),
      );
      const oldPort = (old.address() as { port: number }).port;
      const older = yield* Effect.flip(
        sessionCommand(session(oldPort, "1"), (daemon) =>
          daemon.Do({ verb: "click", args: ["x"] }),
        ),
      );
      assert.strictEqual(older.reason._tag, "SessionOlderBuild");
      assert.match(
        older.message,
        /older screenplay\. Run `screenplay session stop` and start it again/,
      );
      old.close();
      const gone = yield* Effect.flip(
        sessionCommand(session(oldPort, "1"), (daemon) =>
          daemon.Do({ verb: "click", args: ["x"] }),
        ),
      );
      assert.strictEqual(gone.reason._tag, "SessionNotRunning");
      assert.match(gone.message, /The session on port 9302 did not answer \(.*ECONNREFUSED.*\)/);
    }).pipe(Effect.scoped),
  );

  it.live("answers an older screenplay's command in the reply shape it reads", () =>
    Effect.gen(function* () {
      const controlPort = yield* port;
      // The old client: a plain POST to the command's path, read as `{ ok, lines }`.
      const text = yield* Effect.callback<string>((resume) => {
        const req = request(
          { host: "127.0.0.1", port: controlPort, path: "/do", method: "POST", agent: false },
          (res) => {
            let data = "";
            res.on("data", (c) => (data += c));
            res.on("end", () => resume(Effect.succeed(data)));
          },
        );
        req.end(JSON.stringify({ verb: "click", args: ["x"] }));
      });
      assert.deepStrictEqual(JSON.parse(text), {
        ok: false,
        lines: [
          "This session was started by a newer screenplay. Run `screenplay session stop` and start it again.",
        ],
      });
    }).pipe(Effect.provide(server), Effect.scoped),
  );
});

describe("the protocol's numbers", () => {
  it("refuses a wait, a budget or an nth the daemon cannot use", () => {
    // A NaN timeout once became a NaN budget, and the step was stopped as soon as it started.
    const refused = (fields: object) => {
      const decoded = Schema.decodeUnknownResult(DoRequest)(
        { verb: "wait-for", args: ["Builds"], ...fields },
        { errors: "all" },
      );
      return Result.isFailure(decoded) ? describeIssue(decoded.failure.issue).text : undefined;
    };
    assert.strictEqual(refused({ timeout: Number.NaN }), "timeout must be a finite number");
    assert.strictEqual(
      refused({ timeout: -1 }),
      "timeout must be a value greater than or equal to 0",
    );
    assert.strictEqual(refused({ budget: 0 }), "budget must be a value greater than 0");
    assert.strictEqual(
      refused({ budget: Number.POSITIVE_INFINITY }),
      "budget must be a finite number",
    );
    assert.strictEqual(refused({ nth: 0 }), "nth must be a value greater than or equal to 1");
    assert.strictEqual(refused({ nth: 1.5 }), "nth must be an integer");
    assert.strictEqual(refused({ timeout: 0, nth: 2, budget: 1000 }), undefined);
  });

  it.live(
    "a script's step with a NaN timeout is a failed step that names it, and never reaches the daemon",
    () =>
      Effect.gen(function* () {
        const controlPort = yield* port;
        trace.length = 0;
        const reply = yield* Effect.gen(function* () {
          const rehearsal = yield* Rehearsal;
          return yield* rehearsal.send({
            path: "/do",
            body: { verb: "wait-for", args: ["Builds"], timeout: Number.NaN },
          });
        }).pipe(Effect.provide(Rehearsal.layer(session(controlPort))));
        assert.deepStrictEqual(reply, {
          ok: false,
          lines: ["✗ The /do command is not valid: timeout must be a finite number."],
        });
        assert.deepStrictEqual(trace, []);
      }).pipe(Effect.provide(server), Effect.scoped),
  );
});

describe("the session file", () => {
  it.effect("a corrupt session file fails with SessionFileInvalid", () =>
    Effect.gen(function* () {
      const file = join(mkdtempSync(join(tmpdir(), "screenplay-session-")), "session.json");
      writeFileSync(file, '{"pid": 12, "port": "9302"');
      const notJson = yield* Effect.flip(readSessionInfo(file));
      assert.strictEqual(notJson.reason._tag, "SessionFileInvalid");
      assert.match(
        notJson.message,
        /is not valid: it is not JSON .*Delete it to start a new session\./,
      );
      writeFileSync(
        file,
        JSON.stringify({
          pid: 12,
          port: "9302",
          cdpUrl: "http://127.0.0.1:9302",
          userDataDir: "/tmp/x",
          startedAt: "now",
        }),
      );
      const wrong = yield* Effect.flip(readSessionInfo(file));
      assert.strictEqual(wrong.reason._tag, "SessionFileInvalid");
      assert.strictEqual(
        wrong.message,
        `${file} is not valid: port must be number, not "9302". Delete it to start a new session.`,
      );
      // Every command counts it as no session, so `session start` can write over it.
      assert.strictEqual(yield* currentSession(file), null);
    }),
  );

  it.effect("waiting for a session that never gets ready ends in a SessionTimeout", () =>
    Effect.gen(function* () {
      // This process stands in for a daemon that is alive but never publishes its file.
      const file = join(mkdtempSync(join(tmpdir(), "screenplay-session-")), "session.json");
      const fiber = yield* Effect.forkChild(Effect.flip(awaitSession(process.pid, 90_000, file)));
      yield* TestClock.adjust("90 seconds");
      const error = yield* Fiber.join(fiber);
      assert.strictEqual(error._tag, "SessionError");
      if (error._tag !== "SessionError") return;
      assert.strictEqual(error.reason._tag, "SessionTimeout");
      assert.strictEqual(
        error.message,
        "Session did not become ready within 90s (login setup still running?).",
      );
    }),
  );
});
