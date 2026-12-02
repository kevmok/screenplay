/**
 * Rehearsal scripts against a real session, through the built CLI: what a target finds, what the
 * journal keeps of it, and what the export writes. The session runs the build, so these test dist.
 */
import { afterAll, beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createReadStream, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";

const cli = resolve("dist/cli.js");
const built = existsSync(cli) && existsSync(resolve("dist/runner/session-daemon.js")) && existsSync(resolve("dist/code-mode/worker.js"));
const hasChromium = existsSync(chromium.executablePath());
const dir = mkdtempSync(join(tmpdir(), "screenplay-rehearsal-"));
// A session of its own, so the test never drives another one, and its files in a folder of its own.
const env = { ...process.env, SCREENPLAY_SESSION_PORT: String(9500 + (process.pid % 90)) };

/** The fixtures over HTTP, as an app would be: a session only opens a full URL. */
let fixtures: Server;
let app = "";
beforeAll(async () => {
  fixtures = createServer((req, res) => {
    const file = resolve("test/fixtures", `.${new URL(req.url ?? "/", "http://x").pathname}`);
    if (!existsSync(file)) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "text/html" });
    createReadStream(file).pipe(res);
  });
  await new Promise<void>((done) => fixtures.listen(0, "127.0.0.1", done));
  const address = fixtures.address();
  app = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/app.html`;
});

afterAll(async () => {
  if (built) execFileSync(process.execPath, [cli, "session", "stop"], { cwd: dir, env, stdio: "ignore" });
  await new Promise<void>((done) => fixtures.close(() => done()));
  rmSync(dir, { recursive: true, force: true });
});

/** `screenplay run -` with the script on stdin, from an empty journal. */
function run(code: string) {
  const child = spawn(process.execPath, [cli, "run", "-"], { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  child.stdin.end(`await journal.clear();\n${code}`);
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => child.on("exit", (exit) => done({ code: exit, stdout, stderr })));
}

/** What the script returned, from its `returned` line. */
const returned = (stdout: string) => {
  const line = /^returned (.*)$/m.exec(stdout);
  assert.ok(line, stdout);
  return JSON.parse(line[1]);
};

const ready = built && hasChromium;
type Ran = Awaited<ReturnType<typeof run>>;
/** Each run spawns the CLI, and the first starts the session and its browser. */
const SCRIPTS_MS = 120_000;

// The tests share one session and run in file order: each describe's hook runs its scripts just
// before its test, and the test asserts on what they printed.
describe.skipIf(!ready)("plain-word targets", () => {
  let missed: Ran;
  let after: Ran;
  let worded: Ran;
  beforeAll(async () => {
    // No "New project" button: the link "Projects" and the button "Create project" each lack a word of it.
    missed = await run(`await s.goto(${JSON.stringify(app)});\nawait s.click("new project");`);
    // Then on the page the miss left: where it is, and a type and a click in plain words.
    after = await run("return (await s.look()).url;");
    worded = await run('await s.type("project name", "acme");\nawait s.click("the create button");\nawait s.waitFor("Created acme");\nreturn (await journal.entries()).map((e) => e.code);');
  }, SCRIPTS_MS);

  test("plain words that match nothing well enough fail with the closest elements, and act on nothing", () => {
    assert.equal(missed.code, 1, missed.stderr);
    assert.match(missed.stdout, /^✗ stopped at line 3: await s\.click\("new project"\);$/m);
    assert.match(missed.stdout, /^✗ Nothing on the page matches "new project"\.\n {2}Closest:\n/m);
    assert.match(missed.stdout, /^ {4}link "Projects"$/m);
    assert.match(missed.stdout, /^ {4}button "Create project"$/m);
    assert.equal(returned(after.stdout), app, "the miss followed the Projects link");

    // A role word and an article are not part of the name.
    assert.equal(worded.code, 0, worded.stdout);
    assert.deepEqual(returned(worded.stdout), [
      'await s.type({ role: "textbox", name: "Project name" }, "acme");',
      'await s.click({ role: "button", name: "Create project" });',
      'await s.waitFor({ text: "Created acme", exact: false }, { timeout: 30000 });',
    ]);
  });
});

describe.skipIf(!ready)("scenario targets", () => {
  let ran: Ran;
  let regexp: Ran;
  beforeAll(async () => {
    ran = await run(`await s.goto(${JSON.stringify(app)});
await s.mark("start");
await s.zoom({ role: "button", name: "Create project" });
await s.zoomOut();
await s.type({ role: "textbox", name: "Project name" }, "acme-2");
await s.click({ text: "Create project" });
await s.waitFor({ text: "Created acme-2" }, { timeout: 5000 });
await s.spotlight({ role: "button", name: "deploy" });
await s.spotlightOff();
await s.caption("Created");
await s.caption(null);
return (await journal.entries()).filter((e) => e.lands === "record").map((e) => e.code);`);
    // A RegExp made in the script crosses to the main thread, and is refused there by name.
    regexp = await run('await s.click({ role: "button", name: /create/i });');
  }, SCRIPTS_MS);

  test("a scenario's { role, name } and { text } targets work in a script, and are journaled as written", () => {
    assert.equal(ran.code, 0, ran.stdout);
    assert.deepEqual(returned(ran.stdout), [
      'await s.zoom({ role: "button", name: "Create project" });',
      "await s.zoomOut();",
      'await s.type({ role: "textbox", name: "Project name" }, "acme-2");',
      'await s.click({ text: "Create project" });',
      'await s.waitFor({ text: "Created acme-2" }, { timeout: 5000 });',
      // A name in another case still finds the element, as it does in the recording.
      'await s.spotlight({ role: "button", name: "deploy" });',
      "await s.spotlightOff();",
      'await s.caption("Created");',
      "await s.caption(null);",
    ]);

    assert.equal(regexp.code, 1);
    assert.match(regexp.stdout, /^ {2}s\.click was called wrong: a RegExp name cannot be sent to the session\. .*s\.click\(await s\.find\("button", \/create\/i\)\)\./m);
  });
});

describe.skipIf(!ready)("an overlay-only take", () => {
  let ran: Ran;
  beforeAll(async () => {
    ran = await run(`await s.goto(${JSON.stringify(app)});
await s.mark("start");
await s.caption("Deploy in one click");
await s.spotlight("deploy");
await s.wait(400);
await s.spotlightOff();
await s.caption();
return journal.export("overlay.ts");`);
  }, SCRIPTS_MS);

  test("a take of only captions, a spotlight and waits exports, from the page it was drawn over", () => {
    assert.equal(ran.code, 0, ran.stdout);
    const { notes: _, ...written } = returned(ran.stdout);
    assert.deepEqual(written, { file: join(realpathSync(dir), "overlay.ts"), setup: 0, steps: 5, verified: true });
    const scenario = readFileSync(join(dir, "overlay.ts"), "utf8");
    assert.match(scenario, new RegExp(`await s\\.goto\\(${JSON.stringify(app).replace(/[.?]/g, "\\$&")}\\);\\n\\s+await s\\.ready\\(\\);`));
    for (const line of ['await s.caption("Deploy in one click");', 'await s.spotlight({ role: "button", name: "Deploy" });', "await s.wait(400);", "await s.spotlightOff();", "await s.caption(null);"])
      assert.ok(scenario.includes(line), `${line}\n${scenario}`);
  });
});
