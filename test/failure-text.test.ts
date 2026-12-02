import { test } from "vitest";
import assert from "node:assert/strict";
import { StepError, failureText } from "../src/errors.js";

/** An error from a failed step, its stack as a bundled CLI prints it: Effect's run loop around the scenario's line. */
const thrown = () => {
  const e = new Error("No element matched getByRole(button, /Nope/i).");
  e.stack = [
    "Error: No element matched getByRole(button, /Nope/i).",
    "    at file:///repo/dist/cli-QOOTUVEG.js:259:19",
    "    at ~effect/Effect/successCont (file:///repo/dist/cli-NYYC7F2N.js:4649:28)",
    "    at ~effect/Effect/evaluate (file:///repo/dist/cli-NYYC7F2N.js:1508:30)",
    "    at FiberImpl.runLoop (file:///repo/dist/cli-NYYC7F2N.js:4158:101)",
    "    at FiberImpl.evaluate (file:///repo/dist/cli-NYYC7F2N.js:4099:24)",
    "    at MixedScheduler.drain (file:///repo/dist/cli-NYYC7F2N.js:900:10)",
    "    at runFiber (file:///repo/dist/cli-NYYC7F2N.js:5000:3)",
    "    at Object.runPromise (file:///repo/dist/cli-NYYC7F2N.js:5100:3)",
    "    at Session.click (file:///repo/dist/runner/session.js:747:25)",
    "    at Object.run (/work/demo.ts:4:11)",
  ].join("\n");
  return e;
};

test("a failure prints its message, then where it came from without Effect's run loop", () => {
  const failed = new StepError({
    step: "scenario",
    message: "No element matched getByRole(button, /Nope/i).",
    cause: thrown(),
  });
  assert.equal(
    failureText(failed),
    [
      "No element matched getByRole(button, /Nope/i).",
      "    at file:///repo/dist/cli-QOOTUVEG.js:259:19",
      "    at Session.click (file:///repo/dist/runner/session.js:747:25)",
      "    at Object.run (/work/demo.ts:4:11)",
    ].join("\n"),
  );
});

test("screenplay's own sentence prints alone, and anything else as it was thrown", () => {
  assert.equal(
    failureText(new StepError({ step: "click", message: "Nothing on the page matches." })),
    "Nothing on the page matches.",
  );
  assert.equal(failureText(thrown()), thrown().stack);
  assert.equal(failureText("plain"), "plain");
});

test("a scenario that fails to load prints no frames from Node's or tsx's loaders", () => {
  const cause = new Error("Cannot find module 'left-pad'");
  cause.stack = [
    "Error: Cannot find module 'left-pad'",
    "    at node:internal/modules/cjs/loader:1383:15",
    "    at file:///repo/node_modules/tsx/dist/register-DHgpdRjs.mjs:10:908",
    "    at Function._load (node:internal/modules/cjs/loader:1192:37)",
    "    at TracingChannel.traceSync (node:diagnostics_channel:328:14)",
    "    at Object.<anonymous> (/work/demo.ts:2:1)",
  ].join("\n");
  const failed = new StepError({ step: "load", message: "Cannot find module 'left-pad'", cause });
  assert.equal(
    failureText(failed),
    ["Cannot find module 'left-pad'", "    at Object.<anonymous> (/work/demo.ts:2:1)"].join("\n"),
  );
});
