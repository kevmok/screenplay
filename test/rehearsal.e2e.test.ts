/**
 * Rehearsal scripts against a real session, through the built CLI: what a target finds, what the
 * journal keeps of it, and what the export writes. The session runs the build, so these test dist.
 */
import { afterAll, beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { createCanvas, Image } from "@napi-rs/canvas";
import { dropProfile, sessionPort } from "./e2e.js";

const cli = resolve("dist/cli.js");
const built =
  existsSync(cli) &&
  existsSync(resolve("dist/runner/session-daemon.js")) &&
  existsSync(resolve("dist/code-mode/worker.js"));
const hasChromium = existsSync(chromium.executablePath());
const dir = mkdtempSync(join(tmpdir(), "screenplay-rehearsal-"));
// A session of its own, so the test never drives another one, and its files in a folder of its own.
// The port is picked before the tests run.
const env: NodeJS.ProcessEnv = { ...process.env };

/** The fixtures over HTTP, as an app would be: a session only opens a full URL. */
let fixtures: Server;
let app = "";
beforeAll(async () => {
  env.SCREENPLAY_SESSION_PORT = String(await sessionPort());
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
  if (built)
    execFileSync(process.execPath, [cli, "session", "stop"], { cwd: dir, env, stdio: "ignore" });
  await new Promise<void>((done) => fixtures.close(() => done()));
  rmSync(dir, { recursive: true, force: true });
  dropProfile(env.SCREENPLAY_SESSION_PORT!);
});

/** `screenplay run -` with the script on stdin, from an empty journal. */
function run(code: string) {
  const child = spawn(process.execPath, [cli, "run", "-"], {
    cwd: dir,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  child.stdin.end(`await journal.clear();\n${code}`);
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done) =>
    child.on("exit", (exit) => done({ code: exit, stdout, stderr })),
  );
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
    worded = await run(
      'await s.type("project name", "acme");\nawait s.click("the create button");\nawait s.waitFor("Created acme");\nreturn (await journal.entries()).map((e) => e.code);',
    );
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
    assert.match(
      regexp.stdout,
      /^ {2}s\.click was called wrong: a RegExp name cannot be sent to the session\. .*s\.click\(await s\.find\("button", \/create\/i\)\)\./m,
    );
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
    assert.deepEqual(written, {
      file: join(realpathSync(dir), "overlay.ts"),
      setup: 0,
      steps: 5,
      verified: true,
    });
    const scenario = readFileSync(join(dir, "overlay.ts"), "utf8");
    assert.match(
      scenario,
      new RegExp(
        `await s\\.goto\\(${JSON.stringify(app).replace(/[.?]/g, "\\$&")}\\);\\n\\s+await s\\.ready\\(\\);`,
      ),
    );
    for (const line of [
      'await s.caption("Deploy in one click");',
      'await s.spotlight({ role: "button", name: "Deploy" });',
      "await s.wait(400);",
      "await s.spotlightOff();",
      "await s.caption(null);",
    ])
      assert.ok(scenario.includes(line), `${line}\n${scenario}`);
  });
});

/** `screenplay do <args>`, as an agent at a terminal sends it. */
function cliDo(...args: string[]) {
  try {
    return {
      code: 0,
      stdout: execFileSync(process.execPath, [cli, "do", ...args], {
        cwd: dir,
        env,
        encoding: "utf8",
      }),
    };
  } catch (e) {
    return {
      code: (e as { status: number }).status,
      stdout: String((e as { stdout?: string }).stdout),
    };
  }
}

describe.skipIf(!ready)("select, upload, dblclick and drag", () => {
  let viewed: Ran;
  let ran: Ran;
  let missing: Ran;
  const forms = () => app.replace("app.html", "forms.html");
  beforeAll(async () => {
    mkdirSync(join(dir, "files"), { recursive: true });
    for (const f of ["avatar.png", "a.txt", "b.txt"]) writeFileSync(join(dir, "files", f), f);
    viewed = await run(`await s.goto(${JSON.stringify(forms())});\nreturn (await s.look()).text;`);
    ran = await run(`await s.goto(${JSON.stringify(forms())});
await s.mark("start");
await s.select("plan", "Pro");
await s.waitFor("Plan pro");
await s.select({ role: "button", name: "Region" }, "Singapore");
await s.waitFor("Region Singapore");
await s.upload("upload avatar", "files/avatar.png");
await s.waitFor("Avatar avatar.png");
await s.upload("drop attachments", ["files/a.txt", "files/b.txt"]);
await s.waitFor("Attached a.txt, b.txt");
await s.upload("attach from script", "files/a.txt");
await s.waitFor("Chose a.txt");
await s.dblclick({ role: "heading", name: "Untitled" });
await s.waitFor("Editing the title");
await s.drag({ text: "Card", exact: true }, { role: "region", name: "Done" });
await s.waitFor("Moved the card to Done");
const codes = (await journal.entries()).filter((e) => e.lands === "record").map((e) => e.code);
const written = await journal.export("forms.ts");
return { codes, verified: written.verified };`);
    missing = await run(
      `await s.goto(${JSON.stringify(forms())});\nawait s.select("plan", "Enterprise");`,
    );
  }, SCRIPTS_MS);

  test("the view shows a select's value and option count, and what takes a file", () => {
    assert.equal(viewed.code, 0, viewed.stdout);
    const view = returned(viewed.stdout) as string;
    assert.match(view, /combobox "Plan" \[= "Free"\] \(3 options\)/);
    // A file input hidden behind its label is listed where the label is, by the label's name.
    assert.match(view, /button "Upload avatar" \(file upload\)/);
    assert.match(view, /button "Drop attachments here" \(file upload\)/);
    assert.match(view, /button "Region" \[collapsed\] \(opens listbox\)/);
  });

  test("each step works on the page, is journaled by role and name, and the export writes paths from the scenario's folder", () => {
    assert.equal(ran.code, 0, ran.stdout);
    const { codes, verified } = returned(ran.stdout) as { codes: string[]; verified: boolean };
    const files = join(realpathSync(dir), "files");
    assert.deepEqual(
      codes.filter((c) => !c.includes("waitFor")),
      [
        'await s.select({ role: "combobox", name: "Plan" }, "Pro");',
        'await s.select({ role: "button", name: "Region" }, "Singapore");',
        `await s.upload({ text: "Upload avatar" }, ${JSON.stringify(join(files, "avatar.png"))});`,
        `await s.upload({ role: "button", name: "Drop attachments here" }, [${JSON.stringify(join(files, "a.txt"))}, ${JSON.stringify(join(files, "b.txt"))}]);`,
        `await s.upload({ role: "button", name: "Attach from script" }, ${JSON.stringify(join(files, "a.txt"))});`,
        'await s.dblclick({ role: "heading", name: "Untitled" });',
        'await s.drag({ text: "Card", exact: true }, { role: "region", name: "Done" });',
      ],
    );
    // The export replayed each of them in a fresh tab.
    assert.equal(verified, true);
    const scenario = readFileSync(join(dir, "forms.ts"), "utf8");
    for (const line of [
      'await s.upload({ text: "Upload avatar" }, "./files/avatar.png");',
      'await s.upload({ role: "button", name: "Drop attachments here" }, ["./files/a.txt", "./files/b.txt"]);',
    ])
      assert.ok(scenario.includes(line), `${line}\n${scenario}`);
  });

  test("an option the select does not have fails at once, with the options it has", () => {
    assert.equal(missing.code, 1);
    assert.match(
      missing.stdout,
      /has no option "Enterprise"\. Its options: "Free", "Pro", "Team"\./,
    );
  });
});

describe.skipIf(!ready)("lapse and trim in a rehearsal", () => {
  let grouped: Ran;
  let dropped: Ran;
  let cli: {
    opened: ReturnType<typeof cliDo>;
    nested: ReturnType<typeof cliDo>;
    ended: ReturnType<typeof cliDo>;
    again: ReturnType<typeof cliDo>;
  };
  beforeAll(async () => {
    grouped = await run(`await s.goto(${JSON.stringify(app)});
await s.mark("start");
await s.lapse(8, async () => {
  await s.click("deploy");
  await s.waitFor("Deployed", { timeout: 5000 });
});
await s.trim(async () => {
  await s.type("project name", "acme-3");
});
await s.click("create project");
return journal.entries();`);
    // A run starts from an empty journal, so the drops go in the same script as the steps.
    dropped = await run(`await s.goto(${JSON.stringify(app)});
await s.mark("start");
await s.lapse(8, async () => {
  await s.click("deploy");
  await s.waitFor("Deployed", { timeout: 5000 });
});
await s.trim(async () => {
  await s.type("project name", "acme-4");
});
const entries = await journal.entries();
const id = (code: string) => entries.find((e) => e.code.includes(code))!.id;
await journal.drop(id("s.trim("));
await journal.drop(id("s.click("));
await journal.export("grouped.ts", { verify: false });
return journal.entries();`);
    const opened = cliDo("lapse", "8");
    const nested = cliDo("trim");
    // A step with something to show: one that changes nothing waits 3 s for a late effect.
    cliDo("type", "project name", "acme-5");
    const ended = cliDo("end");
    cli = { opened, nested, ended, again: cliDo("end") };
  }, SCRIPTS_MS);

  test("a script's s.lapse and s.trim journal their steps as a group", () => {
    assert.equal(grouped.code, 0, grouped.stdout);
    const entries = returned(grouped.stdout) as {
      id: number;
      code: string;
      lands: string;
      group?: number;
    }[];
    const lapse = entries.find((e) => e.code === "await s.lapse(8, async () => {")!;
    const trim = entries.find((e) => e.code === "await s.trim(async () => {")!;
    assert.deepEqual(
      entries.filter((e) => e.group === lapse.id).map((e) => e.code),
      [
        'await s.click({ role: "button", name: "Deploy" });',
        'await s.waitFor({ text: "Deployed", exact: false }, { timeout: 5000 });',
      ],
    );
    assert.deepEqual(
      entries.filter((e) => e.group === trim.id).map((e) => e.code),
      ['await s.type({ role: "textbox", name: "Project name" }, "acme-3");'],
    );
    // A step after the group is outside it.
    assert.equal(entries.at(-1)!.group, undefined);
    assert.match(
      grouped.stdout,
      /^✓ \}\); ends #\d+ await s\.lapse\(8, …\), with 2 steps inside$/m,
    );
  });

  test("dropping a group drops its steps; dropping a step inside keeps the wrapper around the rest", () => {
    assert.equal(dropped.code, 0, dropped.stdout);
    const entries = returned(dropped.stdout) as { code: string; lands: string }[];
    assert.deepEqual(
      entries
        .filter((e) => e.code.includes("acme-4") || e.code.startsWith("await s.trim"))
        .map((e) => e.lands),
      ["drop", "drop"],
    );
    const scenario = readFileSync(join(dir, "grouped.ts"), "utf8");
    assert.match(
      scenario,
      /await s\.lapse\(8, async \(\) => \{\n\s+await s\.waitFor\(\{ text: "Deployed", exact: false \}, \{ timeout: 5000 \}\);\n\s+\}\);/,
    );
    assert.ok(
      !scenario.includes("s.trim(") &&
        !scenario.includes("acme-4") &&
        !scenario.includes('name: "Deploy"'),
      scenario,
    );
  });

  test("screenplay do opens a group with lapse, refuses one inside it, and closes it with end", () => {
    assert.equal(cli.opened.code, 0, cli.opened.stdout);
    assert.match(cli.opened.stdout, /^✓ #\d+ await s\.lapse\(8, async \(\) => \{$/m);
    assert.equal(cli.nested.code, 1);
    assert.match(
      cli.nested.stdout,
      /is still open, and groups do not nest\. `screenplay do end` closes it\./,
    );
    assert.match(
      cli.ended.stdout,
      /^✓ \}\); ends #\d+ await s\.lapse\(8, …\), with 1 step inside$/m,
    );
    assert.equal(cli.again.code, 1);
    assert.match(cli.again.stdout, /No lapse or trim is open\./);
  });
});

describe.skipIf(!ready)("redaction and callouts", () => {
  let ran: Ran;
  /** Where the second row's text is, at the session's 1920x1080 page. */
  let row: { x: number; y: number; width: number; height: number };
  beforeAll(async () => {
    ran = await run(`await s.goto(${JSON.stringify(app)});
await s.mark("start");
await s.callout({ role: "button", name: "Deploy" }, "Ships it");
await s.calloutOff();
await s.redact("css=.list li");
return (await journal.entries()).filter((e) => e.lands === "record").map((e) => e.code);`);
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    await page.goto(app);
    row = (await page.locator(".list li").nth(1).boundingBox())!;
    await browser.close();
  }, SCRIPTS_MS);

  test("they are journaled as scenario lines, and the session's view hides what is redacted", () => {
    assert.equal(ran.code, 0, ran.stdout);
    assert.deepEqual(returned(ran.stdout), [
      'await s.callout({ role: "button", name: "Deploy" }, "Ships it");',
      "await s.calloutOff();",
      'await s.redact(".list li");',
    ]);
    const view = [...ran.stdout.matchAll(/view: (\S+\.jpg)/g)].at(-1)?.[1];
    assert.ok(view && existsSync(view), ran.stdout);
    const img = new Image();
    img.src = readFileSync(view);
    const k = img.width / 1920;
    const g = createCanvas(img.width, img.height).getContext("2d");
    g.drawImage(img, 0, 0);
    const px = g.getImageData(
      Math.round(row.x * k),
      Math.round((row.y + 10) * k),
      Math.round(90 * k),
      Math.round((row.height - 20) * k),
    ).data;
    let lo = 255,
      hi = 0;
    for (let i = 0; i < px.length; i += 4) {
      lo = Math.min(lo, px[i]);
      hi = Math.max(hi, px[i]);
    }
    // Black text on white reads 0 to 255; blurred, it is a grey smear.
    assert.ok(hi - lo < 110, `the row's text spans ${lo} to ${hi}`);
  });
});
