import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeWorkerPlatform from "@effect/platform-node/NodeWorker";
import { createCanvas } from "@napi-rs/canvas";
import { afterAll, assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { apiInterface } from "../src/code-mode/api.js";
import { lookReport, MAX_TIMEOUT_MS, Rehearsal, runCode } from "../src/code-mode/run.js";
import { RenderLayer } from "../src/compositor/render.js";
import {
  callTool,
  CLASSIC_INSTRUCTIONS,
  INSTRUCTIONS,
  TOOLS,
  toolDefinitions,
} from "../src/mcp.js";
import { SessionRpcs } from "../src/protocol.js";
import { CommandQueue, layerHttp, layerServe, serverPort } from "../src/protocol-server.js";
import type { CommandReply, SessionInfo } from "../src/runner/session-store.js";
import { manifest } from "./helpers.js";
import { mismatches } from "./json-schema.js";

const tool = (name: string) => TOOLS.find((t) => t.name === name)!;

const CODE_TOOLS = [
  "screenplay_run",
  "screenplay_dry_run",
  "screenplay_record",
  "screenplay_preview_sheet",
  "screenplay_edits",
  "screenplay_frame",
  "screenplay_render",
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

  it("code mode lists nine tools (rehearsal + studio), and --tools all the classic per-step tools too", () => {
    assert.deepStrictEqual(
      toolDefinitions("code").map((t) => t.name),
      CODE_TOOLS,
    );
    assert.deepStrictEqual(
      toolDefinitions("all").map((t) => t.name),
      [...CODE_TOOLS, ...CLASSIC_TOOLS],
    );
    // Code mode's nine say less than all fourteen.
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
          /^✗ screenplay_do: verb must be "goto", "click", .* or "decrement", not "fly"\.$/,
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

const studioRoot = mkdtempSync(join(tmpdir(), "screenplay-mcp-studio-"));
afterAll(() => rmSync(studioRoot, { recursive: true, force: true }));

function makeFixtureTake(dir: string) {
  mkdirSync(join(dir, "frames"), { recursive: true });
  const m = manifest(
    [
      { type: "step", name: "mark", detail: "Checkout", t: 200 },
      { type: "caption", t: 1000, text: "Review", hold: 1000 },
    ],
    {
      config: {
        viewport: { width: 320, height: 180, deviceScaleFactor: 1 },
        output: { width: 320, height: 180, fps: 10 },
        frame: { padding: 8 },
      },
    },
  );
  const frame = createCanvas(320, 180);
  const ctx = frame.getContext("2d");
  const frames = [0, 1, 2, 3].map((i) => {
    ctx.fillStyle = ["#c0392b", "#2980b9", "#27ae60", "#f1c40f"][i];
    ctx.fillRect(0, 0, 320, 180);
    const file = `${i}.jpg`;
    writeFileSync(join(dir, "frames", file), frame.toBuffer("image/jpeg"));
    return { t: i * 1000, file };
  });
  const json = JSON.stringify(
    { ...m, viewport: { width: 320, height: 180, deviceScaleFactor: 1 }, frames },
    null,
    2,
  );
  writeFileSync(join(dir, "manifest.json"), json);
  return { json, config: m.config };
}

describe("MCP screenshot forwarding & 1-pass record schemas", () => {
  it.live(
    "forwards screenshot: false and chooses a fresh export for each unnamed session recording",
    () => {
      const exports: string[] = [];
      const received: Array<{ rpc: string; view?: boolean }> = [];
      const handlers = SessionRpcs.toLayer(
        Effect.gen(function* () {
          const queue = yield* CommandQueue;
          return SessionRpcs.of({
            Health: () => Effect.succeed({ ok: true }),
            Shutdown: () => Effect.void,
            Do: (req) =>
              queue.run(
                req.verb,
                45_000,
                Effect.sync(() => {
                  received.push({ rpc: "Do", view: req.view });
                  return {
                    ok: true,
                    lines: [`✓ #1 await s.click(${JSON.stringify(req.args?.[0] ?? "")});`],
                  };
                }),
              ),
            Look: (req) =>
              queue.run(
                "look",
                45_000,
                Effect.sync(() => {
                  received.push({ rpc: "Look", view: req.view });
                  return {
                    ok: true,
                    lines: ['/builds.html  "Builds"', '  1 button "Retry"'],
                    page: { url: "http://127.0.0.1/builds.html", title: "Builds", elements: [] },
                  };
                }),
              ),
            Journal: () => queue.run("journal", 45_000, Effect.succeed({ ok: true, lines: [] })),
            Export: (req) =>
              queue.run(
                "export",
                45_000,
                Effect.sync(() => {
                  exports.push(req.file);
                  // Stop after export so this protocol test never starts a browser.
                  return { ok: false, lines: ["Stopped after export"] };
                }),
              ),
            Mark: () => queue.run("mark", 45_000, Effect.succeed({ ok: true, lines: [] })),
            CaptureStart: () => Effect.succeed({ id: "1", origin: Date.now() }),
            CaptureSetWriting: () => Effect.void,
            CaptureActivity: () => Effect.succeed({ lastFrameWallMs: 0 }),
            CaptureWritten: () => Effect.succeed({ frames: [] }),
            CaptureStop: () => Effect.succeed({ frames: [], frameSize: null }),
          });
        }),
      );
      const serverLayer = layerServe.pipe(
        Layer.provide(handlers),
        Layer.provide(CommandQueue.layer((w, ms) => `timeout ${w} ${ms}`)),
        Layer.provideMerge(layerHttp),
        Layer.merge(RenderLayer),
      );
      return Effect.gen(function* () {
        const controlPort = yield* serverPort;
        const sessionFile = join(studioRoot, "mock-session.json");
        const info: SessionInfo = {
          pid: process.pid,
          port: 9399,
          cdpUrl: "http://127.0.0.1:9399",
          userDataDir: "/tmp/none",
          startedAt: new Date().toISOString(),
          controlPort,
        };
        writeFileSync(sessionFile, JSON.stringify(info));
        const prev = process.env.SCREENPLAY_SESSION_FILE;
        process.env.SCREENPLAY_SESSION_FILE = sessionFile;
        try {
          const ran = yield* callTool(tool("screenplay_run"), {
            code: 'await s.click("Retry");',
            screenshot: false,
          });
          assert.isFalse(ran.isError);
          assert.strictEqual(ran.content.filter((c) => c.type === "image").length, 0);

          const ranLook = yield* callTool(tool("screenplay_run"), { screenshot: false });
          assert.isFalse(ranLook.isError);
          assert.strictEqual(ranLook.content.filter((c) => c.type === "image").length, 0);

          const did = yield* callTool(tool("screenplay_do"), {
            verb: "click",
            target: "Retry",
            screenshot: false,
          });
          assert.isFalse(did.isError);
          assert.strictEqual(did.content.filter((c) => c.type === "image").length, 0);

          const looked = yield* callTool(tool("screenplay_look"), { screenshot: false });
          assert.isFalse(looked.isError);
          assert.strictEqual(looked.content.filter((c) => c.type === "image").length, 0);

          for (const file of [undefined, undefined, join(studioRoot, "explicit.ts")]) {
            const result = yield* callTool(tool("screenplay_record"), {
              fromSession: true,
              ...(file && { file }),
            });
            assert.include((result.content[0] as { text: string }).text, "Stopped after export");
          }
          assert.notEqual(exports[0], exports[1]);
          for (const file of exports.slice(0, 2)) {
            assert.match(file, /\.screenplay\/session-[\da-f-]+\.ts$/);
            assert.isFalse(existsSync(file));
          }
          assert.equal(exports[2], join(studioRoot, "explicit.ts"));
          assert.deepStrictEqual(received, [
            { rpc: "Do", view: false },
            { rpc: "Look", view: false },
            { rpc: "Look", view: false },
            { rpc: "Do", view: false },
            { rpc: "Look", view: false },
          ]);
        } finally {
          if (prev === undefined) delete process.env.SCREENPLAY_SESSION_FILE;
          else process.env.SCREENPLAY_SESSION_FILE = prev;
        }
      }).pipe(Effect.provide(serverLayer), Effect.scoped);
    },
  );

  it("screenplay_record accepts fromSession, draft, and render: false schemas cleanly", () => {
    const decode = (args: unknown) =>
      Schema.decodeUnknownSync(tool("screenplay_record").input as Schema.Codec<unknown, unknown>)(
        args,
      );
    assert.deepStrictEqual(decode({ fromSession: true }), { fromSession: true });
    assert.deepStrictEqual(decode({ fromSession: true, file: "demo.ts", draft: true }), {
      fromSession: true,
      file: "demo.ts",
      draft: true,
    });
    assert.deepStrictEqual(decode({ file: "demo.ts", render: false }), {
      file: "demo.ts",
      render: false,
    });
    assert.deepStrictEqual(
      decode({ file: "demo.ts", presets: ["readme"], chapter: [1, "two"], from: 2 }),
      { file: "demo.ts", presets: ["readme"], chapter: ["1", "two"], from: "2" },
    );
  });

  it.effect(
    "screenplay_record refuses missing file when fromSession is not true, and draft with presets",
    () =>
      Effect.gen(function* () {
        const missing = yield* callTool(tool("screenplay_record"), {});
        assert.isTrue(missing.isError);
        assert.include((missing.content[0] as { text: string }).text, "fromSession");

        const badDraft = yield* callTool(tool("screenplay_record"), {
          file: "demo.ts",
          draft: true,
          presets: ["readme"],
        });
        assert.isTrue(badDraft.isError);
        assert.include((badDraft.content[0] as { text: string }).text, "no presets");
      }),
  );
});

describe("MCP studio tools (preview_sheet, edits, frame, render)", () => {
  it.live(
    "screenplay_preview_sheet returns a valid JPEG + timestamps without modifying manifest.json",
    () =>
      Effect.gen(function* () {
        const dir = join(studioRoot, "preview");
        const { json } = makeFixtureTake(dir);
        const res = yield* callTool(tool("screenplay_preview_sheet"), {
          dir,
          count: 4,
          grid: true,
          config: { edits: [{ cut: true, at: 2, until: 3 }] },
        });
        assert.isNotTrue(res.isError);
        const textBlock = res.content.find((c) => c.type === "text") as {
          type: "text";
          text: string;
        };
        const imgBlock = res.content.find((c) => c.type === "image") as {
          type: "image";
          data: Uint8Array;
          mimeType: string;
        };
        assert.ok(imgBlock, "preview_sheet returns an image");
        assert.strictEqual(imgBlock.mimeType, "image/jpeg");
        assert.strictEqual(Buffer.from(imgBlock.data).toString("hex", 0, 2), "ffd8");
        const parsed = JSON.parse(textBlock.text);
        assert.strictEqual(parsed.duration, 3);
        assert.strictEqual(parsed.frames.length, 4);
        assert.strictEqual(parsed.temporal.length, 1);
        // Unsaved preview must not mutate manifest.json.
        assert.strictEqual(readFileSync(join(dir, "manifest.json"), "utf8"), json);

        // JSON string config also works, and invalid JSON returns an error.
        const strRes = yield* callTool(tool("screenplay_preview_sheet"), {
          dir,
          timestamps: [0, 1.5],
          config: JSON.stringify({ frame: { padding: 16 } }),
        });
        assert.isNotTrue(strRes.isError);
        assert.deepStrictEqual(
          JSON.parse((strRes.content[0] as { text: string }).text).frames.map(
            (f: { t: number }) => f.t,
          ),
          [0, 1.5],
        );

        const badJson = yield* callTool(tool("screenplay_preview_sheet"), {
          dir,
          config: "{not json",
        });
        assert.isTrue(badJson.isError);
      }).pipe(Effect.provide(RenderLayer)),
  );

  it.live(
    "screenplay_edits lists, adds temporal + overlay edits, validates bad edits, persists, removes, replaces, and clears",
    () =>
      Effect.gen(function* () {
        const dir = join(studioRoot, "edits");
        makeFixtureTake(dir);

        // 1. List with no mutations returns current edits and timeline without preview image.
        const listed = yield* callTool(tool("screenplay_edits"), { dir });
        assert.isNotTrue(listed.isError);
        assert.strictEqual(listed.content.filter((c) => c.type === "image").length, 0);
        const listData = JSON.parse((listed.content[0] as { text: string }).text);
        assert.strictEqual(listData.saved, false);
        assert.deepStrictEqual(listData.edits, []);
        assert.isAtLeast(listData.captions.length, 1);

        // 2. Add temporal (cut, freeze, speed) + overlay (caption) edits -> persists & returns preview JPEG.
        const added = yield* callTool(tool("screenplay_edits"), {
          dir,
          add: [
            { cut: true, at: 2, until: 3 },
            { freeze: true, at: 1, hold: 1 },
            { speed: 2, at: 0, until: 1 },
            { caption: "Added note", at: 0.2, hold: 0.6 },
          ],
        });
        assert.isNotTrue(added.isError, (added.content[0] as { text: string }).text);
        const addData = JSON.parse((added.content[0] as { text: string }).text);
        assert.strictEqual(addData.saved, true);
        assert.strictEqual(addData.edits.length, 4);
        assert.strictEqual(addData.edits[0].index, 1);
        assert.strictEqual(addData.edits[3].index, 4);
        assert.strictEqual(addData.temporal.length, 3);
        const addImg = added.content.find((c) => c.type === "image") as {
          type: "image";
          data: Uint8Array;
          mimeType: string;
        };
        assert.ok(addImg, "mutating screenplay_edits returns preview sheet by default");
        assert.strictEqual(addImg.mimeType, "image/jpeg");
        assert.strictEqual(Buffer.from(addImg.data).toString("hex", 0, 2), "ffd8");

        const persisted = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
        assert.strictEqual(persisted.renderConfig.edits.length, 4);

        // 3. Invalid edits fail schema or semantic validation and do NOT touch manifest.json.
        const badSchema = yield* callTool(tool("screenplay_edits"), {
          dir,
          add: [{ speed: -2, at: 0, until: 1 }],
        });
        assert.isTrue(badSchema.isError);
        const badSemantic = yield* callTool(tool("screenplay_edits"), {
          dir,
          add: [{ zoom: 99, remove: true }],
        });
        assert.isTrue(badSemantic.isError);
        assert.strictEqual(
          JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).renderConfig.edits.length,
          4,
        );

        // 4. Out-of-range removeIndices fails cleanly.
        const badIndex = yield* callTool(tool("screenplay_edits"), {
          dir,
          removeIndices: [10],
        });
        assert.isTrue(badIndex.isError);

        // 5. Remove 1-based indices [2, 4] with preview: false.
        const removed = yield* callTool(tool("screenplay_edits"), {
          dir,
          removeIndices: [2, 4],
          preview: false,
        });
        assert.isNotTrue(removed.isError);
        assert.strictEqual(removed.content.filter((c) => c.type === "image").length, 0);
        const afterRemove = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
        assert.strictEqual(afterRemove.renderConfig.edits.length, 2);
        assert.strictEqual(afterRemove.renderConfig.edits[0].cut, true);
        assert.strictEqual(afterRemove.renderConfig.edits[1].speed, 2);

        // 6. Replace all edits.
        const replaced = yield* callTool(tool("screenplay_edits"), {
          dir,
          replace: [{ freeze: true, at: 1.5, hold: 2 }],
          preview: false,
        });
        assert.isNotTrue(replaced.isError);
        const afterReplace = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
        assert.deepStrictEqual(afterReplace.renderConfig.edits, [
          { freeze: true, at: 1.5, hold: 2 },
        ]);

        // 7. Clear all edits removes renderConfig when empty.
        const cleared = yield* callTool(tool("screenplay_edits"), {
          dir,
          clear: true,
          preview: false,
        });
        assert.isNotTrue(cleared.isError);
        const afterClear = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
        assert.isUndefined(afterClear.renderConfig);
      }).pipe(Effect.provide(RenderLayer)),
  );

  it.live("screenplay_edits persists to take.json for chaptered takes", () =>
    Effect.gen(function* () {
      const dir = join(studioRoot, "chaptered-edits");
      const { config } = makeFixtureTake(join(dir, "one"));
      makeFixtureTake(join(dir, "two"));
      const createdAt = "2026-01-01T00:00:00.000Z";
      writeFileSync(
        join(dir, "take.json"),
        JSON.stringify({
          version: 1,
          createdAt,
          updatedAt: createdAt,
          config,
          chapters: ["one", "two"].map((name) => ({
            name,
            dir: name,
            status: "recorded",
            setup: false,
          })),
        }),
      );
      const res = yield* callTool(tool("screenplay_edits"), {
        dir,
        add: [{ chapter: "two", speed: 2, at: 0, until: 2 }],
      });
      assert.isNotTrue(res.isError, (res.content[0] as { text: string }).text);
      const takeJson = JSON.parse(readFileSync(join(dir, "take.json"), "utf8"));
      assert.deepStrictEqual(takeJson.renderConfig.edits, [
        { chapter: "two", speed: 2, at: 0, until: 2 },
      ]);
      assert.strictEqual(res.content.filter((c) => c.type === "image").length, 1);
    }).pipe(Effect.provide(RenderLayer)),
  );

  it.live(
    "screenplay_frame returns an annotated PNG image and honors config, grid, and boxes options",
    () =>
      Effect.gen(function* () {
        const dir = join(studioRoot, "frame");
        const { json } = makeFixtureTake(dir);

        const res = yield* callTool(tool("screenplay_frame"), { dir, at: "1.5s" });
        assert.isNotTrue(res.isError, (res.content[0] as { text: string }).text);
        const img = res.content.find((c) => c.type === "image") as {
          type: "image";
          data: Uint8Array;
          mimeType: string;
        };
        assert.ok(img, "screenplay_frame returns an image");
        assert.strictEqual(img.mimeType, "image/png");
        assert.strictEqual(Buffer.from(img.data).toString("hex", 0, 4), "89504e47");
        const data = JSON.parse((res.content[0] as { text: string }).text);
        assert.strictEqual(data.at, 1.5);
        assert.deepStrictEqual(data.page, { width: 320, height: 180 });
        assert.isAtLeast(data.captions.length, 1);

        // Unsaved config override (freeze extends video so at: 5 is valid) + grid:false, boxes:false.
        const custom = yield* callTool(tool("screenplay_frame"), {
          dir,
          at: 5,
          grid: false,
          boxes: false,
          config: { edits: [{ freeze: true, at: 1.5, hold: 4 }] },
        });
        assert.isNotTrue(custom.isError, (custom.content[0] as { text: string }).text);
        const customImg = custom.content.find((c) => c.type === "image") as {
          type: "image";
          data: Uint8Array;
          mimeType: string;
        };
        assert.strictEqual(customImg.mimeType, "image/png");
        assert.strictEqual(Buffer.from(customImg.data).toString("hex", 0, 4), "89504e47");
        // Config override must not modify manifest.json.
        assert.strictEqual(readFileSync(join(dir, "manifest.json"), "utf8"), json);
      }).pipe(Effect.provide(RenderLayer)),
  );

  it.live("hides tracked and manually boxed names and free text with either frame option set", () =>
    Effect.gen(function* () {
      const dir = join(studioRoot, "frame-masks");
      const m = JSON.parse(makeFixtureTake(dir).json);
      m.events.push(
        { type: "redact", t: 0, id: "r1", target: ".account" },
        { type: "track", t: 0, id: "r1", rects: [{ x: 20, y: 10, width: 10, height: 10 }] },
        { type: "unredact", t: 2000, id: "r1" },
      );
      m.renderConfig = {
        redact: { boxes: [{ from: 1, until: 2, box: { x: 100, y: 60, width: 40, height: 20 } }] },
      };
      writeFileSync(join(dir, "manifest.json"), JSON.stringify(m));
      writeFileSync(
        join(dir, "layout.jsonl"),
        [
          JSON.stringify({ layout: 1, viewport: m.viewport }),
          JSON.stringify({
            t: 0,
            why: "start",
            gone: [],
            set: [
              ["button", "Checkout", 1, 10, 10, 50, 20],
              ["button", "Review", 1, 105, 70, 50, 20],
              ["button", "Public", 1, 200, 80, 60, 20],
            ],
          }),
        ].join("\n"),
      );
      for (const options of [
        {},
        { grid: false, boxes: false, config: { frame: { padding: 5 } } },
      ]) {
        const res = yield* callTool(tool("screenplay_frame"), { dir, at: 1.5, ...options });
        const reply = (res.content[0] as { text: string }).text;
        assert.isNotTrue(res.isError, reply);
        assert.include(reply, "Public");
        assert.notInclude(reply, "Checkout");
        assert.notInclude(reply, "Review");
        assert.include(reply, "[redacted]");
      }
      const after = yield* callTool(tool("screenplay_frame"), { dir, at: 3 });
      assert.include((after.content[0] as { text: string }).text, "Checkout");
    }).pipe(Effect.provide(RenderLayer)),
  );

  it.live("reports saved edits with a warning if the optional preview cannot be drawn", () =>
    Effect.gen(function* () {
      const dir = join(studioRoot, "missing-preview");
      makeFixtureTake(dir);
      rmSync(join(dir, "frames"), { recursive: true });
      const add = [{ cut: true, at: 1, until: 2 }];
      const res = yield* callTool(tool("screenplay_edits"), { dir, add });
      const reply = (res.content[0] as { text: string }).text;
      assert.isFalse(res.isError, reply);
      const data = JSON.parse(reply);
      assert.isTrue(data.saved);
      assert.match(data.warnings.join(" "), /Edits saved.*Preview failed/);
      assert.isUndefined(data.previewSheet);
      assert.deepStrictEqual(
        JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).renderConfig.edits,
        add,
      );
    }).pipe(Effect.provide(RenderLayer)),
  );

  it.live("saving a draft look cannot disable redaction or persist capture overrides", () =>
    Effect.gen(function* () {
      const dir = join(studioRoot, "draft-look");
      const m = JSON.parse(makeFixtureTake(dir).json);
      const redact = { style: "solid", boxes: [{ box: { x: 10, y: 20, width: 40, height: 20 } }] };
      m.renderConfig = { redact };
      writeFileSync(join(dir, "manifest.json"), JSON.stringify(m));
      const res = yield* callTool(tool("screenplay_render"), {
        dir,
        draft: true,
        saveLook: true,
        contactSheet: false,
        config: { redact: false, frame: { padding: 15 }, viewport: { width: 640, height: 360 } },
      });
      assert.isNotTrue(res.isError, (res.content[0] as { text: string }).text);
      assert.deepStrictEqual(
        JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).renderConfig,
        { redact, frame: { padding: 15 } },
      );
    }).pipe(Effect.provide(RenderLayer)),
  );

  it.live(
    "screenplay_render renders a fixture take and returns output paths + keyframe sheet JPEG",
    () =>
      Effect.gen(function* () {
        const dir = join(studioRoot, "render");
        makeFixtureTake(dir);

        const res = yield* callTool(tool("screenplay_render"), {
          dir,
          draft: true,
          config: { frame: { padding: 12 } },
        });
        assert.isNotTrue(res.isError, (res.content[0] as { text: string }).text);
        const data = JSON.parse((res.content[0] as { text: string }).text);
        assert.ok(existsSync(data.video), `video exists: ${data.video}`);
        assert.ok(existsSync(data.keyframes), `keyframes exist: ${data.keyframes}`);
        assert.isAbove(data.durationMs, 0);
        assert.isAtLeast(data.renderMs, 0);
        assert.strictEqual(data.outputs.length, 1);
        const img = res.content.find((c) => c.type === "image") as {
          type: "image";
          data: Uint8Array;
          mimeType: string;
        };
        assert.ok(img, "screenplay_render returns keyframe sheet JPEG");
        assert.strictEqual(img.mimeType, "image/jpeg");
        assert.strictEqual(Buffer.from(img.data).toString("hex", 0, 2), "ffd8");
        // Draft with default saveLook does not persist renderConfig.
        assert.isUndefined(
          JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).renderConfig,
        );

        // Full render with saveLook: false leaves manifest.json renderConfig untouched.
        const unsaved = yield* callTool(tool("screenplay_render"), {
          dir,
          out: join(dir, "unsaved.mp4"),
          config: { frame: { padding: 16 } },
          saveLook: false,
        });
        assert.isNotTrue(unsaved.isError, (unsaved.content[0] as { text: string }).text);
        assert.ok(existsSync(join(dir, "unsaved.mp4")));
        assert.isUndefined(
          JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).renderConfig,
        );
      }).pipe(Effect.provide(RenderLayer)),
  );
});
