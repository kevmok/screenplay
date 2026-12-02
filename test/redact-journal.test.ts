import { test } from "vitest";
import assert from "node:assert/strict";
import {
  keptEntries,
  stepsBlock,
  stepToCode,
  type JournalEntry,
  type Step,
} from "../src/runner/live.js";

let id = 0;
const entry = (step: Step, state = "a"): JournalEntry => ({
  id: ++id,
  step,
  code: stepToCode(step),
  urlBefore: "http://x/",
  urlAfter: "http://x/",
  stateBefore: state,
  stateAfter: state,
  ok: true,
});

test("a redaction made before the recording starts runs in the setup, so the take still hides the data", () => {
  const journal = [
    entry({ verb: "click", target: { role: "link", name: "Billing" } }, "b"),
    entry({ verb: "redact", target: ".customer-name" }),
    entry({ verb: "mark", name: "start" }),
    entry({ verb: "callout", target: { role: "button", name: "Pay" }, text: "Pay here" }),
  ];
  const { setup, record } = keptEntries(journal);
  assert.deepEqual(
    setup.map((e) => e.code),
    ['await s.redact(".customer-name");'],
  );
  assert.deepEqual(
    record.map((e) => e.code),
    ['await s.callout({ role: "button", name: "Pay" }, "Pay here");'],
  );
});

test("a callout gets time on screen in the export, and a redaction or callout-off none", () => {
  const block = stepsBlock("http://x/", [
    entry({ verb: "redact", target: { text: "Acme Corp" } }),
    entry({ verb: "callout", target: ".total", text: "Your total" }),
    entry({ verb: "calloutOff" }),
    entry({ verb: "unredact", target: { text: "Acme Corp" } }),
    entry({ verb: "click", target: ".next" }),
  ]);
  const lines = block
    .split("\n")
    .slice(1, -1)
    .map((l) => l.trim());
  assert.deepEqual(lines, [
    'await s.redact({ text: "Acme Corp" });',
    'await s.callout(".total", "Your total");',
    "await s.wait(1400);",
    "await s.calloutOff();",
    'await s.unredact({ text: "Acme Corp" });',
    'await s.click(".next");',
  ]);
});
