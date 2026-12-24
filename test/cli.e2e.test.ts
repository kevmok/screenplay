import { beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { CLI } from "./e2e.js";
import { manifest } from "./helpers.js";

/**
 * The CLI as an agent calls it. No session is found in the empty session file, and
 * `--scenario` names one that does not exist, so a `do` that parses fails there instead of
 * starting a browser.
 */
const env = {
  ...process.env,
  SCREENPLAY_SESSION_PORT: "9399",
  SCREENPLAY_SESSION_FILE: join(mkdtempSync(join(tmpdir(), "screenplay-cli-")), "session.json"),
};
type Run = { code: number; stdout: string; stderr: string };
const cli = (...args: string[]) =>
  new Promise<Run>((done) =>
    execFile(process.execPath, [...CLI, ...args], { env }, (error, stdout, stderr) =>
      done({ code: typeof error?.code === "number" ? error.code : error ? 1 : 0, stdout, stderr }),
    ),
  );
const missing = ["--scenario", "test/fixtures/does-not-exist.ts"];

/** Every run at once: each starts a Node process and loads the CLI, which is the slow part. */
const runAll = async <K extends string>(runs: Record<K, string[]>): Promise<Record<K, Run>> =>
  Object.fromEntries(
    await Promise.all(
      Object.entries<string[]>(runs).map(async ([name, args]) => [name, await cli(...args)]),
    ),
  ) as Record<K, Run>;

/** A usage mistake: what was wrong and where the usage is, on stderr. stdout, which callers parse, stays empty. */
const usage = (r: Run, error: string, command: string) =>
  assert.deepEqual(r, {
    code: 1,
    stdout: "",
    stderr: `${error}\nRun \`${command} --help\` for usage.\n`,
  });

describe("the CLI's arguments", () => {
  let r: Record<string, Run>;
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "screenplay-cli-zoom-"));
    const take = manifest([
      { type: "caption", t: 0, text: "Search" },
      { type: "mousedown", t: 1000, x: 650, y: 400, button: "left" },
    ]);
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(take));
    writeFileSync(
      join(dir, "layout.jsonl"),
      [
        JSON.stringify({ layout: 1, viewport: take.viewport }),
        JSON.stringify({
          t: 0,
          why: "start",
          gone: [],
          set: [["textbox", "Search", 1, 200, 350, 1536, 100]],
        }),
      ].join("\n"),
    );
    r = await runAll({
      // Subtitle output exercises the real render plan without an encoder or captured pixels.
      autoZoom: ["render", "--auto-zoom", dir, "-o", join(dir, "out.vtt")],
      unknownFlag: ["do", "click", "Retry", "--frobnicate", ...missing],
      misspeltFlag: ["do", "click", "--rol", "button", ...missing],
      misspeltCommand: ["recrod", "demo.ts"],
      noScenario: ["record"],
      timeoutWord: ["do", "wait-for", "Builds", "--timeout", "abc", ...missing],
      nthZero: ["do", "click", "Retry", "--nth", "0", ...missing],
      doctor: ["doctor", "--chromium", "/nonexistent/chromium"],
      encoderUnknown: ["render", "test/fixtures", "--encoder", "nvenc"],
      nthFraction: ["do", "click", "Retry", "--nth", "2.5", ...missing],
      portTooHigh: ["session", "start", "--port", "99999"],
      viewportWidthOnly: ["record", "demo.ts", "--viewport", "1920"],
      scaleNegative: ["dry-run", "demo.ts", "--scale", "-1"],
      loginTimeoutZero: ["login", "--url", "http://x", "--timeout", "0"],
      fineNumbers: ["do", "wait-for", "Builds", "--timeout", "5000", "--nth", "2", ...missing],
      listOne: ["explore", "--list", "1"],
      listNo: ["explore", "--list", "no"],
      listFalse: ["explore", "page", "--list=false"],
      listMaybe: ["explore", "page", "--list=maybe"],
      asked: ["do", "--help"],
      viaHelp: ["help", "do"],
      bare: [],
      bareSession: ["session"],
      draftWithPreset: [
        "record",
        "--auto-zoom",
        "test/fixtures/endless-take.ts",
        "--draft",
        "--preset",
        "readme",
        "--no-session",
      ],
    });
    return () => rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  test("render --auto-zoom reads the layout and reports the fitted zoom", () => {
    assert.equal(r.autoZoom.code, 0, r.autoZoom.stderr);
    const { zooms } = JSON.parse(r.autoZoom.stdout);
    assert.equal(zooms[0].kind, "auto");
    assert.equal(zooms[0].scale, 1.2);
  });

  test("record accepts --auto-zoom and refuses a draft with a preset before recording", () => {
    assert.equal(r.draftWithPreset.code, 1);
    assert.equal(r.draftWithPreset.stdout, "");
    assert.match(r.draftWithPreset.stderr, /A draft is one file, so --draft takes no --preset/);
    assert.doesNotMatch(r.draftWithPreset.stderr, /Launching Chromium/);
  });

  test("an unknown flag is one line on stderr, then where to read the usage", () =>
    usage(
      r.unknownFlag,
      "Unrecognized flag: --frobnicate in command screenplay do",
      "screenplay do",
    ));

  test("a misspelt flag or command says what was meant on the same line", () => {
    usage(
      r.misspeltFlag,
      "Unrecognized flag: --rol in command screenplay do. Did you mean --role?",
      "screenplay do",
    );
    usage(
      r.misspeltCommand,
      'Unknown subcommand "recrod" for "screenplay". Did you mean record?',
      "screenplay",
    );
    usage(r.noScenario, "Missing required argument: scenario", "screenplay record");
  });

  test("doctor reports the GPU renderer, and a machine without one is no failure", () => {
    assert.equal(r.doctor.code, 0, r.doctor.stderr);
    const { gpu } = JSON.parse(r.doctor.stdout);
    assert.equal(typeof gpu.available, "boolean");
    assert.match(gpu.defaultRenderer, /^(blood|skia)$/);
    if (gpu.available) assert.ok(gpu.path && gpu.source);
    else assert.ok(gpu.reason);
  });

  test("--encoder refuses a name it does not know, listing the ones it takes", () =>
    usage(
      r.encoderUnknown,
      'Invalid value for flag --encoder: "nvenc". Expected: "auto" | "videotoolbox" | "x264"',
      "screenplay render",
    ));

  test("a numeric flag refuses a value that is not a number it takes, naming the flag and the value", () => {
    usage(
      r.timeoutWord,
      'Invalid value for flag --timeout: "abc". Expected: a number of milliseconds, 0 or more',
      "screenplay do",
    );
    usage(
      r.nthZero,
      'Invalid value for flag --nth: "0". Expected: a whole number, 1 or more',
      "screenplay do",
    );
    usage(
      r.nthFraction,
      'Invalid value for flag --nth: "2.5". Expected: a whole number, 1 or more',
      "screenplay do",
    );
    usage(
      r.portTooHigh,
      'Invalid value for flag --port: "99999". Expected: a port number from 1 to 65535',
      "screenplay session start",
    );
    usage(
      r.viewportWidthOnly,
      'Invalid value for flag --viewport: "1920". Expected: a width and a height in pixels, e.g. 1920x1080, or phone or tablet',
      "screenplay record",
    );
    usage(
      r.scaleNegative,
      'Invalid value for flag --scale: "-1". Expected: a number above 0',
      "screenplay dry-run",
    );
    usage(
      r.loginTimeoutZero,
      'Invalid value for flag --timeout: "0". Expected: a number of seconds above 0',
      "screenplay login",
    );
  });

  test("a number that is fine gets past the parser", () => {
    assert.equal(r.fineNumbers.code, 1);
    assert.equal(r.fineNumbers.stdout, "");
    assert.match(r.fineNumbers.stderr, /does-not-exist\.ts/);
  });

  test("a switch never takes the next word as its value", () => {
    // The 1 and the no are the target, so explore gets that far and asks for a base URL.
    const noBase = {
      code: 1,
      stdout: "",
      stderr:
        "Pass --base <url> when inventorying a URL directly, or use a scenario file. `screenplay explore auto` inventories the session's page, or an app session's window, as it is.\n",
    };
    for (const run of [r.listOne, r.listNo, r.listFalse]) assert.deepEqual(run, noBase);
    usage(
      r.listMaybe,
      'Invalid value for flag --list: "maybe". Expected "true" | "yes" | "on" | "1" | "y" | "false" | "no" | "off" | "0" | "n"',
      "screenplay explore",
    );
  });

  test("help asked for goes to stdout; a command that needs a subcommand prints its help on stderr and exits 1", () => {
    const { asked, viaHelp } = r;
    assert.equal(asked.code, 0);
    assert.match(asked.stdout, /USAGE\n {2}screenplay do \[flags\] <verb> \[<args\.\.\.>\]/);
    // Switches read as they always have, without the `[=boolean]` of their optional value.
    assert.match(asked.stdout, /\n {2}--gone {13}wait-for: wait until it disappears\n/);
    assert.equal(asked.stderr, "");
    assert.deepEqual(viaHelp, asked);
    for (const bare of [r.bare, r.bareSession]) {
      assert.equal(bare.code, 1);
      assert.equal(bare.stdout, "");
      assert.match(bare.stderr, /USAGE\n {2}screenplay (session )?<subcommand> \[flags\]/);
    }
  });
});

describe("the CLI's explore", () => {
  const chromiumInstalled = existsSync(chromium.executablePath());
  const base = pathToFileURL(resolve("test/fixtures")).href;
  const explore = (...paths: string[]) => [
    "explore",
    "/builds.html",
    "--base",
    base,
    ...paths,
    "--no-session",
    "--no-html",
    "-o",
    mkdtempSync(join(tmpdir(), "screenplay-explore-")),
  ];
  let r: Record<"spaced" | "repeated", Run>;
  beforeAll(async () => {
    if (!chromiumInstalled) return;
    r = await runAll({
      spaced: explore("--path", "/app.html", "/builds.html#settings"),
      repeated: explore("--path", "/app.html", "--path", "/builds.html#settings"),
    });
  }, 60_000);

  test("explore takes the extra paths after one --path, or one per --path", (t) => {
    if (!chromiumInstalled) return t.skip("Chromium is not installed");
    const pages = (run: Run) => {
      assert.equal(run.code, 0, run.stderr);
      return (JSON.parse(run.stdout) as { pages: { url: string }[] }).pages.map((p) =>
        p.url.slice(base.length),
      );
    };
    const visited = ["/builds.html", "/app.html", "/builds.html#settings"];
    assert.deepEqual(pages(r.spaced), visited);
    assert.deepEqual(pages(r.repeated), visited);
  });
});
