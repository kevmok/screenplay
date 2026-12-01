import { afterAll, beforeAll, test } from "vitest";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync as realpath, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { mismatches } from "./json-schema.js";

const hasChromium = existsSync(chromium.executablePath());
// The session daemon runs the build, even from source.
const built = existsSync(resolve("dist/cli.js")) && existsSync(resolve("dist/runner/session-daemon.js"));

interface Content {
  type: string;
  text?: string;
}
interface Reply {
  result?: { content: Content[]; isError?: boolean; structuredContent?: unknown; tools?: Array<{ name: string; outputSchema?: Record<string, unknown> }> };
}

/**
 * `screenplay mcp` from source, run in `cwd` (where its recordings go), and a client that keeps
 * every line stdout carried, and counts the calls made and the bytes of their replies.
 */
function mcpServer(cwd: string, opts: { args?: string[]; env?: Record<string, string>; built?: boolean } = {}) {
  // Built, as an agent runs it: from source, the threads a script and a render run in load tsx
  // from the working folder, which an agent's project does not have.
  const cli = opts.built ? [resolve("dist/cli.js")] : ["--import", import.meta.resolve("tsx"), resolve("src/cli.ts")];
  const child = spawn(process.execPath, [...cli, "mcp", ...(opts.args ?? [])], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    // A session file of its own, so a session running on this machine is not used.
    env: { ...process.env, SCREENPLAY_SESSION_FILE: join(cwd, "session.json"), ...opts.env },
  });
  const stdout: string[] = [];
  let stderr = "";
  let open = "";
  const waiting = new Map<number, (reply: Reply, bytes: number) => void>();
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
        waiting.get(reply.id)?.(reply, Buffer.byteLength(line) + 1);
      } catch {
        // Not JSON-RPC either: strays() reports it.
      }
    }
  });
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  let id = 0;
  const tally = { calls: 0, bytes: 0 };
  const request = (method: string, params: unknown) =>
    new Promise<Reply & { bytes: number }>((done) => {
      waiting.set(++id, (reply, bytes) => done({ ...reply, bytes }));
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const call = async (name: string, args: unknown) => {
    const reply = await request("tools/call", { name, arguments: args });
    tally.calls++;
    tally.bytes += reply.bytes;
    const content = reply.result?.content ?? [];
    return {
      isError: reply.result?.isError,
      text: content.flatMap((c) => (c.type === "text" ? [c.text ?? ""] : [])).join("\n"),
      images: content.filter((c) => c.type === "image").length,
      structured: reply.result?.structuredContent as Record<string, any> | undefined,
    };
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
  return { request, call, close, strays, tally, stderr: () => stderr };
}

/** The fixtures over HTTP, as an app would be: a session only opens a full URL. */
let fixtures: Server;
let base = "";
beforeAll(async () => {
  fixtures = createServer((req, res) => {
    const file = resolve("test/fixtures", `.${new URL(req.url ?? "/", "http://x").pathname}`);
    if (!existsSync(file)) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "text/html" });
    createReadStream(file).pipe(res);
  });
  await new Promise<void>((done) => fixtures.listen(0, "127.0.0.1", done));
  const address = fixtures.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});
afterAll(() => new Promise<void>((done) => fixtures.close(() => done())));

/** A working folder whose scenarios can import screenplay-video, as an agent's project would. */
function project() {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-mcp-"));
  writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
  mkdirSync(join(dir, "node_modules"));
  symlinkSync(resolve("."), join(dir, "node_modules", "screenplay-video"));
  return dir;
}

/** The session port these tests use, so they never drive another session on this machine. */
const SESSION = { SCREENPLAY_SESSION_PORT: "9355" };
const stopSession = (dir: string) => execFileSync(process.execPath, [resolve("dist/cli.js"), "session", "stop"], { cwd: dir, env: { ...process.env, ...SESSION, SCREENPLAY_SESSION_FILE: join(dir, "session.json") }, stdio: "ignore" });

/**
 * What a flow cost: the tool calls it took and the bytes of their replies, for the rehearsal up to
 * the export, and in all. The gate in docs/plans/mcp-code-mode.md. vitest prints it with
 * `--silent=false`.
 */
const gate: Record<string, { calls: number; bytes: number }> = {};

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

test.skipIf(!hasChromium || !built)("over stdio, the default five tools rehearse, clean up the journal, export, dry-run and record", async () => {
  const dir = project();
  const server = mcpServer(dir, { env: SESSION, built: true });
  try {
    await server.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    const { result } = await server.request("tools/list", {});
    assert.deepEqual(result!.tools!.map((t) => t.name), ["screenplay_run", "screenplay_dry_run", "screenplay_record", "screenplay_start", "screenplay_stop"]);
    const schema = result!.tools!.find((t) => t.name === "screenplay_run")!.outputSchema!;
    const run = async (args: unknown) => {
      const r = await server.call("screenplay_run", args);
      assert.deepEqual(mismatches(schema, r.structured), [], JSON.stringify(r.structured));
      return r;
    };

    // Rehearse: look around, then the take, with a slip at the end.
    const rehearsed = await run({
      code: `await s.goto("${base}/builds.html");
await s.click("Settings");
await s.click("Builds");
await s.mark("start");
const row = await s.find("row", /102/);
await s.click(await s.find("button", "Retry", { within: row }));
await s.waitFor("passed on retry");
await s.click(await s.find("button", "Retry", { within: await s.find("row", /104/) }));
state.failed = row.name;
return (await s.findAll("row")).map((r) => r.name);`,
    });
    assert.equal(rehearsed.isError, false, rehearsed.text);
    assert.equal(rehearsed.images, 1);
    assert.equal(rehearsed.structured!.steps.length, 7);
    assert.match(rehearsed.text, /^returned \["Build 101 Passed Retry","Build 102 Passed Retry",/m);

    // Clean up from a script: the slip goes, and the export proves the rest.
    const exported = await run({
      code: `const slip = (await journal.entries()).filter((e) => e.code.includes("Build 104"));
const left = await journal.drop(slip.map((e) => e.id));
console.log(left.filter((e) => e.lands === "record").length, "recorded,", state.failed);
return journal.export("demo.ts");`,
      screenshot: false,
    });
    assert.equal(exported.isError, false, exported.text);
    assert.deepEqual(exported.structured!.output, ["2 recorded, Build 102 Failed Retry"]);
    assert.equal(exported.structured!.returned.file, join(realpath(dir), "demo.ts"));
    assert.deepEqual([exported.structured!.returned.steps, exported.structured!.returned.verified], [2, true]);
    assert.equal(exported.images, 0);
    const scenario = readFileSync(join(dir, "demo.ts"), "utf8");
    assert.match(scenario, /near: "Build 102"/);
    assert.doesNotMatch(scenario, /Build 104/);

    gate["code, rehearsal"] = { ...server.tally };
    const dry = await server.call("screenplay_dry_run", { file: "demo.ts", fast: true });
    assert.equal(dry.isError, false, dry.text);
    assert.match(dry.text, /^✓ \d+ steps ran$/m);
    const take = await server.call("screenplay_record", { file: "demo.ts" });
    assert.equal(take.isError, undefined, take.text);
    assert.match(take.text, /"video": ".*\.mp4"/);
    await server.call("screenplay_stop", {});
    gate["code, in all"] = { ...server.tally };
    assert.deepEqual(server.strays(), []);
  } finally {
    await server.close();
    stopSession(dir);
  }
}, 240_000);

test.skipIf(!hasChromium || !built)("with --tools all, the same flow over the classic per-step tools", async () => {
  const dir = project();
  const server = mcpServer(dir, { args: ["--tools", "all"], env: SESSION, built: true });
  try {
    await server.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    const { result } = await server.request("tools/list", {});
    assert.equal(result!.tools!.length, 10);
    /** The number of the Retry button in a row, as a model reads it off the view: the line after the row's. */
    const retryIn = (view: string, build: number) => {
      const lines = view.split("\n");
      const at = lines.findIndex((l) => new RegExp(`row "Build ${build} `).test(l));
      return /^\s*(\d+) button "Retry"/.exec(lines[at + 1])![1];
    };
    const ok = async (name: string, args: unknown) => {
      const r = await server.call(name, args);
      assert.notEqual(r.isError, true, `${name}: ${r.text}`);
      return r;
    };
    await ok("screenplay_do", { verb: "goto", target: `${base}/builds.html` });
    await ok("screenplay_do", { verb: "click", target: "Settings" });
    await ok("screenplay_do", { verb: "click", target: "Builds" });
    await ok("screenplay_mark", { name: "start" });
    // The diff after a step lists only what changed; the numbers come from a fresh look.
    const view = await ok("screenplay_look", {});
    await ok("screenplay_do", { verb: "click", target: retryIn(view.text, 102) });
    await ok("screenplay_do", { verb: "wait-for", target: "passed on retry" });
    await ok("screenplay_do", { verb: "click", target: retryIn(view.text, 104) });
    const journal = await ok("screenplay_journal", {});
    const slip = /^#(\d+)\s+\S+\s+.*Build 104/m.exec(journal.text)![1];
    await ok("screenplay_journal", { action: "drop", ids: [Number(slip)] });
    await ok("screenplay_export", { file: "demo.ts" });
    assert.doesNotMatch(readFileSync(join(dir, "demo.ts"), "utf8"), /Build 104/);
    gate["classic, rehearsal"] = { ...server.tally };
    await ok("screenplay_dry_run", { file: "demo.ts", fast: true });
    await ok("screenplay_record", { file: "demo.ts" });
    await ok("screenplay_stop", {});
    gate["classic, in all"] = { ...server.tally };
    console.log(`gate: ${JSON.stringify(gate)}`);
  } finally {
    await server.close();
    stopSession(dir);
  }
}, 240_000);

test.skipIf(!hasChromium || !built)("over stdio, a failed step names its line, a misspelt name runs nothing, and state lasts until screenplay_stop", async () => {
  const dir = project();
  const server = mcpServer(dir, { env: SESSION, built: true });
  try {
    await server.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    const { result } = await server.request("tools/list", {});
    const schema = result!.tools!.find((t) => t.name === "screenplay_run")!.outputSchema!;
    const run = async (args: unknown) => {
      const r = await server.call("screenplay_run", args);
      assert.deepEqual(mismatches(schema, r.structured), [], JSON.stringify(r.structured));
      return r;
    };
    const look = await run({});
    assert.equal(look.images, 1);
    assert.deepEqual(look.structured, { ok: true, steps: [], output: [], view: { url: "about:blank", title: "" } });

    const failed = await run({ code: `await s.goto("${base}/builds.html");\nstate.seen = (await s.find("heading", "Builds"))!.name;\nawait s.click("Nothing like this");\nawait s.click("Settings");`, screenshot: false });
    assert.equal(failed.isError, true);
    assert.match(failed.text, /^✗ stopped at line 3: await s\.click\("Nothing like this"\);$/m);
    assert.deepEqual(failed.structured!.steps.map((st: { ok: boolean }) => st.ok), [true, false]);
    assert.equal(failed.structured!.error.line, 3);
    assert.match(failed.structured!.error.message, /^Nothing on the page matches "Nothing like this"\./);

    const refused = await run({ code: 'await s.click("Settings");\nawait s.clik("Builds");' });
    assert.equal(refused.isError, true);
    assert.equal(refused.text, '✗ line 2 uses s.clik, which s does not have: did you mean s.click?\n  await s.clik("Builds");\nNothing ran.');
    const after = await run({ code: "return [(await journal.entries()).length, state.seen];", screenshot: false });
    // The refused script took no step, and the step that failed found nothing to journal.
    assert.deepEqual(after.structured!.returned, [1, "Builds"]);

    await server.call("screenplay_stop", {});
    const cleared = await run({ code: "return state;", screenshot: false });
    assert.deepEqual(cleared.structured!.returned, {});
    await server.call("screenplay_stop", {});
  } finally {
    await server.close();
    stopSession(dir);
  }
}, 120_000);
