import { createServer, request } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { makeSessionClient, SessionRpcs } from "../src/protocol.js";
import { CommandQueue, layerHttp, layerServe, serverPort as port } from "../src/protocol-server.js";
import { awaitSession, readSession, readSessionInfo, sendCommand, type SessionInfo } from "../src/runner/session-store.js";

/** What each command did, in order, so a test can see whether two of them overlapped. */
const trace: string[] = [];

/** Commands that only sleep, served the way the daemon serves its own. */
const handlers = SessionRpcs.toLayer(
  Effect.gen(function* () {
    const queue = yield* CommandQueue;
    const reply = (lines: string[]) => ({ ok: true, lines });
    return SessionRpcs.of({
      Do: (req) =>
        queue.run(req.verb, (req.timeout ?? 0) + (req.budget ?? 45_000), Effect.gen(function* () {
          trace.push(`start ${req.args?.[0]}`);
          yield* Effect.sleep(Number(req.args?.[1] ?? 0));
          trace.push(`end ${req.args?.[0]}`);
          return reply([`✓ ${req.verb} ${req.args?.join(" ") ?? ""}`]);
        })),
      Look: (req) => queue.run("look", req.budget ?? 45_000, Effect.succeed(reply([`looked for ${req.role}`]))),
      Journal: () => queue.run("journal", 45_000, Effect.succeed(reply(["The journal is empty."]))),
      Export: (req) => queue.run("export", req.budget ?? 45_000, Effect.succeed(reply([`Wrote ${req.file}`]))),
      Mark: (req) => queue.run("do", 45_000, Effect.succeed(reply([`✓ mark ${req.name}`]))),
      CaptureStart: (req) => Effect.succeed({ id: "1", origin: 1000 + req.target.length }),
      CaptureWritten: () => Effect.succeed({ frames: [{ t: 0, file: "000001.jpg" }] }),
      CaptureStop: () => Effect.succeed({ frames: [{ t: 0, file: "000001.jpg" }], frameSize: { width: 3840, height: 2160 } }),
    });
  }),
);

const queue = CommandQueue.layer((what, budgetMs) => `✗ ${what} ran out of time after ${budgetMs}ms and was stopped.\n! pageerror: boom`);

/** The daemon's server, with those commands. */
const server = layerServe.pipe(Layer.provide(handlers), Layer.provide(queue), Layer.provideMerge(layerHttp));

/** A session file for a daemon serving on `controlPort`. */
const session = (controlPort: number, build?: string): SessionInfo => ({
  pid: process.pid, port: 9302, cdpUrl: "http://127.0.0.1:9302", userDataDir: "/tmp/none", startedAt: new Date().toISOString(), controlPort, build,
});

describe("the session protocol", () => {
  it.live("answers a command over HTTP, and through the sendCommand facade", () =>
    Effect.gen(function* () {
      const controlPort = yield* port;
      const client = yield* makeSessionClient(controlPort);
      const reply = yield* client.Do({ verb: "click", args: ["Create", "0"] });
      assert.deepStrictEqual(reply, { ok: true, lines: ["✓ click Create 0"] });
      const look = yield* Effect.promise(() => sendCommand(session(controlPort), "/look", { role: "button" }));
      assert.deepStrictEqual(look, { ok: true, lines: ["looked for button"] });
      // A session take reads its capture's fields beside `ok`.
      const started = yield* Effect.promise(() => sendCommand(session(controlPort), "/capture", { action: "start", target: "abc", dir: "/tmp/x" }));
      assert.deepStrictEqual<unknown>(started, { ok: true, lines: [], id: "1", origin: 1003 });
      const stopped = yield* Effect.promise(() => sendCommand(session(controlPort), "/capture", { action: "stop", id: "1" }));
      assert.deepStrictEqual<unknown>(stopped, { ok: true, lines: [], frames: [{ t: 0, file: "000001.jpg" }], frameSize: { width: 3840, height: 2160 } });
    }).pipe(Effect.provide(server), Effect.scoped));

  it.live("stops a command that runs out of time with a SessionTimeout", () =>
    Effect.gen(function* () {
      const controlPort = yield* port;
      const client = yield* makeSessionClient(controlPort);
      const error = yield* Effect.flip(client.Do({ verb: "wait-for", args: ["slow", "5000"], budget: 100 }));
      assert.strictEqual(error._tag, "SessionError");
      if (error._tag !== "SessionError") return;
      assert.strictEqual(error.reason._tag, "SessionTimeout");
      assert.strictEqual(error.message, "✗ wait-for ran out of time after 100ms and was stopped.\n! pageerror: boom");
      // The facade answers it as a failed reply, the way the daemon always has.
      const reply = yield* Effect.promise(() => sendCommand(session(controlPort), "/do", { verb: "wait", args: ["slow", "5000"], budget: 100 }));
      assert.deepStrictEqual(reply, { ok: false, lines: ["✗ wait ran out of time after 100ms and was stopped.", "! pageerror: boom"] });
    }).pipe(Effect.provide(server), Effect.scoped));

  it.live("runs commands from two clients one at a time", () =>
    Effect.gen(function* () {
      const controlPort = yield* port;
      const [a, b] = [yield* makeSessionClient(controlPort), yield* makeSessionClient(controlPort)];
      trace.length = 0;
      yield* Effect.all([a.Do({ verb: "wait", args: ["a", "150"] }), b.Do({ verb: "wait", args: ["b", "150"] })], { concurrency: "unbounded" });
      // Whichever came first finished before the other started.
      assert.deepStrictEqual(trace.map((t) => t.split(" ")[0]), ["start", "end", "start", "end"]);
      assert.strictEqual(trace[0].split(" ")[1], trace[1].split(" ")[1]);
    }).pipe(Effect.provide(server), Effect.scoped));

  it.live("tells a session left by an older screenplay from one that is not running", () =>
    Effect.gen(function* () {
      // A daemon from before the RPC group answers every path in its own reply shape.
      const old = createServer((_, res) => res.end(JSON.stringify({ ok: false, lines: ["unknown command /rpc"] })));
      yield* Effect.acquireRelease(
        Effect.callback<void>((resume) => void old.listen(0, "127.0.0.1", () => resume(Effect.void))),
        () => Effect.sync(() => old.close()),
      );
      const oldPort = (old.address() as { port: number }).port;
      const older = yield* Effect.flip(Effect.tryPromise(() => sendCommand(session(oldPort, "1"), "/do", { verb: "click", args: ["x"] })));
      assert.match(String(older.cause), /older screenplay\. Run `screenplay session stop` and start it again/);
      old.close();
      const gone = yield* Effect.flip(Effect.tryPromise(() => sendCommand(session(oldPort, "1"), "/do", { verb: "click", args: ["x"] })));
      assert.match(String(gone.cause), /The session on port 9302 did not answer \(.*ECONNREFUSED.*\)/);
    }).pipe(Effect.scoped));

  it.live("answers an older screenplay's command in the reply shape it reads", () =>
    Effect.gen(function* () {
      const controlPort = yield* port;
      // The old client: a plain POST to the command's path, read as `{ ok, lines }`.
      const text = yield* Effect.callback<string>((resume) => {
        const req = request({ host: "127.0.0.1", port: controlPort, path: "/do", method: "POST", agent: false }, (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => resume(Effect.succeed(data)));
        });
        req.end(JSON.stringify({ verb: "click", args: ["x"] }));
      });
      assert.deepStrictEqual(JSON.parse(text), {
        ok: false,
        lines: ["This session was started by a newer screenplay. Run `screenplay session stop` and start it again."],
      });
    }).pipe(Effect.provide(server), Effect.scoped));
});

describe("the session file", () => {
  it.effect("a corrupt session file fails with SessionFileInvalid", () =>
    Effect.gen(function* () {
      const file = join(mkdtempSync(join(tmpdir(), "screenplay-session-")), "session.json");
      writeFileSync(file, '{"pid": 12, "port": "9302"');
      const notJson = yield* Effect.flip(readSessionInfo(file));
      assert.strictEqual(notJson.reason._tag, "SessionFileInvalid");
      assert.match(notJson.message, /is not valid: it is not JSON .*Delete it to start a new session\./);
      writeFileSync(file, JSON.stringify({ pid: 12, port: "9302", cdpUrl: "http://127.0.0.1:9302", userDataDir: "/tmp/x", startedAt: "now" }));
      const wrong = yield* Effect.flip(readSessionInfo(file));
      assert.strictEqual(wrong.reason._tag, "SessionFileInvalid");
      assert.strictEqual(wrong.message, `${file} is not valid: port must be number, not "9302". Delete it to start a new session.`);
      // The Promise facade every command uses counts it as no session, so `session start` can write over it.
      assert.strictEqual(readSession(file), null);
    }));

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
      assert.strictEqual(error.message, "Session did not become ready within 90s (login setup still running?).");
    }));
});
