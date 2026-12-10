import { beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiInterface, JOURNAL, nearest, requestFor, VERBS } from "../src/code-mode/api.js";
import { DO_VERBS } from "../src/protocol.js";

/** Elements the daemon really sent, which the interface's PageElement must describe field for field. */
const REAL_ELEMENTS = (
  JSON.parse(readFileSync("test/fixtures/look-reply.json", "utf8")) as {
    page: { elements: unknown[] };
  }
).page.elements;

/**
 * For every verb, calls the interface allows and calls it does not. The same calls go through
 * TypeScript against the generated interface and through the runtime check, and both must agree.
 */
const EL =
  '{ number: 4, role: "row", name: "Build 102 Failed", region: "main", box: { x: 40, y: 200, width: 600, height: 48 }, disabled: false }';

const CALLS: Record<string, { good: string[]; bad: string[] }> = {
  goto: { good: ['"https://acme.dev"'], bad: ["", "1"] },
  click: {
    good: [
      '"new project"',
      "12",
      '"Delete", { nth: 2, role: "button" }',
      EL,
      '{ role: "row", name: "x" }',
      '{ role: "button", name: "Delete", nth: 2, near: "acme", exact: true }',
      '{ text: "Deployed" }',
      '{ id: "increment" }',
    ],
    bad: [
      "",
      "true",
      '"x", { nth: "2" }',
      '{ role: "row" }',
      '{ role: "row", name: /x/ }',
      "{ text: /Deployed/i }",
      '{ role: "button", name: "Save", within: "#settings" }',
      '{ role: "button", name: "Delete" }, { nth: 2 }',
      '{ role: "button", name: "Delete", nth: 0 }',
    ],
  },
  type: {
    good: [
      '"name", "acme"',
      '5, "acme"',
      'null, "acme"',
      `${EL}, "acme"`,
      '{ role: "textbox", name: "Project name" }, "acme"',
    ],
    bad: ['"name"', '"name", 5'],
  },
  press: { good: ['"Enter"'], bad: ["13"] },
  hover: { good: ['"Projects"', '{ text: "Projects", exact: true }'], bad: [""] },
  scroll: { good: ["600", "-300"], bad: ['"600"'] },
  scrollTo: { good: ["14", '"Pricing"', EL, '{ role: "heading", name: "Pricing" }'], bad: ["{}"] },
  waitFor: {
    good: [
      '"Deployed"',
      '"Saving", { gone: true, timeout: 5000 }',
      '{ text: "Deployed in", exact: false }, { timeout: 60000 }',
      '{ role: "status", name: "Ready" }, { gone: true }',
    ],
    bad: ["3", '"x", { gone: "yes" }', '{ role: "status", name: /ready/i }'],
  },
  waitUrl: { good: ['"/dashboard"', '"/done", { timeout: 1000 }'], bad: ["/x/"] },
  wait: { good: ["800"], bad: ['"800"'] },
  zoom: { good: ['"chart"', '{ role: "group", name: "Live deployment" }'], bad: [""] },
  zoomOut: { good: [""], bad: ["1"] },
  spotlight: { good: ["7", '{ role: "region", name: "Preview deployments" }'], bad: ["null"] },
  spotlightOff: { good: [""], bad: ['"x"'] },
  redact: {
    good: ['"css=.customer"', "7", '{ text: "Acme Corp" }', '{ role: "cell", name: "Acme Corp" }'],
    bad: ["", "null"],
  },
  unredact: { good: ["", '"css=.customer"', "7"], bad: ["true"] },
  callout: {
    good: ['7, "Your balance"', '{ role: "button", name: "Deploy" }, "Ships it"'],
    bad: ["7", '"x", 3'],
  },
  calloutOff: { good: ["", "7"], bad: ["true"] },
  caption: { good: ['"Deploys in seconds"', "", "null"], bad: ["1"] },
  say: { good: ['"Deploys take seconds"'], bad: ["", "1"] },
  sound: { good: ['"click.wav"'], bad: [""] },
  dblclick: { good: ['"Build 102"', EL, '{ role: "row", name: "Build 102" }'], bad: [""] },
  rightClick: { good: ['"Build 102"', EL, '{ role: "row", name: "Build 102" }'], bad: [""] },
  menu: { good: ['"File > Save"', '["Share", "Copy link"]'], bad: ["", "3"] },
  setValue: { good: ['{ id: "title" }, "Launch"', '5, "Launch"'], bad: ['"title"', '"title", 5'] },
  selectAll: { good: ['{ id: "title" }', "5"], bad: ["", "true"] },
  setRange: { good: ['{ id: "volume" }, 75', "5, 50"], bad: ['"volume"', '"volume", "75"'] },
  increment: { good: ['{ id: "volume" }', "5"], bad: ["", "true"] },
  decrement: { good: ['{ id: "volume" }', "5"], bad: ["", "true"] },
  drag: {
    good: ['"card a", "done"', `${EL}, { role: "region", name: "Done" }`, "3, 7"],
    bad: ['"card a"', '"a", null'],
  },
  select: {
    good: [
      '"region", "Frankfurt"',
      '{ role: "combobox", name: "Region" }, { label: "Frankfurt" }',
      "9, { index: 2 }",
      `${EL}, { value: "fra" }`,
    ],
    bad: ['"region"', '"region", 2', '"region", { nth: 1 }'],
  },
  upload: {
    good: ['"upload logo", "./logo.png"', '7, ["a.png", "b.png"]'],
    bad: ['"upload logo"', '"x", 3'],
  },
  // The steps are a function, which the script's thread keeps: the check sees the arguments before it.
  lapse: {
    good: ["8, async () => {}", '8, () => s.waitFor("Deployed")'],
    bad: ["8", "async () => {}", '"8", async () => {}'],
  },
  trim: { good: ["async () => {}"], bad: ["", "8, async () => {}"] },
  mark: { good: ['"start"'], bad: [""] },
  look: { good: ["", '{ filter: "save", all: true }'], bad: ['"save"'] },
  find: {
    good: [
      '"button", "retry"',
      '"row", /failed/i',
      `"button", "Retry", { within: ${EL} }`,
      '"link", "docs", { region: /nav/ }',
    ],
    bad: ['"button"', '"button", 3', '"row", "x", { within: 3 }'],
  },
  findAll: {
    good: ['"tab"', '"row", /failed/i', '"button", undefined, { region: "main" }'],
    bad: ["", '"row", "x", { region: 1 }'],
  },
};

/** The same, for journal. */
const JOURNAL_CALLS: Record<string, { good: string[]; bad: string[] }> = {
  entries: { good: [""], bad: ["1"] },
  drop: { good: ["3", "[3, 4]"], bad: ["", '"3"', "[1.5]"] },
  keep: { good: ["[1]"], bad: ['["1"]'] },
  setup: { good: ["2"], bad: ["null"] },
  clear: { good: [""], bad: ["[1]"] },
  export: {
    good: [
      "",
      '"demo.ts"',
      '"demo.ts", { name: "demo", verify: false, from: "login.ts", force: true }',
    ],
    bad: ["3", '"demo.ts", { verify: "no" }'],
  },
};

test("the journal interface lists exactly the methods journal has, and a misspelt name finds the one it meant", () => {
  const j = /^interface Journal \{\n([\s\S]*?)^\}/m.exec(apiInterface())![1];
  assert.deepEqual(
    [...j.matchAll(/^ {2}(\w+)\(/gm)].map((m) => m[1]),
    JOURNAL.map((v) => v.name),
  );
  assert.deepEqual(Object.keys(JOURNAL_CALLS).sort(), JOURNAL.map((v) => v.name).sort());
  assert.equal(nearest("s", "clik"), "click");
  assert.equal(nearest("s", "wait_for"), "waitFor");
  assert.equal(nearest("s", "scroll-to"), "scrollTo");
  assert.equal(nearest("journal", "entires"), "entries");
  assert.equal(nearest("s", "frobnicate"), undefined);
});

test("the s interface lists exactly the methods s has", () => {
  const s = /^interface S \{\n([\s\S]*?)^\}/m.exec(apiInterface())![1];
  const declared = [...s.matchAll(/^ {2}(\w+)(?:<T>)?\(/gm)].map((m) => m[1]);
  // The script's thread makes one method of s per verb (test/code-mode.test.ts runs Object.keys(s)).
  const implemented = VERBS.map((v) => v.name);
  assert.deepEqual(declared, implemented);
  assert.deepEqual(Object.keys(CALLS).sort(), [...implemented].sort());
  // The plan's verbs, and nothing an agent would look for is missing.
  for (const verb of [
    "goto",
    "click",
    "type",
    "press",
    "hover",
    "scroll",
    "scrollTo",
    "waitFor",
    "waitUrl",
    "wait",
    "zoom",
    "zoomOut",
    "spotlight",
    "spotlightOff",
    "caption",
    "sound",
    "mark",
    "look",
  ])
    assert.ok(implemented.includes(verb), verb);
});

/**
 * A call as the main thread gets it. For a method that wraps steps, the script's thread keeps the
 * function and sends the arguments before it; a call without one it refuses itself.
 */
const checkCall = (
  verb: (typeof VERBS)[number],
  args: unknown[],
): ReturnType<typeof requestFor> => {
  if (!verb.wraps) return requestFor(verb, args);
  if (typeof args.at(-1) !== "function")
    return { error: `s.${verb.name} takes its steps last, as a function` };
  return requestFor(verb, args.slice(0, -1));
};

test("each step is a verb the daemon knows", () => {
  // The verbs `screenplay do` passes through. The daemon's buildStep has a case for each, or it does not compile.
  const known = new Set<string>(DO_VERBS);
  for (const verb of VERBS) {
    const sample = CALLS[verb.name].good[0];
    const args = sample ? (Function(`return [${sample}]`)() as unknown[]) : [];
    const checked = checkCall(verb, args);
    assert.ok("request" in checked, `${verb.name}: ${"error" in checked ? checked.error : ""}`);
    if (checked.request.path === "/do")
      assert.ok(
        known.has(String(checked.request.body.verb)),
        `daemon has no ${checked.request.body.verb}`,
      );
  }
});

test("a scenario's { role, name } or { text } target goes to the session as itself, and what cannot go is refused with the form to use", () => {
  const verb = (name: string) => VERBS.find((v) => v.name === name)!;
  const sent = (name: string, ...args: unknown[]) => {
    const checked = requestFor(verb(name), args);
    assert.ok("request" in checked, "error" in checked ? checked.error : "");
    return checked.request.body;
  };
  // The args only name the target for a reader of the request, as an element's do.
  assert.deepEqual(sent("zoom", { role: "group", name: "Live deployment" }), {
    verb: "zoom",
    args: ["group:Live deployment"],
    target: { role: "group", name: "Live deployment" },
  });
  assert.deepEqual(sent("click", { role: "button", name: "Retry", near: "Build 102" }), {
    verb: "click",
    args: ["button:Retry"],
    target: { role: "button", name: "Retry", near: "Build 102" },
  });
  assert.deepEqual(sent("type", { role: "textbox", name: "Project name" }, "acme"), {
    verb: "type",
    args: ["textbox:Project name", "acme"],
    target: { role: "textbox", name: "Project name" },
  });
  assert.deepEqual(sent("spotlight", { text: "Deployed", exact: true }), {
    verb: "spotlight",
    args: ["text=Deployed"],
    target: { text: "Deployed", exact: true },
  });
  assert.deepEqual(sent("waitFor", { text: "Deployed in", exact: false }, { timeout: 60000 }), {
    verb: "wait-for",
    args: ["text=Deployed in"],
    target: { text: "Deployed in", exact: false },
    gone: undefined,
    timeout: 60000,
  });
  // caption(null) clears the caption, as in a scenario.
  assert.deepEqual(sent("caption", null), { verb: "caption", args: [] });

  const refused = (name: string, ...args: unknown[]) => {
    const checked = requestFor(verb(name), args);
    assert.ok("error" in checked, `s.${name} should be refused`);
    return checked.error;
  };
  assert.equal(
    refused("click", { role: "link", name: /^Issues/ }),
    's.click was called wrong: a RegExp name cannot be sent to the session. Give the name as a string, { role: "link", name: "…" }, which also matches a longer name that contains it, or find the element and pass it: s.click(await s.find("link", /^Issues/)). It takes s.click(target: Target, opts?: Which)',
  );
  assert.equal(
    refused("waitFor", { text: /deployed/i }),
    's.waitFor was called wrong: a RegExp text cannot be sent to the session. Give the text as a string, { text: "…" }, which also matches a longer text that contains it. It takes s.waitFor(target: string | IdTarget | RoleTarget | TextTarget, opts?: { gone?: boolean; timeout?: number })',
  );
  assert.equal(
    refused("click", { role: "button", name: "Save", within: "#settings" }),
    's.click was called wrong: within cannot be sent to the session. Find the container with s.find, then the element inside it, and pass that: s.click(await s.find("button", "Save", { within: container })). It takes s.click(target: Target, opts?: Which)',
  );
  assert.match(
    refused("click", { role: "button", name: "Delete" }, { nth: 2 }),
    /^s\.click was called wrong: role and nth pick among plain-word matches; a \{ role, name \} or \{ text \} target takes its own nth\./,
  );
});

/**
 * The calls as TypeScript sees them, against the generated interface: each good call must compile
 * and each bad one must not.
 */
const typedCalls = () => {
  const good: string[] = [];
  const bad: string[] = [];
  for (const verb of VERBS) {
    for (const args of CALLS[verb.name].good) good.push(`void s.${verb.name}(${args});`);
    // The runtime check is stricter in two places TypeScript has no word for: an nth of 0 is a
    // number all the same, and Which is typed for every target, though it only picks among words.
    for (const args of CALLS[verb.name].bad)
      if (!/nth: 0\b|\}, \{ nth/.test(args))
        bad.push(`// @ts-expect-error\nvoid s.${verb.name}(${args});`);
  }
  for (const verb of JOURNAL) {
    for (const args of JOURNAL_CALLS[verb.name].good)
      good.push(`void journal.${verb.name}(${args});`);
    // A whole number is a type TypeScript has no word for; the runtime check is stricter there.
    for (const args of JOURNAL_CALLS[verb.name].bad)
      if (args !== "[1.5]") bad.push(`// @ts-expect-error\nvoid journal.${verb.name}(${args});`);
  }
  good.push("state.anything = 1;", "state = {};");
  // An object literal with a field the interface lacks does not compile, so neither can drift.
  const real = `const real: PageElement[] = ${JSON.stringify(REAL_ELEMENTS)};\nvoid s.click(real[0]);`;
  return [...good, ...bad, real].join("\n");
};

describe("the generated interface", () => {
  // tsc takes longer to start than a test should, so it runs here. This is what it printed if the calls did not compile.
  let tscOutput: string | undefined;
  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), "screenplay-api-"));
    try {
      writeFileSync(join(dir, "s.d.ts"), apiInterface());
      writeFileSync(join(dir, "calls.ts"), typedCalls());
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            noEmit: true,
            target: "ES2022",
            lib: ["ES2022"],
            types: [],
          },
          files: ["s.d.ts", "calls.ts"],
        }),
      );
      try {
        execFileSync(
          process.execPath,
          [join("node_modules", "typescript", "bin", "tsc"), "-p", dir],
          { encoding: "utf8" },
        );
      } catch (e) {
        tscOutput = String((e as { stdout?: string }).stdout);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("TypeScript and the runtime check accept and refuse the same calls", () => {
    const parse = (args: string) => (args ? (Function(`return [${args}]`)() as unknown[]) : []);
    for (const verb of VERBS) {
      for (const args of CALLS[verb.name].good) {
        const checked = checkCall(verb, parse(args));
        assert.ok(
          "request" in checked,
          `s.${verb.name}(${args}) should be accepted: ${"error" in checked ? checked.error : ""}`,
        );
      }
      for (const args of CALLS[verb.name].bad)
        assert.ok(
          "error" in checkCall(verb, parse(args)),
          `s.${verb.name}(${args}) should be refused`,
        );
    }
    for (const verb of JOURNAL) {
      for (const args of JOURNAL_CALLS[verb.name].good) {
        const checked = requestFor(verb, parse(args));
        assert.ok(
          "request" in checked,
          `journal.${verb.name}(${args}) should be accepted: ${"error" in checked ? checked.error : ""}`,
        );
      }
      for (const args of JOURNAL_CALLS[verb.name].bad)
        assert.ok(
          "error" in requestFor(verb, parse(args)),
          `journal.${verb.name}(${args}) should be refused`,
        );
    }
    if (tscOutput !== undefined)
      assert.fail(`The generated interface does not match the calls: ${tscOutput}`);
  });
});
