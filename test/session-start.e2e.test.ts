import { afterAll, afterEach, beforeAll, test } from "vitest";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createReadStream, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { Effect } from "effect";
import { chromium } from "playwright";
import { callTool, TOOLS } from "../src/mcp.js";

const hasChromium = existsSync(chromium.executablePath());
// The session daemon runs the build, even from source.
const built = existsSync(resolve("dist/runner/session-daemon.js"));
const dir = mkdtempSync(join(tmpdir(), "screenplay-session-start-"));
// A session of its own, so the test never drives another one on this machine. The MCP tools run
// in this process, and read the port and the session file from its environment.
const SESSION = { SCREENPLAY_SESSION_PORT: "9432", SCREENPLAY_SESSION_FILE: join(dir, "session.json") };
Object.assign(process.env, SESSION);

const viewport = { width: 640, height: 400, deviceScaleFactor: 1 };
const scenario = (name: string, body: string) => {
  writeFileSync(join(dir, name), `export default {\n  config: ${JSON.stringify({ name, viewport })},\n${body}};\n`);
  return join(dir, name);
};
writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
/** Browser config and nothing else: there is no login. */
const look = scenario("look.js", "  run: async () => {},\n");
/** A login that throws, as one run without its password does. */
const login = scenario("login.js", '  run: async () => {},\n  explore: { pages: [], setup: async () => { throw new Error("DEMO_PASSWORD is not set"); } },\n');
/** A take with the same browser config, so it can record in a tab of the session. */
const take = scenario("take.js", "  run: async (s) => {\n    await s.goto(process.env.SCREENPLAY_TEST_URL);\n    await s.startRecording();\n    await s.wait(300);\n    await s.stopRecording();\n  },\n");
const threw = `explore.setup in ${relative(process.cwd(), login)} threw: DEMO_PASSWORD is not set`;

/** The CLI from source, as an agent calls it, on this test's session. */
const cli = (...args: string[]) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((done) =>
    execFile(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], { env: { ...process.env, ...SESSION } }, (error, stdout, stderr) =>
      done({ code: typeof error?.code === "number" ? error.code : error ? 1 : 0, stdout, stderr }),
    ),
  );

/** The fixture app over HTTP, as an app would be: a session only opens a full URL. */
let fixtures: Server;
let app = "";
beforeAll(async () => {
  fixtures = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    createReadStream(resolve("test/fixtures/app.html")).pipe(res);
  });
  await new Promise<void>((done) => fixtures.listen(0, "127.0.0.1", done));
  const address = fixtures.address();
  app = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/app.html`;
  process.env.SCREENPLAY_TEST_URL = app;
});
afterAll(() => new Promise<void>((done) => fixtures.close(() => done())));

afterEach(async () => {
  if (built) await cli("session", "stop");
});

const cannotStart = !built || !hasChromium;

test.skipIf(cannotStart)("a scenario with only browser config starts the session with that config, and a take records in its tab", async () => {
  const goto = await cli("do", "goto", app, "--scenario", look);
  assert.equal(goto.code, 0, goto.stderr);
  assert.doesNotMatch(goto.stderr, /failed/i);
  // The scenario's viewport, not the default 1920x1080.
  assert.match(goto.stdout, /\(the 640x400 page/);
  const recorded = await cli("record", take, "--no-render", "-o", join(dir, "take"));
  assert.equal(recorded.code, 0, recorded.stderr);
  assert.match(recorded.stderr, /Using a new tab of the session browser/);
  assert.doesNotMatch(recorded.stderr, /Not using the session browser/);
});

test.skipIf(cannotStart)("session start opens --url after a scenario with no login, and after a login that throws, which says what threw", async () => {
  const started = await cli("session", "start", "--scenario", look, "--url", app);
  assert.equal(started.code, 0, started.stderr);
  const info = JSON.parse(started.stdout);
  assert.equal(info.status, "started");
  assert.equal(info.setupError, undefined);
  assert.equal(info.url, app);
  await cli("session", "stop");

  const failed = await cli("session", "start", "--scenario", login, "--url", app);
  assert.equal(failed.code, 1, failed.stderr);
  const after = JSON.parse(failed.stdout);
  assert.equal(after.status, "started-but-login-failed");
  assert.equal(after.setupError, threw);
  assert.equal(after.url, app);
});

const tool = (name: string) => TOOLS.find((t) => t.name === name)!;
const start = (args: object) =>
  Effect.runPromise(callTool(tool("screenplay_start"), args) as Effect.Effect<{ content: { type: string; text?: string }[]; isError?: boolean }>);

test.skipIf(cannotStart)("screenplay_start takes the same scenarios as the CLI", async () => {
  const configOnly = await start({ scenario: look, url: app });
  const said = configOnly.content[0].text!;
  assert.ok(!configOnly.isError, said);
  assert.equal(said.split("\n")[0], `Session started with ${look}.`);
  assert.match(said, /app\.html\s+"Acme"/);
  assert.match(said, /\(the 640x400 page/);

  const failed = await start({ scenario: login, url: app });
  const text = failed.content[0].text!;
  assert.equal(failed.isError, true);
  assert.equal(text.split("\n")[0], `Session started with ${login}. Login setup FAILED: ${threw}.`);
  assert.match(text, /app\.html\s+"Acme"/);
  await Effect.runPromise(callTool(tool("screenplay_stop"), {}) as Effect.Effect<unknown>);
});
