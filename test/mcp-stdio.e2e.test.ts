import { test } from "vitest";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";

const hasChromium = existsSync(chromium.executablePath());

/**
 * `screenplay mcp` from source, run in `cwd` (where its recordings go), and a client that keeps
 * every line stdout carried.
 */
function mcpServer(cwd: string) {
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), resolve("src/cli.ts"), "mcp"], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    // A session file of its own, so a session running on this machine is not used.
    env: { ...process.env, SCREENPLAY_SESSION_FILE: join(cwd, "session.json") },
  });
  const stdout: string[] = [];
  let stderr = "";
  let open = "";
  const waiting = new Map<number, (reply: { result?: { content: { type: string; text?: string }[]; isError?: boolean } }) => void>();
  child.stdout.setEncoding("utf8").on("data", (d: string) => {
    const lines = (open + d).split("\n");
    open = lines.pop()!;
    for (const line of lines) {
      stdout.push(line);
      // A reply that something printed in front of is still read, so the test reports the stray
      // text rather than waiting for a reply it cannot parse.
      const at = line.indexOf('{"jsonrpc"');
      if (at < 0) continue;
      try {
        const reply = JSON.parse(line.slice(at));
        waiting.get(reply.id)?.(reply);
      } catch {
        // Not JSON-RPC either: strays() reports it.
      }
    }
  });
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  let id = 0;
  const request = (method: string, params: unknown) =>
    new Promise<Parameters<NonNullable<ReturnType<typeof waiting.get>>>[0]>((done) => {
      waiting.set(++id, done);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const call = async (name: string, args: unknown) => {
    const reply = await request("tools/call", { name, arguments: args });
    return { isError: reply.result?.isError, text: (reply.result?.content ?? []).flatMap((c) => (c.type === "text" ? [c.text ?? ""] : [])).join("\n") };
  };
  const close = () => {
    child.stdin.end();
    return new Promise((done) => child.on("exit", done));
  };
  /** What stdout carried that was not a JSON-RPC message, cut short: a reply carries its screenshots. */
  const strays = () =>
    stdout
      .filter((line) => {
        try {
          return JSON.parse(line).jsonrpc !== "2.0";
        } catch {
          return true;
        }
      })
      .map((line) => line.slice(0, 100));
  return { request, call, close, strays, stderr: () => stderr };
}

test.skipIf(!hasChromium)("over stdio, a scenario's output stays off stdout and comes back in the reply, and the next call runs its edited helper", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-mcp-"));
  writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
  const scenario = join(dir, "scenario.js");
  const write = (version: string, helper: string) => {
    writeFileSync(join(dir, "helper.js"), `export const helper = ${JSON.stringify(helper)};\n`);
    writeFileSync(
      scenario,
      `import { helper } from "./helper.js";
export default {
  config: { name: "logs", viewport: { width: 320, height: 200, deviceScaleFactor: 1 } },
  run: async () => {
    console.log("hello from the scenario");
    console.info("info line");
    console.debug("debug line");
    process.stdout.write("no newline yet");
    throw new Error("ran ${version}/" + helper);
  },
};
`,
    );
  };
  const server = mcpServer(dir);
  try {
    await server.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    write("first", "h1");
    const first = await server.call("screenplay_dry_run", { file: scenario, fast: true });
    assert.deepEqual(server.strays(), []);
    assert.match(first.text, /^✗ failed: ran first\/h1$/m, first.text);
    // Printed among the run's own log, where the agent reads it, a line left open included.
    for (const line of ["hello from the scenario", "info line", "debug line", "no newline yet"]) assert.match(first.text, new RegExp(`^${line}$`, "m"), first.text);
    assert.match(server.stderr(), /hello from the scenario/);

    // The agent edits the scenario and the helper it imports; the server is the same process.
    write("second", "h2");
    const second = await server.call("screenplay_dry_run", { file: scenario, fast: true });
    assert.match(second.text, /^✗ failed: ran second\/h2$/m, second.text);
    assert.deepEqual(server.strays(), []);
  } finally {
    await server.close();
  }
});
