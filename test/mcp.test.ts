import * as NodeWorkerPlatform from "@effect/platform-node/NodeWorker";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { apiInterface } from "../src/code-mode/api.js";
import { lookReport, MAX_TIMEOUT_MS, Rehearsal, runCode } from "../src/code-mode/run.js";
import {
  callTool,
  CLASSIC_INSTRUCTIONS,
  INSTRUCTIONS,
  TOOLS,
  toolDefinitions,
} from "../src/mcp.js";
import type { CommandReply } from "../src/runner/session-store.js";
import { mismatches } from "./json-schema.js";

const tool = (name: string) => TOOLS.find((t) => t.name === name)!;

const CODE_TOOLS = [
  "screenplay_run",
  "screenplay_dry_run",
  "screenplay_record",
  "screenplay_start",
  "screenplay_stop",
];
const CLASSIC_TOOLS = [
  "screenplay_do",
  "screenplay_look",
  "screenplay_mark",
  "screenplay_journal",
  "screenplay_export",
];
const OUTPUT_SCHEMA = (tool("screenplay_run") as { outputSchema: Record<string, unknown> })
  .outputSchema;

const LOOK: CommandReply & { page: unknown } = {
  ok: true,
  lines: [
    '/builds.html  "Builds"',
    '  1 button "Retry"',
    "view: /tmp/view.jpg (the 1920x1080 page, scaled down)",
  ],
  view: "/tmp/view.jpg",
  page: { url: "http://127.0.0.1/builds.html", title: "Builds", elements: [] },
};

/** A daemon whose step on "missing" fails, as the real one words it. */
const daemon = Layer.succeed(
  Rehearsal,
  Rehearsal.of({
    send: (request) => {
      if (request.path === "/look") return Effect.succeed(LOOK);
      const [target] = request.body.args as string[];
      if (target === "missing")
        return Effect.succeed({
          ok: false,
          lines: [
            '✗ #2 await s.click("missing");',
            '  Nothing on the page matches "missing".',
            "view: /tmp/fail.jpg",
          ],
        });
      return Effect.succeed({
        ok: true,
        lines: [
          `✓ #1 await s.click(${JSON.stringify(target)});`,
          '+ 7 status "Build 102 passed on retry"',
          '~ 3 button "Retry" [disabled]',
          "view: /tmp/step.jpg",
        ],
      });
    },
  }),
).pipe(Layer.merge(NodeWorkerPlatform.layerPlatform));

describe("mcp tools", () => {
  it("each tool's input schema and the schema its arguments are decoded with name the same keys", () => {
    for (const t of TOOLS) {
      const declared = Object.keys(t.inputSchema.properties).sort();
      assert.deepStrictEqual(Object.keys(t.input.fields).sort(), declared, t.name);
      const required = "required" in t.inputSchema ? [...t.inputSchema.required] : [];
      for (const key of declared)
        assert.strictEqual(
          !t.input.fields[key as keyof typeof t.input.fields].ast.context?.isOptional,
          required.includes(key),
          `${t.name}.${key}`,
        );
    }
    // What the client lists carries no decoder.
    assert.isFalse(toolDefinitions("all").some((t) => "input" in t));
  });

  it("code mode lists five tools, and --tools all the classic per-step tools too", () => {
    assert.deepStrictEqual(
      toolDefinitions("code").map((t) => t.name),
      CODE_TOOLS,
    );
    assert.deepStrictEqual(
      toolDefinitions("all").map((t) => t.name),
      [...CODE_TOOLS, ...CLASSIC_TOOLS],
    );
    // Code mode's five say less than the ten did.
    assert.isBelow(
      JSON.stringify(toolDefinitions("code")).length,
      JSON.stringify(toolDefinitions("all")).length - 3000,
    );
  });

  it("no tool's description names a tool its set does not list", () => {
    for (const set of ["code", "all"] as const) {
      const listed = new Set(toolDefinitions(set).map((t) => t.name));
      for (const t of toolDefinitions(set)) {
        const named = [...t.description.matchAll(/\bscreenplay_\w+/g)].map((m) => m[0]);
        assert.deepStrictEqual(
          named.filter((n) => !listed.has(n)),
          [],
          `${set}: ${t.name}`,
        );
      }
    }
  });

  it("screenplay_run carries the interface of s and journal, and each set's instructions name only its own tools", () => {
    const run = tool("screenplay_run");
    assert.include(run.description, apiInterface());
    for (const example of [
      "// Click Retry in the row",
      "// Wait for a status",
      "return journal.export(",
    ])
      assert.include(run.description, example);
    assert.isFalse(
      "required" in run.inputSchema,
      "code is optional: with none, the tool only looks",
    );
    for (const name of CLASSIC_TOOLS) assert.notInclude(INSTRUCTIONS, name);
    assert.include(INSTRUCTIONS, "screenplay_run with no code shows the page");
    assert.match(CLASSIC_INSTRUCTIONS, /Use screenplay_do for a single step/);
  });

  it.effect(
    "arguments that do not match the schema are an error result, before anything runs",
    () =>
      Effect.gen(function* () {
        const bad = yield* callTool(tool("screenplay_do"), { verb: "fly", target: "x" });
        assert.isTrue(bad.isError);
        assert.match(
          (bad.content[0] as { text: string }).text,
          /^✗ screenplay_do: verb must be "goto", "click", .* or "callout-off", not "fly"\.$/,
        );
        // A tool with an outputSchema gives structuredContent on a refused call too.
        const notText = yield* callTool(tool("screenplay_run"), { code: 5 });
        assert.deepStrictEqual(notText, {
          content: [{ type: "text", text: "✗ screenplay_run: code must be string, not 5." }],
          isError: true,
          structuredContent: {
            ok: false,
            steps: [],
            output: [],
            error: { message: "✗ screenplay_run: code must be string, not 5." },
          },
        });
        assert.deepStrictEqual(mismatches(OUTPUT_SCHEMA, notText.structuredContent), []);
        // The daemon refuses an nth or a timeout it cannot use, so the tool does first.
        const nth = yield* callTool(tool("screenplay_do"), {
          verb: "click",
          target: "Retry",
          nth: 0,
        });
        assert.deepStrictEqual(nth.content, [
          { type: "text", text: "✗ screenplay_do: nth must be 1 or more, not 0." },
        ]);
        const timeout = yield* callTool(tool("screenplay_do"), {
          verb: "wait-for",
          target: "Builds",
          timeout: -5,
        });
        assert.deepStrictEqual(timeout.content, [
          {
            type: "text",
            text: "✗ screenplay_do: timeout must be 0 or more milliseconds, not -5.",
          },
        ]);
      }),
  );

  it("a number sent as a numeric string, or text sent as a number, arrives as the type the tool declares", () => {
    const decode = (name: string, args: unknown) =>
      Schema.decodeUnknownSync(tool(name).input as Schema.Codec<unknown, unknown>)(args);
    assert.deepStrictEqual(
      decode("screenplay_do", { verb: "type", target: 12, text: 42, nth: "2", timeout: " 5000 " }),
      { verb: "type", target: "12", text: "42", nth: 2, timeout: 5000 },
    );
    assert.deepStrictEqual(decode("screenplay_journal", { action: "drop", ids: ["3", 4] }), {
      action: "drop",
      ids: [3, 4],
    });
    assert.deepStrictEqual(decode("screenplay_dry_run", { file: "demo.ts", scale: "0.35" }), {
      file: "demo.ts",
      scale: 0.35,
    });
    assert.deepStrictEqual(decode("screenplay_mark", { name: 2 }), { name: "2" });
    assert.deepStrictEqual(decode("screenplay_look", { filter: 2024 }), { filter: "2024" });
  });

  it.effect(
    "a number that does not read as one, or a negative wait, is refused before it reaches the session",
    () =>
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
          const r = yield* callTool(tool("screenplay_do"), {
            verb: "wait-for",
            target: "Saved",
            ...args,
          });
          assert.deepStrictEqual(r, {
            content: [{ type: "text", text: `✗ screenplay_do: ${why}.` }],
            isError: true,
          });
        }
        const ids = yield* callTool(tool("screenplay_journal"), {
          action: "drop",
          ids: ["3", "x"],
        });
        assert.deepStrictEqual(ids.content, [
          { type: "text", text: '✗ screenplay_journal: ids[1] must be number, not "x".' },
        ]);
      }),
  );

  it.effect(
    "a run's timeout that is not whole milliseconds is refused before a session starts",
    () =>
      Effect.gen(function* () {
        for (const timeout of [0, -5, 1.5, 1e12]) {
          const r = yield* callTool(tool("screenplay_run"), { code: "1", timeout });
          assert.isTrue(r.isError);
          assert.deepStrictEqual(mismatches(OUTPUT_SCHEMA, r.structuredContent), []);
          assert.deepStrictEqual(r.content, [
            {
              type: "text",
              text: `✗ timeout takes a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}, not ${timeout}.`,
            },
          ]);
        }
      }),
  );
});

describe("screenplay_run's structured reply", () => {
  it.effect(
    "matches the outputSchema it declares: a run that worked, a failed step, and a look with no code",
    () =>
      Effect.gen(function* () {
        const worked = yield* runCode(
          'await s.click("Retry");\nconsole.log("clicked");\nreturn { status: "passed" };',
        ).pipe(Effect.provide(daemon));
        assert.deepStrictEqual(worked.report, {
          ok: true,
          steps: [
            {
              n: 1,
              id: 1,
              call: 'await s.click("Retry");',
              line: 1,
              ok: true,
              changed: ['+ 7 status "Build 102 passed on retry"', '~ 3 button "Retry" [disabled]'],
            },
          ],
          output: ["clicked"],
          returned: { status: "passed" },
          view: { url: "http://127.0.0.1/builds.html", title: "Builds" },
        });
        const failed = yield* runCode('await s.click("Retry");\nawait s.click("missing");').pipe(
          Effect.provide(daemon),
        );
        assert.isFalse(failed.report.ok);
        assert.deepStrictEqual(
          failed.report.steps.map((st) => [st.n, st.id, st.ok, st.changed.length]),
          [
            [1, 1, true, 2],
            [2, 2, false, 0],
          ],
        );
        assert.deepStrictEqual(failed.report.error, {
          line: 2,
          message: 'Nothing on the page matches "missing".',
        });
        const refused = yield* runCode('await s.clik("Retry");').pipe(Effect.provide(daemon));
        const look = lookReport(LOOK);
        assert.deepStrictEqual(look, {
          ok: true,
          steps: [],
          output: [],
          view: { url: "http://127.0.0.1/builds.html", title: "Builds" },
        });
        for (const report of [worked.report, failed.report, refused.report, look])
          assert.deepStrictEqual(mismatches(OUTPUT_SCHEMA, report), []);
        // The checker does catch a reply that does not match.
        assert.isNotEmpty(
          mismatches(OUTPUT_SCHEMA, { ok: true, steps: [{ n: 1.5 }], output: "x" }),
        );
      }),
  );
});

/** Every path to a value that is undefined. The protocol's encoding refuses one, and the whole reply becomes an internal error. */
const undefinedAt = (value: unknown, at = "$"): string[] =>
  value === undefined
    ? [at]
    : typeof value === "object" && value !== null
      ? Object.entries(value).flatMap(([k, v]) => undefinedAt(v, `${at}.${k}`))
      : [];

describe("screenplay_run's structured reply, where nothing is known", () => {
  it.live(
    "leaves a field out rather than send it undefined: a loop stopped by the budget has no line",
    () =>
      Effect.gen(function* () {
        const looped = yield* runCode("while (true) {}", { timeoutMs: 300 }).pipe(
          Effect.provide(daemon),
        );
        assert.deepStrictEqual(looped.report.error, {
          message:
            "the run went past its 0.3s budget and was stopped while the script ran its own code, not a step: a loop that never ends?",
        });
        const unparsable = yield* runCode("const x: = 1;").pipe(Effect.provide(daemon));
        for (const report of [looped.report, unparsable.report]) {
          assert.deepStrictEqual(undefinedAt(report), []);
          assert.deepStrictEqual(mismatches(OUTPUT_SCHEMA, report), []);
        }
      }),
  );
});
