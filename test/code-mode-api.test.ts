import { test } from "vitest";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiInterface, JOURNAL, nearest, requestFor, VERBS } from "../src/code-mode/api.js";
import { DO_VERBS } from "../src/protocol.js";

/** Elements the daemon really sent, which the interface's PageElement must describe field for field. */
const REAL_ELEMENTS = (JSON.parse(readFileSync("test/fixtures/look-reply.json", "utf8")) as { page: { elements: unknown[] } }).page.elements;

/**
 * For every verb, calls the interface allows and calls it does not. The same calls go through
 * TypeScript against the generated interface and through the runtime check, and both must agree.
 */
const EL = '{ number: 4, role: "row", name: "Build 102 Failed", region: "main", box: { x: 40, y: 200, width: 600, height: 48 }, disabled: false }';

const CALLS: Record<string, { good: string[]; bad: string[] }> = {
  goto: { good: ['"https://acme.dev"'], bad: ["", "1"] },
  click: { good: ['"new project"', "12", '"Delete", { nth: 2, role: "button" }', EL], bad: ["", "true", '"x", { nth: "2" }', '{ role: "row", name: "x" }'] },
  type: { good: ['"name", "acme"', '5, "acme"', 'null, "acme"', `${EL}, "acme"`], bad: ['"name"', '"name", 5'] },
  press: { good: ['"Enter"'], bad: ["13"] },
  hover: { good: ['"Projects"'], bad: [""] },
  scroll: { good: ["600", "-300"], bad: ['"600"'] },
  scrollTo: { good: ["14", '"Pricing"', EL], bad: ["{}"] },
  waitFor: { good: ['"Deployed"', '"Saving", { gone: true, timeout: 5000 }'], bad: ["3", '"x", { gone: "yes" }'] },
  waitUrl: { good: ['"/dashboard"', '"/done", { timeout: 1000 }'], bad: ["/x/"] },
  wait: { good: ["800"], bad: ['"800"'] },
  zoom: { good: ['"chart"'], bad: [""] },
  zoomOut: { good: [""], bad: ["1"] },
  spotlight: { good: ["7"], bad: ["null"] },
  spotlightOff: { good: [""], bad: ['"x"'] },
  caption: { good: ['"Deploys in seconds"', ""], bad: ["1"] },
  sound: { good: ['"click.wav"'], bad: [""] },
  mark: { good: ['"start"'], bad: [""] },
  look: { good: ["", '{ filter: "save", all: true }'], bad: ['"save"'] },
  find: { good: ['"button", "retry"', '"row", /failed/i', `"button", "Retry", { within: ${EL} }`, '"link", "docs", { region: /nav/ }'], bad: ['"button"', '"button", 3', '"row", "x", { within: 3 }'] },
  findAll: { good: ['"tab"', '"row", /failed/i', '"button", undefined, { region: "main" }'], bad: ["", '"row", "x", { region: 1 }'] },
};

/** The same, for journal. */
const JOURNAL_CALLS: Record<string, { good: string[]; bad: string[] }> = {
  entries: { good: [""], bad: ["1"] },
  drop: { good: ["3", "[3, 4]"], bad: ["", '"3"', "[1.5]"] },
  keep: { good: ["[1]"], bad: ['["1"]'] },
  setup: { good: ["2"], bad: ["null"] },
  clear: { good: [""], bad: ["[1]"] },
  export: { good: ["", '"demo.ts"', '"demo.ts", { name: "demo", verify: false, from: "login.ts", force: true }'], bad: ["3", '"demo.ts", { verify: "no" }'] },
};

test("the journal interface lists exactly the methods journal has, and a misspelt name finds the one it meant", () => {
  const j = /^interface Journal \{\n([\s\S]*?)^\}/m.exec(apiInterface())![1];
  assert.deepEqual([...j.matchAll(/^ {2}(\w+)\(/gm)].map((m) => m[1]), JOURNAL.map((v) => v.name));
  assert.deepEqual(Object.keys(JOURNAL_CALLS).sort(), JOURNAL.map((v) => v.name).sort());
  assert.equal(nearest("s", "clik"), "click");
  assert.equal(nearest("s", "wait_for"), "waitFor");
  assert.equal(nearest("s", "scroll-to"), "scrollTo");
  assert.equal(nearest("journal", "entires"), "entries");
  assert.equal(nearest("s", "frobnicate"), undefined);
});

test("the s interface lists exactly the methods s has", () => {
  const s = /^interface S \{\n([\s\S]*?)^\}/m.exec(apiInterface())![1];
  const declared = [...s.matchAll(/^ {2}(\w+)\(/gm)].map((m) => m[1]);
  // The script's thread makes one method of s per verb (test/code-mode.test.ts runs Object.keys(s)).
  const implemented = VERBS.map((v) => v.name);
  assert.deepEqual(declared, implemented);
  assert.deepEqual(Object.keys(CALLS).sort(), [...implemented].sort());
  // The plan's verbs, and nothing an agent would look for is missing.
  for (const verb of ["goto", "click", "type", "press", "hover", "scroll", "scrollTo", "waitFor", "waitUrl", "wait", "zoom", "zoomOut", "spotlight", "spotlightOff", "caption", "sound", "mark", "look"])
    assert.ok(implemented.includes(verb), verb);
});

test("each step is a verb the daemon knows", () => {
  // The verbs `screenplay do` passes through. The daemon's buildStep has a case for each, or it does not compile.
  const known = new Set<string>(DO_VERBS);
  for (const verb of VERBS) {
    const sample = CALLS[verb.name].good[0];
    const args = sample ? (Function(`return [${sample}]`)() as unknown[]) : [];
    const checked = requestFor(verb, args);
    assert.ok("request" in checked, `${verb.name}: ${"error" in checked ? checked.error : ""}`);
    if (checked.request.path === "/do") assert.ok(known.has(String(checked.request.body.verb)), `daemon has no ${checked.request.body.verb}`);
  }
});

test("TypeScript and the runtime check accept and refuse the same calls", () => {
  const good: string[] = [];
  const bad: string[] = [];
  for (const verb of VERBS) {
    for (const args of CALLS[verb.name].good) {
      const checked = requestFor(verb, Function(`return [${args}]`)() as unknown[]);
      assert.ok("request" in checked, `s.${verb.name}(${args}) should be accepted: ${"error" in checked ? checked.error : ""}`);
      good.push(`void s.${verb.name}(${args});`);
    }
    for (const args of CALLS[verb.name].bad) {
      const checked = requestFor(verb, args ? (Function(`return [${args}]`)() as unknown[]) : []);
      assert.ok("error" in checked, `s.${verb.name}(${args}) should be refused`);
      bad.push(`// @ts-expect-error\nvoid s.${verb.name}(${args});`);
    }
  }
  for (const verb of JOURNAL) {
    for (const args of JOURNAL_CALLS[verb.name].good) {
      const checked = requestFor(verb, args ? (Function(`return [${args}]`)() as unknown[]) : []);
      assert.ok("request" in checked, `journal.${verb.name}(${args}) should be accepted: ${"error" in checked ? checked.error : ""}`);
      good.push(`void journal.${verb.name}(${args});`);
    }
    for (const args of JOURNAL_CALLS[verb.name].bad) {
      const checked = requestFor(verb, args ? (Function(`return [${args}]`)() as unknown[]) : []);
      assert.ok("error" in checked, `journal.${verb.name}(${args}) should be refused`);
      // A whole number is a type TypeScript has no word for; the runtime check is stricter there.
      if (args !== "[1.5]") bad.push(`// @ts-expect-error\nvoid journal.${verb.name}(${args});`);
    }
  }
  good.push("state.anything = 1;", "state = {};");
  const dir = mkdtempSync(join(tmpdir(), "screenplay-api-"));
  try {
    writeFileSync(join(dir, "s.d.ts"), apiInterface());
    // An object literal with a field the interface lacks does not compile, so neither can drift.
    const real = `const real: PageElement[] = ${JSON.stringify(REAL_ELEMENTS)};\nvoid s.click(real[0]);`;
    writeFileSync(join(dir, "calls.ts"), [...good, ...bad, real].join("\n"));
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: "ES2022", lib: ["ES2022"], types: [] }, files: ["s.d.ts", "calls.ts"] }));
    try {
      execFileSync(process.execPath, [join("node_modules", "typescript", "bin", "tsc"), "-p", dir], { encoding: "utf8" });
    } catch (e) {
      assert.fail(`The generated interface does not match the calls: ${(e as { stdout?: string }).stdout}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
