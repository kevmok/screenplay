import { test } from "vitest";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiInterface, buildApi, requestFor, VERBS } from "../src/code-mode/api.js";

/**
 * For every verb, calls the interface allows and calls it does not. The same calls go through
 * TypeScript against the generated interface and through the runtime check, and both must agree.
 */
const CALLS: Record<string, { good: string[]; bad: string[] }> = {
  goto: { good: ['"https://acme.dev"'], bad: ["", "1"] },
  click: { good: ['"new project"', "12", '"Delete", { nth: 2, role: "button" }'], bad: ["", "true", '"x", { nth: "2" }'] },
  type: { good: ['"name", "acme"', '5, "acme"', 'null, "acme"'], bad: ['"name"', '"name", 5'] },
  press: { good: ['"Enter"'], bad: ["13"] },
  hover: { good: ['"Projects"'], bad: [""] },
  scroll: { good: ["600", "-300"], bad: ['"600"'] },
  scrollTo: { good: ["14", '"Pricing"'], bad: ["{}"] },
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
};

test("the s interface lists exactly the methods s has", () => {
  const declared = [...apiInterface().matchAll(/^ {2}(\w+)\(/gm)].map((m) => m[1]);
  const implemented = Object.keys(buildApi(async () => ""));
  assert.deepEqual(declared, implemented);
  assert.deepEqual(Object.keys(CALLS).sort(), [...implemented].sort());
  // The plan's verbs, and nothing an agent would look for is missing.
  for (const verb of ["goto", "click", "type", "press", "hover", "scroll", "scrollTo", "waitFor", "waitUrl", "wait", "zoom", "zoomOut", "spotlight", "spotlightOff", "caption", "sound", "mark", "look"])
    assert.ok(implemented.includes(verb), verb);
});

test("each step is a verb the daemon knows", () => {
  // The verbs `screenplay do` passes through, as the daemon's buildStep switches on them.
  const daemon = readFileSync("src/runner/session-daemon.ts", "utf8");
  const build = daemon.slice(daemon.indexOf("async function buildStep"), daemon.indexOf("async function doCommand"));
  const known = new Set([...build.matchAll(/case "([\w-]+)":/g)].map((m) => m[1]));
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
  const dir = mkdtempSync(join(tmpdir(), "screenplay-api-"));
  try {
    writeFileSync(join(dir, "s.d.ts"), apiInterface());
    writeFileSync(join(dir, "calls.ts"), [...good, ...bad].join("\n"));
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
