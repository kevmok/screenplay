import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { apiInterface } from "../src/code-mode/api.js";
import { MAX_TIMEOUT_MS } from "../src/code-mode/run.js";
import { callTool, INSTRUCTIONS, TOOLS, toolDefinitions } from "../src/mcp.js";

const tool = (name: string) => TOOLS.find((t) => t.name === name)!;

describe("mcp tools", () => {
  it("each tool's input schema and the schema its arguments are decoded with name the same keys", () => {
    for (const t of TOOLS) {
      const declared = Object.keys(t.inputSchema.properties).sort();
      assert.deepStrictEqual(Object.keys(t.input.fields).sort(), declared, t.name);
      const required = "required" in t.inputSchema ? [...t.inputSchema.required] : [];
      for (const key of declared) assert.strictEqual(!t.input.fields[key as keyof typeof t.input.fields].ast.context?.isOptional, required.includes(key), `${t.name}.${key}`);
    }
    // What the client lists carries no decoder.
    assert.isFalse(toolDefinitions.some((t) => "input" in t));
  });

  it("screenplay_run carries the interface of s, and the instructions say when to use it", () => {
    assert.include(tool("screenplay_run").description, apiInterface());
    assert.include(INSTRUCTIONS, "screenplay_run");
    assert.match(INSTRUCTIONS, /Use screenplay_do for a single step/);
  });

  it.effect("arguments that do not match the schema are an error result, before anything runs", () =>
    Effect.gen(function* () {
      const bad = yield* callTool(tool("screenplay_do"), { verb: "fly", target: "x" });
      assert.isTrue(bad.isError);
      assert.match((bad.content[0] as { text: string }).text, /^✗ screenplay_do: verb must be "goto", "click", .* or "sound", not "fly"\.$/);
      const missing = yield* callTool(tool("screenplay_run"), {});
      assert.deepStrictEqual(missing.content, [{ type: "text", text: "✗ screenplay_run: code is missing." }]);
    }));

  it.effect("a run's timeout that is not whole milliseconds is refused before a session starts", () =>
    Effect.gen(function* () {
      for (const timeout of [0, -5, 1.5, 1e12]) {
        const r = yield* callTool(tool("screenplay_run"), { code: "1", timeout });
        assert.isTrue(r.isError);
        assert.deepStrictEqual(r.content, [{ type: "text", text: `✗ timeout takes a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}, not ${timeout}.` }]);
      }
    }));
});
