import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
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
      // The daemon refuses an nth or a timeout it cannot use, so the tool does first.
      const nth = yield* callTool(tool("screenplay_do"), { verb: "click", target: "Retry", nth: 0 });
      assert.deepStrictEqual(nth.content, [{ type: "text", text: "✗ screenplay_do: nth must be 1 or more, not 0." }]);
      const timeout = yield* callTool(tool("screenplay_do"), { verb: "wait-for", target: "Builds", timeout: -5 });
      assert.deepStrictEqual(timeout.content, [{ type: "text", text: "✗ screenplay_do: timeout must be 0 or more milliseconds, not -5." }]);
    }));

  it("a number sent as a numeric string, or text sent as a number, arrives as the type the tool declares", () => {
    const decode = (name: string, args: unknown) => Schema.decodeUnknownSync(tool(name).input as Schema.Codec<unknown, unknown>)(args);
    assert.deepStrictEqual(decode("screenplay_do", { verb: "type", target: 12, text: 42, nth: "2", timeout: " 5000 " }), { verb: "type", target: "12", text: "42", nth: 2, timeout: 5000 });
    assert.deepStrictEqual(decode("screenplay_journal", { action: "drop", ids: ["3", 4] }), { action: "drop", ids: [3, 4] });
    assert.deepStrictEqual(decode("screenplay_dry_run", { file: "demo.ts", scale: "0.35" }), { file: "demo.ts", scale: 0.35 });
    assert.deepStrictEqual(decode("screenplay_mark", { name: 2 }), { name: "2" });
    assert.deepStrictEqual(decode("screenplay_look", { filter: 2024 }), { filter: "2024" });
  });

  it.effect("a number that does not read as one, or a negative wait, is refused before it reaches the session", () =>
    Effect.gen(function* () {
      const refused = [
        [{ timeout: "NaN" }, 'timeout must be number, not "NaN"'],
        [{ timeout: "Infinity" }, 'timeout must be number, not "Infinity"'],
        [{ timeout: "" }, 'timeout must be number, not ""'],
        [{ timeout: -5 }, "timeout must be 0 or more milliseconds, not -5"],
        [{ timeout: "-5" }, "timeout must be 0 or more milliseconds, not -5"],
        [{ nth: "two" }, 'nth must be number, not "two"'],
        [{ text: true }, "text must be string, not true"],
      ] as const;
      for (const [args, why] of refused) {
        const r = yield* callTool(tool("screenplay_do"), { verb: "wait-for", target: "Saved", ...args });
        assert.deepStrictEqual(r, { content: [{ type: "text", text: `✗ screenplay_do: ${why}.` }], isError: true });
      }
      const ids = yield* callTool(tool("screenplay_journal"), { action: "drop", ids: ["3", "x"] });
      assert.deepStrictEqual(ids.content, [{ type: "text", text: '✗ screenplay_journal: ids[1] must be number, not "x".' }]);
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
