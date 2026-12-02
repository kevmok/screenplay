import { afterAll, beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { MAX_TIMEOUT_MS } from "../src/code-mode/run.js";
import { dropProfile, sessionPort } from "./e2e.js";

// The built CLI, as an agent runs it: the bundle has to find the script's thread in dist.
const cli = resolve("dist/cli.js");
const built = existsSync(cli) && existsSync(resolve("dist/code-mode/worker.js"));
const hasChromium = existsSync(chromium.executablePath());
const dir = mkdtempSync(join(tmpdir(), "screenplay-run-"));
// A session of its own, so the test never drives another one, and its files in a folder of its own.
// The port is picked before the tests run.
const env: NodeJS.ProcessEnv = { ...process.env };

const script = (name: string, code: string) => {
  writeFileSync(join(dir, name), code);
  return name;
};

/**
 * A page the session's browser opens, and the moment it was served. A script that sends
 * `s.goto` to it without awaiting it, then loops, is in its loop by the time the page goes out:
 * the step goes to the main thread before the loop starts, and through the daemon and the
 * browser after.
 */
let pages: Server;
let page = "";
const waiting = new Map<string, () => void>();
const served = (path: string) => new Promise<void>((done) => waiting.set(path, done));
const loopsAfter = (path: string, code: string) => `s.goto("${page}${path}");\n${code}`;

/** The CLI run to the end, or sent a signal once `when` settles. */
function screenplay(args: string[], signal?: { name: NodeJS.Signals; when: Promise<void> }) {
  const child = spawn(process.execPath, [cli, ...args], {
    cwd: dir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  let signalled = 0;
  if (signal)
    void signal.when.then(() => {
      signalled = Date.now();
      child.kill(signal.name);
    });
  return new Promise<{ code: number | null; stdout: string; stderr: string; afterSignal: number }>(
    (done) =>
      child.on("exit", (code) =>
        done({ code, stdout, stderr, afterSignal: signalled ? Date.now() - signalled : 0 }),
      ),
  );
}

beforeAll(async () => {
  env.SCREENPLAY_SESSION_PORT = String(await sessionPort());
  pages = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" }).end("<title>looping</title>");
    res.on("finish", () => waiting.get(req.url ?? "")?.());
  });
  await new Promise<void>((done) => pages.listen(0, "127.0.0.1", done));
  const address = pages.address();
  page = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterAll(async () => {
  if (built)
    execFileSync(process.execPath, [cli, "session", "stop"], { cwd: dir, env, stdio: "ignore" });
  await new Promise<void>((done) => pages.close(() => done()));
  rmSync(dir, { recursive: true, force: true });
  dropProfile(env.SCREENPLAY_SESSION_PORT!);
});

describe.skipIf(!built)("screenplay run, refused", () => {
  let missing: Awaited<ReturnType<typeof screenplay>>;
  let zero: Awaited<ReturnType<typeof screenplay>>;
  beforeAll(async () => {
    missing = await screenplay(["run", "missing.ts"]);
    zero = await screenplay(["run", "missing.ts", "--timeout", "0"]);
  }, 30_000);

  test("a script that is not there, or a budget that is not one, is one line, and starts nothing", () => {
    assert.equal(missing.code, 1);
    assert.equal(missing.stderr, "No such file: missing.ts\n");
    assert.equal(zero.code, 1);
    assert.equal(
      zero.stderr,
      `--timeout takes a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}, not "0".\n`,
    );
    assert.ok(!existsSync(join(dir, ".screenplay")), "a session was started");
  });
});

describe.skipIf(!built || !hasChromium)("screenplay run, stopped", () => {
  let budget: Awaited<ReturnType<typeof screenplay>>;
  let term: Awaited<ReturnType<typeof screenplay>>;
  let int: Awaited<ReturnType<typeof screenplay>>;
  beforeAll(async () => {
    // The first run starts the session.
    budget = await screenplay([
      "run",
      script("loop.ts", "await s.wait(10);\nwhile (true) {}\n"),
      "--timeout",
      "4000",
    ]);
    term = await screenplay(
      ["run", script("term.ts", loopsAfter("/term", "await s.wait(10);\nwhile (true) {}\n"))],
      { name: "SIGTERM", when: served("/term") },
    );
    int = await screenplay(
      ["run", script("sync-loop.ts", loopsAfter("/int", "while (true) {}\n"))],
      { name: "SIGINT", when: served("/int") },
    );
  }, 60_000);

  test("a loop after an await ends at the budget, and SIGTERM or Ctrl-C ends it at once", () => {
    assert.equal(budget.code, 1, budget.stderr);
    assert.match(
      budget.stdout,
      /✗ the run went past its 4s budget and was stopped while the script ran its own code, not a step: a loop that never ends\?/,
    );
    assert.match(budget.stdout, /^view: /m, "the view at the end");

    assert.equal(term.code, 143, term.stderr);
    assert.ok(term.afterSignal < 3000, `exited ${term.afterSignal}ms after SIGTERM`);

    assert.equal(int.code, 130, int.stderr);
    assert.ok(int.afterSignal < 3000, `exited ${int.afterSignal}ms after SIGINT`);
  });
});

describe.skipIf(!built || !hasChromium)("screenplay mcp, while a script loops", () => {
  const order: string[] = [];
  let result: { result?: { content?: { text: string }[]; isError?: boolean } };
  let exitCode: number | null;
  beforeAll(async () => {
    const server = spawn(process.execPath, [cli, "mcp"], {
      cwd: dir,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const replies = new Map<
      number,
      (m: { result?: { content?: { text: string }[]; isError?: boolean } }) => void
    >();
    let buffer = "";
    server.stdout.setEncoding("utf8").on("data", (d: string) => {
      buffer += d;
      for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
        const message = JSON.parse(buffer.slice(0, i)) as { id: number };
        buffer = buffer.slice(i + 1);
        replies.get(message.id)?.(message);
      }
    });
    let id = 0;
    const request = (method: string, params: object, label = method) =>
      new Promise<{ result?: { content?: { text: string }[]; isError?: boolean } }>((done) => {
        replies.set(++id, (m) => {
          order.push(label);
          done(m);
        });
        server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    const exited = new Promise<number | null>((done) => server.on("exit", done));

    await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    server.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );
    const looping = served("/mcp");
    const run = request(
      "tools/call",
      {
        name: "screenplay_run",
        arguments: {
          code: loopsAfter("/mcp", "await s.wait(10);\nwhile (true) {}"),
          timeout: 3000,
          screenshot: false,
        },
      },
      "run",
    );
    await looping;
    await request("ping", {});
    result = await run;
    server.stdin.end();
    exitCode = await exited;
  }, 60_000);

  test("the MCP server answers while a script loops, and reports the run", () => {
    assert.deepEqual(order.slice(1), ["ping", "run"]);
    assert.equal(result.result?.isError, true);
    assert.match(
      result.result?.content?.[0].text ?? "",
      /stopped while the script ran its own code, not a step/,
    );
    assert.equal(exitCode, 0);
  });
});
