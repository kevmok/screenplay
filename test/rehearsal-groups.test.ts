/**
 * A lapse or trim in the journal: its steps are written inside the wrapper, a dropped step leaves
 * the wrapper around the others, and an upload's paths are written relative to the scenario.
 */
import { describe, test } from "vitest";
import assert from "node:assert/strict";
import {
  formatJournal,
  journalLines,
  keptEntries,
  stepToCode,
  stepsBlock,
  type JournalEntry,
  type Step,
} from "../src/runner/live.js";

const URL = "http://app.test/";

/** A journal of steps, each on the same page, a group opened by every lapse or trim and closed by "end". */
function journalOf(steps: ReadonlyArray<Step | "end">): JournalEntry[] {
  const journal: JournalEntry[] = [];
  let open: JournalEntry | undefined;
  let id = 0;
  for (const step of steps) {
    if (step === "end") {
      open = undefined;
      continue;
    }
    // Each step changes the page, so none of them is a detour.
    const e: JournalEntry = {
      id: ++id,
      step,
      code: stepToCode(step),
      urlBefore: URL,
      urlAfter: URL,
      stateBefore: `s${id - 1}`,
      stateAfter: `s${id}`,
      ok: true,
    };
    if (step.verb === "lapse" || step.verb === "trim") open = e;
    else if (open) e.group = { id: open.id, open: open.code };
    journal.push(e);
  }
  return journal;
}

const body = (block: string) =>
  block
    .split("\n")
    .slice(1, -1)
    .map((l) => l.slice(4));

const deploy: ReadonlyArray<Step | "end"> = [
  { verb: "click", target: { role: "button", name: "Promote" } },
  { verb: "lapse", factor: 8 },
  { verb: "click", target: { role: "button", name: "Deploy" } },
  { verb: "waitFor", target: { text: "Deployed", exact: false }, timeout: 60000 },
  "end",
  { verb: "zoom", target: { role: "group", name: "Production" } },
];

describe("a lapse in the export", () => {
  test("its steps are written inside s.lapse, and the beat after the last one plays outside it", () => {
    const journal = journalOf(deploy);
    const { record } = keptEntries(journal);
    // The lapse is no step of its own: it is written around its steps.
    assert.deepEqual(
      record.map((e) => e.id),
      [1, 3, 4, 5],
    );
    assert.deepEqual(body(stepsBlock(URL, record)), [
      'await s.click({ role: "button", name: "Promote" });',
      "await s.wait(800);",
      "await s.lapse(8, async () => {",
      '  await s.click({ role: "button", name: "Deploy" });',
      "  await s.wait(800);",
      '  await s.waitFor({ text: "Deployed", exact: false }, { timeout: 60000 });',
      "});",
      "await s.wait(800);",
      'await s.zoom({ role: "group", name: "Production" });',
      "await s.wait(1400);",
    ]);
  });

  test("a dropped step leaves the wrapper around the others, and a lapse with none kept is not written", () => {
    const journal = journalOf(deploy);
    journal[2].drop = true;
    assert.deepEqual(body(stepsBlock(URL, keptEntries(journal).record)).slice(2, 5), [
      "await s.lapse(8, async () => {",
      '  await s.waitFor({ text: "Deployed", exact: false }, { timeout: 60000 });',
      "});",
    ]);
    journal[3].drop = true;
    assert.ok(!body(stepsBlock(URL, keptEntries(journal).record)).some((l) => l.includes("lapse")));
  });

  test("in setup, nobody watches, so a trim's steps are written bare", () => {
    const journal = journalOf([
      { verb: "trim" },
      { verb: "click", target: "#seed" },
      { verb: "waitFor", target: { text: "Seeded" } },
      "end",
    ]);
    for (const e of journal) e.setup = true;
    assert.deepEqual(body(stepsBlock(URL, keptEntries(journal).setup, "setup")), [
      'await s.click("#seed");',
      'await s.waitFor({ text: "Seeded" });',
    ]);
  });

  test("two groups in a row are two wrappers", () => {
    const journal = journalOf([
      { verb: "trim" },
      { verb: "click", target: "#a" },
      "end",
      { verb: "lapse", factor: 4 },
      { verb: "click", target: "#b" },
      "end",
    ]);
    const lines = body(stepsBlock(URL, keptEntries(journal).record));
    assert.deepEqual(lines, [
      "await s.trim(async () => {",
      '  await s.click("#a");',
      "});",
      "await s.wait(800);",
      "await s.lapse(4, async () => {",
      '  await s.click("#b");',
      "});",
    ]);
  });
});

describe("a lapse in the journal", () => {
  test("lands where its steps land, lists them indented under it, and closes after the last", () => {
    const journal = journalOf(deploy);
    const lines = journalLines(journal);
    assert.deepEqual(
      lines.map((l) => [l.id, l.lands, l.group]),
      [
        [1, "record", undefined],
        [2, "record", undefined],
        [3, "record", 2],
        [4, "record", 2],
        [5, "record", undefined],
      ],
    );
    assert.deepEqual(formatJournal(journal), [
      '#1   record   await s.click({ role: "button", name: "Promote" });',
      "#2   record   await s.lapse(8, async () => {",
      '#3   record     await s.click({ role: "button", name: "Deploy" });',
      '#4   record     await s.waitFor({ text: "Deployed", exact: false }, { timeout: 60000 });',
      "              });",
      '#5   record   await s.zoom({ role: "group", name: "Production" });',
    ]);
  });

  test("a dropped lapse lands as dropped", () => {
    const journal = journalOf(deploy);
    for (const e of journal.slice(1, 4)) e.drop = true;
    assert.deepEqual(
      journalLines(journal).map((l) => l.lands),
      ["record", "drop", "drop", "drop", "record"],
    );
  });
});

describe("the new steps as scenario lines", () => {
  test("select, upload, drag and dblclick", () => {
    assert.equal(
      stepToCode({
        verb: "select",
        target: { role: "combobox", name: "Region" },
        option: "Frankfurt",
      }),
      'await s.select({ role: "combobox", name: "Region" }, "Frankfurt");',
    );
    assert.equal(
      stepToCode({
        verb: "select",
        target: { role: "combobox", name: "Region" },
        option: { index: 2 },
      }),
      'await s.select({ role: "combobox", name: "Region" }, { index: 2 });',
    );
    assert.equal(
      stepToCode({ verb: "drag", from: { text: "Card A" }, to: { role: "region", name: "Done" } }),
      'await s.drag({ text: "Card A" }, { role: "region", name: "Done" });',
    );
    assert.equal(
      stepToCode({ verb: "dblclick", target: { text: "Title" } }),
      'await s.dblclick({ text: "Title" });',
    );
    const upload: Step = {
      verb: "upload",
      target: { text: "Upload logo" },
      files: ["/work/demo/fixtures/logo.png", "/work/shared/b.png"],
    };
    // The journal shows the paths as given; the export writes them from the scenario's folder.
    assert.equal(
      stepToCode(upload),
      'await s.upload({ text: "Upload logo" }, ["/work/demo/fixtures/logo.png", "/work/shared/b.png"]);',
    );
    assert.equal(
      stepToCode(upload, { dir: "/work/demo" }),
      'await s.upload({ text: "Upload logo" }, ["./fixtures/logo.png", "../shared/b.png"]);',
    );
  });
});
