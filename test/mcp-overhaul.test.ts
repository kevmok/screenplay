import { afterAll, assert, it } from "@effect/vitest";
import { createCanvas, Image } from "@napi-rs/canvas";
import { Effect, Fiber, Queue, Schema } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RenderLayer } from "../src/compositor/render.js";
import { McpTools, TOOLS } from "../src/mcp.js";
import { jobError, reports } from "../src/mcp-reports.js";
import { TakeResources } from "../src/mcp-resources.js";
import {
  clearScriptState,
  clearSession,
  profileFor,
  readScriptState,
  sessionPort,
  writeScriptState,
} from "../src/runner/session-store.js";
import { manifest } from "./helpers.js";

const root = mkdtempSync(join(tmpdir(), "screenplay-mcp-overhaul-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function take(name: string) {
  const dir = join(root, name);
  mkdirSync(join(dir, "frames"), { recursive: true });
  const m = manifest([{ type: "step", t: 0, name: "click" }], {
    config: {
      viewport: { width: 320, height: 180, deviceScaleFactor: 1 },
      output: { width: 320, height: 180, fps: 10 },
      frame: { padding: 8 },
    },
  });
  const canvas = createCanvas(320, 180);
  const ctx = canvas.getContext("2d");
  for (const color of ["red", "blue"]) {
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 320, 180);
    writeFileSync(join(dir, "frames", color + ".jpg"), canvas.toBuffer("image/jpeg"));
  }
  m.frames = [
    { file: "red.jpg", t: 0 },
    { file: "blue.jpg", t: 2000 },
  ];
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(m));
  return dir;
}

const client = (legacy = false) =>
  McpTest.makeClient(McpTools("all"), {
    protocols: [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25],
    protocolVersion: legacy ? "2025-11-25" : "2026-07-28",
  });

it.live("lists all hints, typed output schemas and a resource template over both protocols", () =>
  Effect.gen(function* () {
    const previous = process.env.SCREENPLAY_SESSION_FILE;
    process.env.SCREENPLAY_SESSION_FILE = join(root, "stop.json");
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (previous === undefined) delete process.env.SCREENPLAY_SESSION_FILE;
        else process.env.SCREENPLAY_SESSION_FILE = previous;
      }),
    );
    for (const legacy of [true, false]) {
      const mcp = yield* client(legacy);
      const { tools } = yield* mcp.listTools();
      assert.lengthOf(tools, TOOLS.length);
      for (const tool of tools) {
        const expected = TOOLS.find((t) => t.name === tool.name)!;
        assert.deepStrictEqual({ ...tool.annotations }, expected.annotations);
        assert.strictEqual(!!tool.outputSchema, "outputSchema" in expected);
      }
      assert.isTrue(tools.find((t) => t.name === "screenplay_frame")?.annotations?.readOnlyHint);
      assert.isTrue(tools.find((t) => t.name === "screenplay_edits")?.annotations?.destructiveHint);
      assert.isFalse(tools.find((t) => t.name === "screenplay_render")?.annotations?.openWorldHint);
      assert.isTrue(tools.find((t) => t.name === "screenplay_stop")?.annotations?.idempotentHint);
      const templates = yield* mcp.listResourceTemplates();
      assert.equal(
        templates.resourceTemplates[0].uriTemplate,
        "screenplay://take/{takeName}/{artifact}",
      );
      for (const name of Object.keys(reports)) {
        const tool = tools.find((t) => t.name === "screenplay_" + name)!;
        assert.equal(tool.outputSchema?.type, "object");
        const result = yield* mcp.callTool({
          name: tool.name,
          arguments: name === "stop" ? {} : { dir: false },
        });
        if (name === "stop") assert.isTrue(Schema.is(reports.stop)(result.structuredContent));
        else {
          assert.isTrue(result.isError);
          assert.isTrue(
            Schema.is(
              Schema.Struct({
                ok: Schema.Literal(false),
                error: Schema.Struct({ message: Schema.String }),
              }),
            )(result.structuredContent),
          );
        }
      }
    }
  }).pipe(Effect.scoped, Effect.provide(RenderLayer)),
);

it.live("publishes readable take artifacts and keeps image inlining optional", () =>
  Effect.gen(function* () {
    const mcp = yield* client();
    const dir = take("take #1");
    const shot = readFileSync(join(dir, "frames", "blue.jpg"));
    writeFileSync(join(dir, "steps.jpg"), shot);
    const edits = yield* mcp.callTool({
      name: "screenplay_edits",
      arguments: { dir, preview: true, inlineImages: false },
    });
    assert.isFalse(edits.isError);
    assert.deepStrictEqual(
      edits.content.map((c) => c.type),
      ["text"],
    );
    const result = Schema.decodeUnknownSync(reports.edits)(edits.structuredContent);
    assert.isFalse(result.saved);
    const read = (name: string) =>
      mcp.readResource({ uri: result.resources!.find((uri) => uri.endsWith("/" + name))! });
    const steps = (yield* read("steps.jpg")).contents[0];
    assert.isTrue("blob" in steps && Buffer.from(steps.blob).equals(shot));
    const preview = (yield* read("preview-sheet.jpg")).contents[0];
    assert.equal(preview.mimeType, "image/jpeg");
    const warnings = (yield* read("warnings")).contents[0];
    assert.isTrue("text" in warnings && warnings.text === JSON.stringify(result.warnings ?? []));
    const json = (yield* read("manifest.json")).contents[0];
    assert.isTrue("text" in json && json.text === readFileSync(join(dir, "manifest.json"), "utf8"));
    for (const name of ["frame", "preview_sheet"] as const) {
      const r = yield* mcp.callTool({ name: "screenplay_" + name, arguments: { dir, at: 1 } });
      assert.isTrue(Schema.is(reports[name])(r.structuredContent));
      assert.deepStrictEqual(
        r.content.map((c) => c.type),
        ["text", "image"],
      );
      const { resources } = Schema.decodeUnknownSync(
        Schema.Struct({ resources: Schema.Array(Schema.String) }),
      )(r.structuredContent);
      const uri = resources.find((u) =>
        u.endsWith(name === "frame" ? "frame-1s.png" : "preview-sheet.jpg"),
      )!;
      const item = (yield* mcp.readResource({ uri })).contents[0];
      assert.isTrue(
        "blob" in item &&
          r.content[1].type === "image" &&
          Buffer.from(item.blob).equals(r.content[1].data),
      );
    }
    const uri = result.resources![0].replace(/manifest.json$/, "frames%2Fblue.jpg");
    assert.isTrue((yield* Effect.result(mcp.readResource({ uri })))._tag === "Failure");
  }).pipe(Effect.scoped, Effect.provide(RenderLayer)),
);

it.live(
  "streams ordered progress with token zero before returning a render, then resolves its keyframe URI",
  () =>
    Effect.gen(function* () {
      const mcp = yield* client(true);
      const dir = take("progress");
      const rendering = yield* Effect.forkChild(
        mcp.callTool({
          name: "screenplay_render",
          arguments: { dir, draft: true, inlineImages: false },
          _meta: { progressToken: 0 },
        }),
      );
      const first = yield* Queue.take(mcp.notifications);
      assert.equal(first.method, "notifications/progress");
      const rendered = yield* Fiber.join(rendering);
      const events = [first, ...(yield* Queue.takeAll(mcp.notifications))].flatMap((n) =>
        n.method === "notifications/progress" ? [n.payload] : [],
      );
      assert.isTrue(events.every((e, i) => e.progressToken === 0 && e.progress === i + 1));
      assert.isTrue(events.some((e) => e.message?.includes("Rendering frame")));
      assert.equal(events.at(-1)?.message, "Finished");
      const result = Schema.decodeUnknownSync(reports.render)(rendered.structuredContent);
      assert.isTrue(result.ok);
      assert.deepStrictEqual(
        rendered.content.map((c) => c.type),
        ["text"],
      );
      const uri = result.resources!.find((u) => u.endsWith("/keyframes.jpg"))!;
      const item = (yield* mcp.readResource({ uri })).contents[0];
      assert.isTrue(
        "blob" in item && Buffer.from(item.blob).equals(readFileSync(result.keyframes!)),
      );
      yield* mcp.callTool({ name: "screenplay_render", arguments: { dir, config: "{" } });
      assert.equal(yield* Queue.size(mcp.notifications), 0);
    }).pipe(Effect.scoped, Effect.provide(RenderLayer)),
);

it.live(
  "reports record startup failures with progress and render errors with the last available frame",
  () =>
    Effect.gen(function* () {
      const mcp = yield* client();
      const record = yield* mcp.callTool({
        name: "screenplay_record",
        arguments: { file: join(root, "absent.ts") },
        _meta: { progressToken: "take-1" },
      });
      assert.isTrue(record.isError);
      const failure = Schema.decodeUnknownSync(jobError)(record.structuredContent);
      assert.equal(failure.code, "ScenarioLoadError");
      assert.isNull(failure.failedStep);
      assert.isNull(failure.partialTakeDir);
      assert.include(failure.logTail, "absent.ts");
      assert.include(failure.suggestedRetry, "screenplay_record");
      const events = yield* Queue.takeAll(mcp.notifications);
      assert.isTrue(
        events.some(
          (n) => n.method === "notifications/progress" && n.payload.progressToken === "take-1",
        ),
      );
      const dir = take("failed");
      for (const inlineImages of [true, false]) {
        const r = yield* mcp.callTool({
          name: "screenplay_render",
          arguments: { dir, inlineImages, config: { edits: [{ cut: true, at: 10, until: 12 }] } },
        });
        assert.isTrue(r.isError);
        const detail = Schema.decodeUnknownSync(jobError)(r.structuredContent);
        assert.equal(detail.partialTakeDir, dir);
        assert.equal(detail.code, "RenderError");
        assert.include(detail.suggestedRetry, "screenplay_render");
        assert.isTrue(existsSync(detail.failureFrame!));
        const shot = r.content.find((c) => c.type === "image");
        assert.equal(!!shot, inlineImages);
        if (shot)
          assert.isTrue(
            Buffer.from(shot.data).equals(readFileSync(join(dir, "frames", "blue.jpg"))),
          );
      }
    }).pipe(Effect.scoped, Effect.provide(RenderLayer)),
);

it.effect(
  "reads prior takes by name but rejects traversal, symlinks, raw frames and arbitrary files",
  () =>
    Effect.gen(function* () {
      const dir = take("prior");
      const resources = new TakeResources(root);
      const base = "screenplay://take/prior/";
      symlinkSync(join(dir, "manifest.json"), join(dir, "steps.jpg"));
      symlinkSync(dir, join(root, "alias"));
      assert.equal(
        (yield* resources.read(base + "manifest.json")).contents[0].mimeType,
        "application/json",
      );
      for (const uri of [
        base + "steps.jpg",
        base + "frames/red.jpg",
        base + "%2e%2e%2fmanifest.json",
        base + "secret",
        "screenplay://take/alias/manifest.json",
        "screenplay://take/../manifest.json",
      ]) {
        assert.equal((yield* Effect.flip(resources.read(uri)))._tag, "InvalidParams");
      }
    }),
);

it("derives stable, distinct workspace ports and honors valid overrides including 9222", () => {
  const workspace = "/worktrees/screenplay";
  const a = sessionPort(workspace, "");
  assert.equal(a, sessionPort(join(workspace, "x", ".."), "invalid"));
  assert.notEqual(a, sessionPort(join(workspace, "branch"), ""));
  assert.equal(a, sessionPort(workspace, "65536"));
  assert.equal(sessionPort(root, "9322"), 9322);
  assert.equal(sessionPort(root, "9222"), 9222);
  assert.equal(profileFor(9222), "/tmp/screenplay-session");
  assert.equal(profileFor(a), `/tmp/screenplay-session-${a}`);
});

it("persists plain script data across daemon cleanup and isolates session files", () => {
  const file = join(root, "state", "session.json");
  const state = { selected: 3, history: [{ title: "Checkout" }] };
  writeScriptState(state, file);
  clearSession(file);
  assert.deepStrictEqual(readScriptState(file), state);
  assert.deepStrictEqual(readScriptState(join(root, "state", "other.json")), {});
  assert.throws(() => writeScriptState({ id: 1n }, file));
  assert.deepStrictEqual(readScriptState(file), state);
  writeFileSync(file + ".state.json", "[1,2,3]");
  assert.throws(() => readScriptState(file), /Cannot load script state/);
  clearScriptState(file);
  assert.deepStrictEqual(readScriptState(file), {});
});

it.live("redacts a failure image before it is available to a URI-only client", () =>
  Effect.gen(function* () {
    const dir = take("masked");
    const canvas = createCanvas(320, 180);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, 320, 180);
    ctx.fillStyle = "black";
    ctx.fillRect(10, 10, 15, 15);
    writeFileSync(join(dir, "frames", "blue.jpg"), canvas.toBuffer("image/jpeg"));
    const mcp = yield* client();
    const result = yield* mcp.callTool({
      name: "screenplay_render",
      arguments: {
        dir,
        draft: true,
        out: "bad.gif",
        inlineImages: false,
        config: {
          redact: { style: "solid", boxes: [{ box: { x: 0, y: 0, width: 80, height: 80 } }] },
        },
      },
    });
    assert.isTrue(result.isError);
    const report = Schema.decodeUnknownSync(
      Schema.Struct({ resources: Schema.Array(Schema.String) }),
    )(result.structuredContent);
    const uri = report.resources.find((u) => u.endsWith("/failure.jpg"))!;
    const item = (yield* mcp.readResource({ uri })).contents[0];
    assert.ok("blob" in item);
    const image = new Image();
    image.src = Buffer.from(item.blob);
    ctx.drawImage(image, 0, 0);
    assert.isAbove(ctx.getImageData(16, 16, 1, 1).data[0], 200);
  }).pipe(Effect.scoped, Effect.provide(RenderLayer)),
);
