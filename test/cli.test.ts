import { describe, test } from "vitest";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";

/**
 * The CLI from source, as an agent calls it. No session is found in the empty session file, and
 * `--scenario` names one that does not exist, so a `do` that parses fails there instead of
 * starting a browser.
 */
const env = { ...process.env, SCREENPLAY_SESSION_PORT: "9399", SCREENPLAY_SESSION_FILE: join(mkdtempSync(join(tmpdir(), "screenplay-cli-")), "session.json") };
const cli = (...args: string[]) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((done) =>
    execFile(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], { env }, (error, stdout, stderr) =>
      done({ code: typeof error?.code === "number" ? error.code : error ? 1 : 0, stdout, stderr }),
    ),
  );
const missing = ["--scenario", "test/fixtures/does-not-exist.ts"];

/** A usage mistake: what was wrong and where the usage is, on stderr. stdout, which callers parse, stays empty. */
const usage = async (args: string[], error: string, command: string) => {
  const r = await cli(...args);
  assert.deepEqual(r, { code: 1, stdout: "", stderr: `${error}\nRun \`${command} --help\` for usage.\n` });
};

describe.concurrent("the CLI's arguments", () => {
  test("an unknown flag is one line on stderr, then where to read the usage", () =>
    usage(["do", "click", "Retry", "--frobnicate", ...missing], "Unrecognized flag: --frobnicate in command screenplay do", "screenplay do"));

  test("a misspelt flag or command says what was meant on the same line", () =>
    Promise.all([
      usage(["do", "click", "--rol", "button", ...missing], "Unrecognized flag: --rol in command screenplay do. Did you mean --role?", "screenplay do"),
      usage(["recrod", "demo.ts"], 'Unknown subcommand "recrod" for "screenplay". Did you mean record?', "screenplay"),
      usage(["record"], "Missing required argument: scenario", "screenplay record"),
    ]));

  test("a numeric flag refuses a value that is not a number it takes, naming the flag and the value", () =>
    Promise.all([
      usage(["do", "wait-for", "Builds", "--timeout", "abc", ...missing], 'Invalid value for flag --timeout: "abc". Expected: a number of milliseconds, 0 or more', "screenplay do"),
      usage(["do", "click", "Retry", "--nth", "0", ...missing], 'Invalid value for flag --nth: "0". Expected: a whole number, 1 or more', "screenplay do"),
      usage(["do", "click", "Retry", "--nth", "2.5", ...missing], 'Invalid value for flag --nth: "2.5". Expected: a whole number, 1 or more', "screenplay do"),
      usage(["session", "start", "--port", "99999"], 'Invalid value for flag --port: "99999". Expected: a port number from 1 to 65535', "screenplay session start"),
      usage(["record", "demo.ts", "--viewport", "1920"], 'Invalid value for flag --viewport: "1920". Expected: a width and a height in pixels, e.g. 1920x1080', "screenplay record"),
      usage(["dry-run", "demo.ts", "--scale", "-1"], 'Invalid value for flag --scale: "-1". Expected: a number above 0', "screenplay dry-run"),
      usage(["login", "--url", "http://x", "--timeout", "0"], 'Invalid value for flag --timeout: "0". Expected: a number of seconds above 0', "screenplay login"),
    ]));

  test("a number that is fine gets past the parser", async () => {
    const r = await cli("do", "wait-for", "Builds", "--timeout", "5000", "--nth", "2", ...missing);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /does-not-exist\.ts/);
  });

  test("a switch never takes the next word as its value", async () => {
    // The 1 and the no are the target, so explore gets that far and asks for a base URL.
    const noBase = { code: 1, stdout: "", stderr: "Pass --base <url> when inventorying a URL directly, or use a scenario file.\n" };
    const runs = await Promise.all([cli("explore", "--list", "1"), cli("explore", "--list", "no"), cli("explore", "page", "--list=false")]);
    for (const r of runs) assert.deepEqual(r, noBase);
    await usage(["explore", "page", "--list=maybe"], 'Invalid value for flag --list: "maybe". Expected "true" | "yes" | "on" | "1" | "y" | "false" | "no" | "off" | "0" | "n"', "screenplay explore");
  });

  test("help asked for goes to stdout; a command that needs a subcommand prints its help on stderr and exits 1", async () => {
    const [asked, viaHelp, ...bare] = await Promise.all([cli("do", "--help"), cli("help", "do"), cli(), cli("session")]);
    assert.equal(asked.code, 0);
    assert.match(asked.stdout, /USAGE\n {2}screenplay do \[flags\] <verb> \[<args\.\.\.>\]/);
    // Switches read as they always have, without the `[=boolean]` of their optional value.
    assert.match(asked.stdout, /\n {2}--gone {13}wait-for: wait until it disappears\n/);
    assert.equal(asked.stderr, "");
    assert.deepEqual(viaHelp, asked);
    for (const r of bare) {
      assert.equal(r.code, 1);
      assert.equal(r.stdout, "");
      assert.match(r.stderr, /USAGE\n {2}screenplay (session )?<subcommand> \[flags\]/);
    }
  });

  test("explore takes the extra paths after one --path, or one per --path", async (t) => {
    if (!existsSync(chromium.executablePath())) return t.skip("Chromium is not installed");
    const base = pathToFileURL(resolve("test/fixtures")).href;
    const pages = async (...paths: string[]) => {
      const r = await cli("explore", "/builds.html", "--base", base, ...paths, "--no-session", "--no-html", "-o", mkdtempSync(join(tmpdir(), "screenplay-explore-")));
      assert.equal(r.code, 0, r.stderr);
      return (JSON.parse(r.stdout) as { pages: { url: string }[] }).pages.map((p) => p.url.slice(base.length));
    };
    const visited = ["/builds.html", "/app.html", "/builds.html#settings"];
    const [spaced, repeated] = await Promise.all([pages("--path", "/app.html", "/builds.html#settings"), pages("--path", "/app.html", "--path", "/builds.html#settings")]);
    assert.deepEqual(spaced, visited);
    assert.deepEqual(repeated, visited);
  });
});
