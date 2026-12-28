import { afterAll, beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync as realpath,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { CLI, dropProfile, sessionPort } from "./e2e.js";
import { mismatches } from "./json-schema.js";

const hasChromium = existsSync(chromium.executablePath());
// The session daemon runs the build, even from source.
const built =
  existsSync(resolve("dist/cli.js")) && existsSync(resolve("dist/runner/session-daemon.js"));

interface Content {
  type: string;
  text?: string;
}
interface Reply {
  result?: {
    content: Content[];
    isError?: boolean;
    structuredContent?: unknown;
    tools?: Array<{ name: string; outputSchema?: Record<string, unknown> }>;
  };
}

/**
 * `screenplay mcp`, run in `cwd` (where its recordings go), and a client that keeps every line
 * stdout carried, and counts the calls made and the bytes of their replies.
 */
function mcpServer(
  cwd: string,
  opts: { args?: string[]; env?: Record<string, string>; built?: boolean } = {},
) {
  // Built, as an agent runs it: from source, the threads a script and a render run in load tsx
  // from the working folder, which an agent's project does not have.
  const cli = opts.built ? [resolve("dist/cli.js")] : CLI;
  const child = spawn(process.execPath, [...cli, "mcp", ...(opts.args ?? [])], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    // A session file of its own, so a session running on this machine is not used.
    env: { ...process.env, SCREENPLAY_SESSION_FILE: join(cwd, "session.json"), ...opts.env },
  });
  const stdout: string[] = [];
  const progress: string[] = [];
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
        if (reply.method === "notifications/progress") progress.push(reply.params.message);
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
  const call = async (name: string, args: unknown, progressToken?: string) => {
    const reply = await request("tools/call", {
      name,
      arguments: args,
      _meta: progressToken ? { progressToken } : undefined,
    });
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
  return { request, call, close, strays, tally, progress, stderr: () => stderr };
}

/** The fixtures over HTTP, as an app would be: a session only opens a full URL. */
let fixtures: HttpServer;
let base = "";
beforeAll(async () => {
  SESSION.SCREENPLAY_SESSION_PORT = String(await sessionPort());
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
afterAll(async () => {
  await new Promise<void>((done) => fixtures.close(() => done()));
  dropProfile(SESSION.SCREENPLAY_SESSION_PORT);
});

/** A working folder whose scenarios can import screenplay-video, as an agent's project would. */
function project() {
  const dir = mkdtempSync(join(tmpdir(), "screenplay-mcp-"));
  writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
  mkdirSync(join(dir, "node_modules"));
  symlinkSync(resolve("."), join(dir, "node_modules", "screenplay-video"));
  return dir;
}

/** The session port these tests use, so they never drive another session on this machine. Picked before they run. */
const SESSION = { SCREENPLAY_SESSION_PORT: "" };
const stopSession = (dir: string) =>
  execFileSync(process.execPath, [resolve("dist/cli.js"), "session", "stop"], {
    cwd: dir,
    env: { ...process.env, ...SESSION, SCREENPLAY_SESSION_FILE: join(dir, "session.json") },
    stdio: "ignore",
  });

/**
 * What a flow cost: the tool calls it took and the bytes of their replies, for the rehearsal up to
 * the export, and in all. The gate in docs/plans/mcp-code-mode.md. vitest prints it with
 * `--silent=false`.
 */
const gate: Record<string, { calls: number; bytes: number }> = {};

type Server = ReturnType<typeof mcpServer>;
type Called = Awaited<ReturnType<Server["call"]>>;
type Schema = Record<string, unknown>;
const initialize = (server: Server) =>
  server.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  });
/** A screenplay_run reply holds to the output schema the tool lists. */
const fits = (schema: Schema, r: Called) =>
  assert.deepEqual(mismatches(schema, r.structured), [], JSON.stringify(r.structured));

describe.skipIf(!hasChromium)(
  "over stdio, a scenario's output stays off stdout and comes back in the reply, and the next call runs its edited helper",
  () => {
    let server: Server;
    let first: Called;
    let second: Called;
    let straysAfterFirst: string[];
    let straysAfterSecond: string[];
    let stderrAfterFirst: string;
    beforeAll(async () => {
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
      server = mcpServer(dir);
      await initialize(server);
      write("first", "h1");
      first = await server.call("screenplay_dry_run", { file: scenario, fast: true });
      straysAfterFirst = server.strays();
      stderrAfterFirst = server.stderr();
      // The agent edits the scenario and the helper it imports; the server is the same process.
      write("second", "h2");
      second = await server.call("screenplay_dry_run", { file: scenario, fast: true });
      straysAfterSecond = server.strays();
    }, 60_000);
    afterAll(() => server?.close());

    test("the scenario's output comes back in the reply, and stays off stdout", () => {
      assert.deepEqual(straysAfterFirst, []);
      assert.match(first.text, /^✗ failed: ran first\/h1$/m, first.text);
      // Printed among the run's own log, where the agent reads it, a line left open included.
      for (const line of ["hello from the scenario", "info line", "debug line", "no newline yet"])
        assert.match(first.text, new RegExp(`^${line}$`, "m"), first.text);
      assert.match(stderrAfterFirst, /hello from the scenario/);
    });

    test("the next call runs its edited helper", () => {
      assert.match(second.text, /^✗ failed: ran second\/h2$/m, second.text);
      assert.deepEqual(straysAfterSecond, []);
    });
  },
);

describe.skipIf(!hasChromium || !built)(
  "over stdio, the default nine tools rehearse, clean up the journal, export, dry-run and record",
  () => {
    let dir = "";
    let server: Server;
    let tools: string[];
    let schema: Schema;
    let rehearsed: Called;
    let exported: Called;
    let scenario: string | undefined;
    let dry: Called;
    let take: Called;
    let strays: string[];
    beforeAll(async () => {
      dir = project();
      server = mcpServer(dir, { env: SESSION, built: true });
      await initialize(server);
      const { result } = await server.request("tools/list", {});
      tools = result!.tools!.map((t) => t.name);
      schema = result!.tools!.find((t) => t.name === "screenplay_run")!.outputSchema!;

      // Rehearse: look around, then the take, with a slip at the end.
      rehearsed = await server.call("screenplay_run", {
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

      // Clean up from a script: the slip goes, and the export proves the rest.
      exported = await server.call("screenplay_run", {
        code: `const slip = (await journal.entries()).filter((e) => e.code.includes("Build 104"));
const left = await journal.drop(slip.map((e) => e.id));
console.log(left.filter((e) => e.lands === "record").length, "recorded,", state.failed);
return journal.export("demo.ts");`,
        screenshot: false,
      });
      if (existsSync(join(dir, "demo.ts"))) scenario = readFileSync(join(dir, "demo.ts"), "utf8");

      gate["code, rehearsal"] = { ...server.tally };
      dry = await server.call("screenplay_dry_run", { file: "demo.ts", fast: true });
      // A draft, at half size and without motion blur: this checks that the tool records what the
      // export wrote, and a full render, which the render tests draw, took most of the file's time.
      take = await server.call(
        "screenplay_record",
        { file: "demo.ts", draft: true, inlineImages: false },
        "demo",
      );
      await server.call("screenplay_stop", {});
      gate["code, in all"] = { ...server.tally };
      strays = server.strays();
    }, 240_000);
    afterAll(async () => {
      await server?.close();
      if (dir) stopSession(dir);
    });

    test("tools/list names the nine default tools", () => {
      assert.deepEqual(tools, [
        "screenplay_run",
        "screenplay_dry_run",
        "screenplay_record",
        "screenplay_preview_sheet",
        "screenplay_edits",
        "screenplay_frame",
        "screenplay_render",
        "screenplay_start",
        "screenplay_stop",
      ]);
    });

    test("the rehearsal runs every step, the slip included", () => {
      fits(schema, rehearsed);
      assert.equal(rehearsed.isError, false, rehearsed.text);
      assert.equal(rehearsed.images, 1);
      assert.equal(rehearsed.structured!.steps.length, 7);
      assert.match(
        rehearsed.text,
        /^returned \["Build 101 Passed Retry","Build 102 Passed Retry",/m,
      );
    });

    test("a script drops the slip from the journal and exports the rest", () => {
      fits(schema, exported);
      assert.equal(exported.isError, false, exported.text);
      assert.deepEqual(exported.structured!.output, ["2 recorded, Build 102 Failed Retry"]);
      assert.equal(exported.structured!.returned.file, join(realpath(dir), "demo.ts"));
      assert.deepEqual(
        [exported.structured!.returned.steps, exported.structured!.returned.verified],
        [2, true],
      );
      assert.equal(exported.images, 0);
      assert.ok(scenario, "the export wrote demo.ts");
      assert.match(scenario, /near: "Build 102"/);
      assert.doesNotMatch(scenario, /Build 104/);
    });

    test("the export dry-runs and records", () => {
      assert.equal(dry.isError, false, dry.text);
      assert.match(dry.text, /^✓ \d+ steps ran$/m);
      assert.equal(take.isError, undefined, take.text);
      assert.equal(dry.structured?.ok, true);
      assert.equal(take.structured?.ok, true);
      assert.equal(take.images, 0);
      assert.ok(take.structured?.resources.some((uri: string) => uri.endsWith("/steps.jpg")));
      assert.ok(server.progress.some((line) => line.startsWith("Step ")));
      assert.match(take.text, /"video": ".*\.mp4"/);
    });

    test("nothing but JSON-RPC reaches stdout", () => {
      assert.deepEqual(strays, []);
    });
  },
);

describe.skipIf(!hasChromium || !built)(
  "with --tools all, the same flow over the classic per-step tools",
  () => {
    let dir = "";
    let server: Server;
    let toolCount: number;
    const calls: Array<{ name: string; reply: Called }> = [];
    let scenario: string | undefined;
    beforeAll(async () => {
      dir = project();
      server = mcpServer(dir, { args: ["--tools", "all"], env: SESSION, built: true });
      await initialize(server);
      const { result } = await server.request("tools/list", {});
      toolCount = result!.tools!.length;
      /** The number of the Retry button in a row, as a model reads it off the view: the line after the row's. */
      const retryIn = (view: string, build: number) => {
        const lines = view.split("\n");
        const at = lines.findIndex((l) => new RegExp(`row "Build ${build} `).test(l));
        const retry = /^\s*(\d+) button "Retry"/.exec(lines[at + 1] ?? "");
        if (!retry) throw new Error(`No Retry button under Build ${build} in the view:\n${view}`);
        return retry[1];
      };
      const call = async (name: string, args: unknown) => {
        const reply = await server.call(name, args);
        calls.push({ name, reply });
        return reply;
      };
      await call("screenplay_do", { verb: "goto", target: `${base}/builds.html` });
      await call("screenplay_do", { verb: "click", target: "Settings" });
      await call("screenplay_do", { verb: "click", target: "Builds" });
      await call("screenplay_mark", { name: "start" });
      // The diff after a step lists only what changed; the numbers come from a fresh look.
      const view = await call("screenplay_look", {});
      await call("screenplay_do", { verb: "click", target: retryIn(view.text, 102) });
      await call("screenplay_do", { verb: "wait-for", target: "passed on retry" });
      await call("screenplay_do", { verb: "click", target: retryIn(view.text, 104) });
      const journal = await call("screenplay_journal", {});
      const slip = /^#(\d+)\s+\S+\s+.*Build 104/m.exec(journal.text);
      if (!slip) throw new Error(`No Build 104 entry in the journal:\n${journal.text}`);
      await call("screenplay_journal", { action: "drop", ids: [Number(slip[1])] });
      await call("screenplay_export", { file: "demo.ts" });
      if (existsSync(join(dir, "demo.ts"))) scenario = readFileSync(join(dir, "demo.ts"), "utf8");
      gate["classic, rehearsal"] = { ...server.tally };
      await call("screenplay_dry_run", { file: "demo.ts", fast: true });
      await call("screenplay_record", { file: "demo.ts", draft: true });
      await call("screenplay_stop", {});
      gate["classic, in all"] = { ...server.tally };
      console.log(`gate: ${JSON.stringify(gate)}`);
    }, 240_000);
    afterAll(async () => {
      await server?.close();
      if (dir) stopSession(dir);
    });

    test("lists fourteen tools, and every call in the flow succeeds", () => {
      assert.equal(toolCount, 14);
      for (const { name, reply } of calls)
        assert.notEqual(reply.isError, true, `${name}: ${reply.text}`);
    });

    test("the export leaves out the slip", () => {
      assert.ok(scenario, "the export wrote demo.ts");
      assert.doesNotMatch(scenario, /Build 104/);
    });
  },
);

describe.skipIf(!hasChromium || !built)(
  "over stdio, a failed step names its line, a misspelt name runs nothing, and state lasts until screenplay_stop",
  () => {
    let dir = "";
    let server: Server;
    let schema: Schema;
    let look: Called;
    let failed: Called;
    let refused: Called;
    let after: Called;
    let cleared: Called;
    let resumed: Called;
    let partial: Called;
    beforeAll(async () => {
      dir = project();
      server = mcpServer(dir, { env: SESSION, built: true });
      await initialize(server);
      const { result } = await server.request("tools/list", {});
      schema = result!.tools!.find((t) => t.name === "screenplay_run")!.outputSchema!;
      look = await server.call("screenplay_run", {});
      failed = await server.call("screenplay_run", {
        code: `await s.goto("${base}/builds.html");\nstate.seen = (await s.find("heading", "Builds"))!.name;\nawait s.click("Nothing like this");\nawait s.click("Settings");`,
        screenshot: false,
      });
      refused = await server.call("screenplay_run", {
        code: 'await s.click("Settings");\nawait s.clik("Builds");',
      });
      after = await server.call("screenplay_run", {
        code: "return [(await journal.entries()).length, state.seen];",
        screenshot: false,
      });
      await server.close();
      server = mcpServer(dir, { env: SESSION, built: true });
      await initialize(server);
      resumed = await server.call("screenplay_run", {
        code: "return state.seen;",
        inlineImages: false,
      });
      writeFileSync(
        join(dir, "fail.js"),
        `export default {
        config: { name:"partial", viewport:{width:320,height:180,deviceScaleFactor:1} },
        run: async (s) => {
          await s.goto("${base}/builds.html");
          await s.click('a[href="#settings"]');
          throw new Error("stop after click");
        }
      };`,
      );
      partial = await server.call("screenplay_record", { file: "fail.js", render: false });
      await server.call("screenplay_stop", {});
      cleared = await server.call("screenplay_run", { code: "return state;", screenshot: false });
      await server.call("screenplay_stop", {});
    }, 120_000);
    afterAll(async () => {
      await server?.close();
      if (dir) stopSession(dir);
    });

    test("a run with no code looks at the page", () => {
      fits(schema, look);
      assert.equal(look.images, 1);
      const { resources, ...report } = look.structured!;
      assert.ok(resources.some((uri: string) => uri.endsWith(".jpg")));
      assert.deepEqual(report, {
        ok: true,
        steps: [],
        output: [],
        view: { url: "about:blank", title: "" },
      });
    });

    test("a failed step names its line", () => {
      fits(schema, failed);
      assert.equal(failed.isError, true);
      assert.match(failed.text, /^✗ stopped at line 3: await s\.click\("Nothing like this"\);$/m);
      assert.deepEqual(
        failed.structured!.steps.map((st: { ok: boolean }) => st.ok),
        [true, false],
      );
      assert.equal(failed.structured!.error.line, 3);
      assert.match(
        failed.structured!.error.message,
        /^Nothing on the page matches "Nothing like this"\./,
      );
    });

    test("a misspelt name runs nothing", () => {
      fits(schema, refused);
      assert.equal(refused.isError, true);
      assert.equal(
        refused.text,
        '✗ line 2 uses s.clik, which s does not have: did you mean s.click?\n  await s.clik("Builds");\nNothing ran.',
      );
      fits(schema, after);
      // The refused script took no step, and the step that failed found nothing to journal.
      assert.deepEqual(after.structured!.returned, [1, "Builds"]);
    });

    test("a failed recording keeps the step, take and failure frame", () => {
      assert.equal(partial.isError, true, partial.text);
      assert.equal(partial.structured?.code, "StepError");
      assert.ok(partial.structured?.failedStep);
      assert.match(partial.structured?.logTail, /stop after click/);
      assert.ok(existsSync(join(partial.structured?.partialTakeDir, "manifest.json")));
      assert.equal(partial.images, 1, partial.text);
    });

    test("state lasts through a server restart until screenplay_stop", () => {
      assert.equal(resumed.structured?.returned, "Builds", resumed.text);
      assert.equal(resumed.images, 0);
      assert.ok(resumed.structured?.resources.some((uri: string) => uri.endsWith(".jpg")));
      assert.equal(after.structured!.returned[1], "Builds");
      fits(schema, cleared);
      assert.deepEqual(cleared.structured!.returned, {});
    });
  },
);
