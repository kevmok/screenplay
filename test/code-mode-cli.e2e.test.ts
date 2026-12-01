import { afterAll, test } from "vitest";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { MAX_TIMEOUT_MS } from "../src/code-mode/run.js";

// The built CLI, as an agent runs it: the bundle has to find the script's thread in dist.
const cli = resolve("dist/cli.js");
const built = existsSync(cli) && existsSync(resolve("dist/code-mode/worker.js"));
const hasChromium = existsSync(chromium.executablePath());
const dir = mkdtempSync(join(tmpdir(), "screenplay-run-"));
// A session of its own, so the test never drives another one, and its files in a folder of its own.
const env = { ...process.env, SCREENPLAY_SESSION_PORT: String(9600 + (process.pid % 300)) };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const script = (name: string, code: string) => {
  writeFileSync(join(dir, name), code);
  return name;
};

/** The CLI run to the end, or sent a signal `after` ms in. */
function screenplay(args: string[], signal?: { name: NodeJS.Signals; after: number }) {
  const child = spawn(process.execPath, [cli, ...args], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  let signalled = 0;
  if (signal)
    setTimeout(() => {
      signalled = Date.now();
      child.kill(signal.name);
    }, signal.after);
  return new Promise<{ code: number | null; stdout: string; stderr: string; afterSignal: number }>((done) =>
    child.on("exit", (code) => done({ code, stdout, stderr, afterSignal: signalled ? Date.now() - signalled : 0 })),
  );
}

afterAll(() => {
  if (built) execFileSync(process.execPath, [cli, "session", "stop"], { cwd: dir, env, stdio: "ignore" });
  rmSync(dir, { recursive: true, force: true });
});

test.skipIf(!built)("a script that is not there, or a budget that is not one, is one line, and starts nothing", async () => {
  const missing = await screenplay(["run", "missing.ts"]);
  assert.equal(missing.code, 1);
  assert.equal(missing.stderr, "No such file: missing.ts\n");
  const zero = await screenplay(["run", "missing.ts", "--timeout", "0"]);
  assert.equal(zero.code, 1);
  assert.equal(zero.stderr, `--timeout takes a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}, not "0".\n`);
  assert.ok(!existsSync(join(dir, ".screenplay")), "a session was started");
});

test.skipIf(!built || !hasChromium)("a loop after an await ends at the budget, and SIGTERM or Ctrl-C ends it at once", async () => {
  const loop = script("loop.ts", "await s.wait(10);\nwhile (true) {}\n");
  // The first run starts the session.
  const budget = await screenplay(["run", loop, "--timeout", "4000"]);
  assert.equal(budget.code, 1, budget.stderr);
  assert.match(budget.stdout, /✗ the run went past its 4s budget and was stopped while the script ran its own code, not a step: a loop that never ends\?/);
  assert.match(budget.stdout, /^view: /m, "the view at the end");

  const term = await screenplay(["run", loop], { name: "SIGTERM", after: 1500 });
  assert.equal(term.code, 143, term.stderr);
  assert.ok(term.afterSignal < 3000, `exited ${term.afterSignal}ms after SIGTERM`);

  const int = await screenplay(["run", script("sync-loop.ts", "while (true) {}\n")], { name: "SIGINT", after: 1000 });
  assert.equal(int.code, 130, int.stderr);
  assert.ok(int.afterSignal < 3000, `exited ${int.afterSignal}ms after SIGINT`);
});

test.skipIf(!built || !hasChromium)("the MCP server answers while a script loops, and reports the run", async () => {
  const server = spawn(process.execPath, [cli, "mcp"], { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"] });
  const replies = new Map<number, (m: { result?: { content?: { text: string }[]; isError?: boolean } }) => void>();
  const order: string[] = [];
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

  await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const run = request("tools/call", { name: "screenplay_run", arguments: { code: "await s.wait(10);\nwhile (true) {}", timeout: 3000, screenshot: false } }, "run");
  await sleep(1500);
  await request("ping", {});
  const result = await run;
  assert.deepEqual(order.slice(1), ["ping", "run"]);
  assert.equal(result.result?.isError, true);
  assert.match(result.result?.content?.[0].text ?? "", /stopped while the script ran its own code, not a step/);
  server.stdin.end();
  assert.equal(await exited, 0);
});
