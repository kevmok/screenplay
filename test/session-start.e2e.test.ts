import { afterAll, beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createReadStream, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { Effect } from "effect";
import { chromium } from "playwright";
import { callTool, TOOLS } from "../src/mcp.js";
import { CLI, dropProfile, sessionPort } from "./e2e.js";

const hasChromium = existsSync(chromium.executablePath());
// The session daemon runs the build, even from source.
const built = existsSync(resolve("dist/runner/session-daemon.js"));
const dir = mkdtempSync(join(tmpdir(), "screenplay-session-start-"));
// A session of its own, so the test never drives another one on this machine. The MCP tools run
// in this process, and read the port and the session file from its environment. The port is
// picked before the tests run.
const SESSION = { SCREENPLAY_SESSION_PORT: "", SCREENPLAY_SESSION_FILE: join(dir, "session.json") };

const viewport = { width: 640, height: 400, deviceScaleFactor: 1 };
const scenario = (name: string, body: string) => {
  writeFileSync(
    join(dir, name),
    `export default {\n  config: ${JSON.stringify({ name, viewport })},\n${body}};\n`,
  );
  return join(dir, name);
};
writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
/** Browser config and nothing else: there is no login. */
const look = scenario("look.js", "  run: async () => {},\n");
/** A login that throws, as one run without its password does. */
const login = scenario(
  "login.js",
  '  run: async () => {},\n  explore: { pages: [], setup: async () => { throw new Error("DEMO_PASSWORD is not set"); } },\n',
);
/** A take with the same browser config, so it can record in a tab of the session. */
const take = scenario(
  "take.js",
  "  run: async (s) => {\n    await s.goto(process.env.SCREENPLAY_TEST_URL);\n    await s.startRecording();\n    await s.wait(300);\n    await s.stopRecording();\n  },\n",
);
const threw = `explore.setup in ${relative(process.cwd(), login)} threw: DEMO_PASSWORD is not set`;

/** The CLI as an agent calls it, on this test's session. */
const cli = (...args: string[]) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((done) =>
    execFile(
      process.execPath,
      [...CLI, ...args],
      { env: { ...process.env, ...SESSION } },
      (error, stdout, stderr) =>
        done({
          code: typeof error?.code === "number" ? error.code : error ? 1 : 0,
          stdout,
          stderr,
        }),
    ),
  );

/** The fixture app over HTTP, as an app would be: a session only opens a full URL. */
let fixtures: Server;
let app = "";
beforeAll(async () => {
  SESSION.SCREENPLAY_SESSION_PORT = String(await sessionPort());
  Object.assign(process.env, SESSION);
  fixtures = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    createReadStream(resolve("test/fixtures/app.html")).pipe(res);
  });
  await new Promise<void>((done) => fixtures.listen(0, "127.0.0.1", done));
  const address = fixtures.address();
  app = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/app.html`;
  process.env.SCREENPLAY_TEST_URL = app;
});
afterAll(async () => {
  await new Promise<void>((done) => fixtures.close(() => done()));
  dropProfile(SESSION.SCREENPLAY_SESSION_PORT);
});

const cannotStart = !built || !hasChromium;
type Ran = Awaited<ReturnType<typeof cli>>;
/** Each describe starts a session and its browser, from the CLI or the MCP tools. */
const SESSION_MS = 120_000;
/** Each describe leaves no session behind for the next. */
const stopSession = async () => {
  await cli("session", "stop");
};

describe.skipIf(cannotStart)("a scenario with only browser config, through do and record", () => {
  let goto: Ran;
  let recorded: Ran;
  beforeAll(async () => {
    goto = await cli("do", "goto", app, "--scenario", look);
    // The take records in a tab of the session the goto started.
    recorded = await cli("record", take, "--no-render", "-o", join(dir, "take"));
  }, SESSION_MS);
  afterAll(stopSession);

  test("a scenario with only browser config starts the session with that config, and a take records in its tab", () => {
    assert.equal(goto.code, 0, goto.stderr);
    assert.doesNotMatch(goto.stderr, /failed/i);
    // The scenario's viewport, not the default 1920x1080.
    assert.match(goto.stdout, /\(the 640x400 page/);
    assert.equal(recorded.code, 0, recorded.stderr);
    assert.match(recorded.stderr, /Using a new tab of the session browser/);
    assert.doesNotMatch(recorded.stderr, /Not using the session browser/);
  });
});

describe.skipIf(cannotStart)("session start", () => {
  let started: Ran;
  let failed: Ran;
  beforeAll(async () => {
    started = await cli("session", "start", "--scenario", look, "--url", app);
    await stopSession();
    failed = await cli("session", "start", "--scenario", login, "--url", app);
  }, SESSION_MS);
  afterAll(stopSession);

  test("session start opens --url after a scenario with no login, and after a login that throws, which says what threw", () => {
    assert.equal(started.code, 0, started.stderr);
    const info = JSON.parse(started.stdout);
    assert.equal(info.status, "started");
    assert.equal(info.setupError, undefined);
    assert.equal(info.url, app);

    assert.equal(failed.code, 1, failed.stderr);
    const after = JSON.parse(failed.stdout);
    assert.equal(after.status, "started-but-login-failed");
    assert.equal(after.setupError, threw);
    assert.equal(after.url, app);
  });
});

const tool = (name: string) => TOOLS.find((t) => t.name === name)!;
const start = (args: object) =>
  Effect.runPromise(
    callTool(tool("screenplay_start"), args) as Effect.Effect<{
      content: { type: string; text?: string }[];
      isError?: boolean;
    }>,
  );

describe.skipIf(cannotStart)("screenplay_start", () => {
  let configOnly: Awaited<ReturnType<typeof start>>;
  let failed: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    configOnly = await start({ scenario: look, url: app });
    failed = await start({ scenario: login, url: app });
    await Effect.runPromise(callTool(tool("screenplay_stop"), {}) as Effect.Effect<unknown>);
  }, SESSION_MS);
  afterAll(stopSession);

  test("screenplay_start takes the same scenarios as the CLI", () => {
    const said = configOnly.content[0].text!;
    assert.ok(!configOnly.isError, said);
    assert.equal(said.split("\n")[0], `Session started with ${look}.`);
    assert.match(said, /app\.html\s+"Acme"/);
    assert.match(said, /\(the 640x400 page/);

    const text = failed.content[0].text!;
    assert.equal(failed.isError, true);
    assert.equal(
      text.split("\n")[0],
      `Session started with ${login}. Login setup FAILED: ${threw}.`,
    );
    assert.match(text, /app\.html\s+"Acme"/);
  });
});
