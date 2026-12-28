import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterEach, describe, test } from "vitest";
import {
  buildSummaryReport,
  clearRecordedTakes,
  compileTraceToScenario,
  convertSelector,
  createRecordingProxy,
  createScreenplayReporter,
  demo,
  formatSummaryMarkdown,
  formatTarget,
  importTraceFile,
  inferStartRecordingIndex,
  isDemoActive,
  isScreenplayRecordEnabled,
  parseTraceActions,
  readTraceZip,
  runWithDemo,
  SCREENPLAY_TAKE_ATTACHMENT,
  SCREENPLAY_TAKE_CONTENT_TYPE,
  synthesizeCursorEvents,
  synthesizeTypingEvents,
  type DemoController,
  type ProxyRecorder,
} from "../src/playwright/index.js";

/** Build a valid minimal ZIP buffer (stored or deflated entries) for unit tests. */
function makeZip(files: Array<{ name: string; content: string; deflate?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, "utf8");
    const raw = Buffer.from(file.content, "utf8");
    const method = file.deflate ? 8 : 0;
    const data = file.deflate ? deflateRawSync(raw) : raw;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14); // CRC not checked by trace reader
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, data);
    centralParts.push(central);
    offset += local.length + data.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

describe("isScreenplayRecordEnabled", () => {
  const original = process.env.SCREENPLAY_RECORD;
  afterEach(() => {
    if (original === undefined) delete process.env.SCREENPLAY_RECORD;
    else process.env.SCREENPLAY_RECORD = original;
  });

  test("honors SCREENPLAY_RECORD env gating and explicit overrides", () => {
    delete process.env.SCREENPLAY_RECORD;
    assert.strictEqual(isScreenplayRecordEnabled(), false);
    assert.strictEqual(isScreenplayRecordEnabled({ enabled: true }), true);
    assert.strictEqual(isScreenplayRecordEnabled({ record: true }), true);

    process.env.SCREENPLAY_RECORD = "1";
    assert.strictEqual(isScreenplayRecordEnabled(), true);
    assert.strictEqual(isScreenplayRecordEnabled({ enabled: false }), false);

    process.env.SCREENPLAY_RECORD = "true";
    assert.strictEqual(isScreenplayRecordEnabled(), true);
    assert.strictEqual(isScreenplayRecordEnabled({ record: false }), false);

    process.env.SCREENPLAY_RECORD = "0";
    assert.strictEqual(isScreenplayRecordEnabled(), false);
  });
});

describe("@demo annotations", () => {
  test("all helpers act as zero-cost no-ops when recording is inactive", async () => {
    assert.strictEqual(isDemoActive(), false);
    await demo.caption("Hello");
    await demo.spotlight("button");
    await demo.spotlightOff();
    await demo.callout("button", "Click here");
    await demo.calloutOff("button");
    await demo.say("Narration");
    await demo.zoom("form");
    await demo.zoomOut();
    await demo.recordFromHere();
    await demo.redact(".secret");

    let cutRan = false;
    await demo.cut(() => {
      cutRan = true;
    });
    assert.strictEqual(cutRan, true);

    await demo.cut();

    const seeded = await demo.seed(async () => ({ userId: 42 }));
    assert.deepStrictEqual(seeded, { userId: 42 });
  });

  test("forwards every annotation helper to the active DemoController", async () => {
    const calls: string[] = [];
    const controller: DemoController = {
      caption: async (text) => {
        calls.push(`caption:${String(text)}`);
      },
      spotlight: async (target) => {
        calls.push(`spotlight:${String(target)}`);
      },
      spotlightOff: async () => {
        calls.push("spotlightOff");
      },
      callout: async (target, text) => {
        calls.push(`callout:${String(target)}:${text}`);
      },
      calloutOff: async (target) => {
        calls.push(`calloutOff:${String(target ?? "*")}`);
      },
      say: async (text) => {
        calls.push(`say:${text}`);
      },
      zoom: async (target) => {
        calls.push(`zoom:${String(target)}`);
      },
      zoomOut: async () => {
        calls.push("zoomOut");
      },
      recordFromHere: async () => {
        calls.push("recordFromHere");
      },
      cut: async (fn) => {
        calls.push("cut:start");
        if (fn) await fn();
        calls.push("cut:end");
      },
      redact: async (target) => {
        calls.push(`redact:${String(target)}`);
      },
      seed: async (fn) => {
        calls.push("seed:start");
        const val = await fn();
        calls.push("seed:end");
        return val;
      },
    };

    const result = await runWithDemo(controller, async () => {
      assert.strictEqual(isDemoActive(), true);
      await demo.recordFromHere();
      const seeded = await demo.seed(async () => "seeded-value");
      await demo.caption("Welcome");
      await demo.spotlight("#hero");
      await demo.callout("#cta", "Start here");
      await demo.say("Narrating this step");
      await demo.zoom("#panel");
      await demo.zoomOut();
      await demo.redact(".api-key");
      await demo.cut(async () => {
        calls.push("cut:body");
      });
      await demo.calloutOff("#cta");
      await demo.spotlightOff();
      return seeded;
    });

    assert.strictEqual(result, "seeded-value");
    assert.strictEqual(isDemoActive(), false);
    assert.deepStrictEqual(calls, [
      "recordFromHere",
      "seed:start",
      "seed:end",
      "caption:Welcome",
      "spotlight:#hero",
      "callout:#cta:Start here",
      "say:Narrating this step",
      "zoom:#panel",
      "zoomOut",
      "redact:.api-key",
      "cut:start",
      "cut:body",
      "cut:end",
      "calloutOff:#cta",
      "spotlightOff",
    ]);
  });
});

describe("motion synthesis & proxy event emission", () => {
  test("synthesizeCursorEvents emits curved Bezier mouse path", () => {
    const events = synthesizeCursorEvents({ x: 0, y: 0 }, { x: 400, y: 300 }, { duration: 300 });
    assert.ok(events.length > 5);
    assert.strictEqual(events[0]!.x, 0);
    assert.strictEqual(events[0]!.y, 0);
    assert.strictEqual(events.at(-1)!.x, 400);
    assert.strictEqual(events.at(-1)!.y, 300);

    // Midpoint should arc slightly off the straight line (y = 0.75 * x).
    const mid = events[Math.floor(events.length / 2)]!;
    const straightY = mid.x * 0.75;
    assert.ok(Math.abs(mid.y - straightY) > 1);
  });

  test("synthesizeTypingEvents masks characters when redacted", () => {
    const visible = synthesizeTypingEvents("hi!", { startT: 100, x: 10, y: 20, seed: 7 });
    assert.deepStrictEqual(
      visible.map((e) => e.key),
      ["h", "i", "!"],
    );
    assert.strictEqual(visible[0]!.source, "type");
    assert.ok(visible[2]!.t > visible[0]!.t);

    const hidden = synthesizeTypingEvents("secret", { hidden: true });
    assert.ok(hidden.every((e) => e.key === "•" && e.show === false));
  });

  test("createRecordingProxy intercepts page and chained locator calls", async () => {
    const log: string[] = [];
    const recorder: ProxyRecorder = {
      goto: async (url, _opts, raw) => {
        log.push(`goto:${url}`);
        return raw?.();
      },
      click: async (target, _opts, raw) => {
        log.push(`click:${String(target)}`);
        await raw?.();
      },
      dblclick: async (target, _opts, raw) => {
        log.push(`dblclick:${String(target)}`);
        await raw?.();
      },
      hover: async (target, _opts, raw) => {
        log.push(`hover:${String(target)}`);
        await raw?.();
      },
      fill: async (target, value, _opts, raw) => {
        log.push(`fill:${String(target)}=${value}`);
        await raw?.();
      },
      type: async (target, text, _opts, raw) => {
        log.push(`type:${String(target)}=${text}`);
        await raw?.();
      },
      press: async (target, key, _opts, raw) => {
        log.push(`press:${String(target)}:${key}`);
        await raw?.();
      },
      check: async (target, _opts, raw) => {
        log.push(`check:${String(target)}`);
        await raw?.();
      },
      uncheck: async (target, _opts, raw) => {
        log.push(`uncheck:${String(target)}`);
        await raw?.();
      },
      selectOption: async (target, values, _opts, raw) => {
        log.push(`selectOption:${String(target)}=${String(values)}`);
        return (await raw?.()) ?? [];
      },
    };

    const makeLocator = (name: string) => ({
      name,
      toString: () => name,
      getByRole: (role: string, opts?: { name?: string }) =>
        makeLocator(`${name}>${role}:${opts?.name ?? ""}`),
      first: () => makeLocator(`${name}:first`),
      click: async () => {},
      dblclick: async () => {},
      hover: async () => {},
      fill: async () => {},
      type: async () => {},
      press: async () => {},
      check: async () => {},
      uncheck: async () => {},
      selectOption: async (v: unknown) => [String(v)],
    });

    const targetPage = {
      goto: async (url: string) => url,
      click: async () => {},
      dblclick: async () => {},
      hover: async () => {},
      fill: async () => {},
      type: async () => {},
      press: async () => {},
      check: async () => {},
      uncheck: async () => {},
      selectOption: async (v: unknown) => [String(v)],
      getByRole: (role: string, opts?: { name?: string }) =>
        makeLocator(`${role}:${opts?.name ?? ""}`),
      locator: (sel: string) => makeLocator(sel),
    };

    const proxy = createRecordingProxy(targetPage, recorder);
    await proxy.goto("http://localhost:3000");
    await proxy.getByRole("button", { name: "Save" }).first().click();
    await proxy.locator("input[name=email]").fill("dev@example.com");
    await proxy.locator("input[name=email]").press("Enter");
    await proxy.locator("#agree").check();
    await proxy.locator("select").selectOption("pro");
    await proxy.hover("#help");
    await proxy.dblclick("#title");
    await proxy.type("#note", "ok");

    assert.deepStrictEqual(log, [
      "goto:http://localhost:3000",
      "click:button:Save:first",
      "fill:input[name=email]=dev@example.com",
      "press:input[name=email]:Enter",
      "check:#agree",
      "selectOption:select=pro",
      "hover:#help",
      "dblclick:#title",
      "type:#note=ok",
    ]);
  });
});

describe("trace-to-scenario compiler", () => {
  test("converts Playwright internal selectors to idiomatic screenplay targets", () => {
    const role = convertSelector('internal:role=button[name="Create project"i]');
    assert.deepStrictEqual(role, { kind: "role", role: "button", name: "Create project" });
    assert.strictEqual(formatTarget(role), '{ role: "button", name: "Create project" }');

    const exactRole = convertSelector('internal:role=link[name="Docs"s] >> nth=1');
    assert.deepStrictEqual(exactRole, {
      kind: "role",
      role: "link",
      name: "Docs",
      exact: true,
      nth: 2,
    });

    const unquotedRole = convertSelector("role=button[name=Save]");
    assert.deepStrictEqual(unquotedRole, { kind: "role", role: "button", name: "Save" });

    const text = convertSelector('internal:text="Get started"i');
    assert.deepStrictEqual(text, { kind: "text", text: "Get started" });
    assert.strictEqual(formatTarget(text), '{ text: "Get started" }');

    const label = convertSelector('internal:label="Work email"i', "fill");
    assert.deepStrictEqual(label, { kind: "label", label: "Work email", role: "textbox" });
    assert.strictEqual(formatTarget(label), '{ role: "textbox", name: "Work email" }');

    const testId = convertSelector('internal:testid=[data-testid="submit-btn"s]');
    assert.strictEqual(formatTarget(testId), '"[data-testid=\\"submit-btn\\"]"');

    const css = convertSelector("#main .card button.primary");
    assert.deepStrictEqual(css, { kind: "css", selector: "#main .card button.primary" });
  });

  test("strips failed attempts and retry duplicates and detects auth setup", () => {
    const entries = [
      {
        type: "before",
        callId: "1",
        apiName: "page.goto",
        params: { url: "https://app.test/login" },
        startTime: 0,
      },
      { type: "after", callId: "1", endTime: 100 },
      {
        type: "before",
        callId: "2",
        apiName: "locator.fill",
        params: { selector: 'internal:label="Email"i', value: "a@b.com" },
        startTime: 150,
      },
      { type: "after", callId: "2", error: { message: "strict mode violation" } },
      {
        type: "before",
        callId: "3",
        apiName: "locator.fill",
        params: { selector: 'internal:label="Email"i', value: "a@b.com" },
        startTime: 200,
      },
      { type: "after", callId: "3", endTime: 260 },
      {
        type: "before",
        callId: "4",
        apiName: "locator.fill",
        params: { selector: 'internal:label="Email"i', value: "a@b.com" },
        startTime: 400,
      },
      { type: "after", callId: "4", endTime: 450 },
      {
        type: "before",
        callId: "5",
        apiName: "locator.fill",
        params: { selector: 'input[type="password"]', value: "secret" },
        startTime: 500,
      },
      { type: "after", callId: "5", endTime: 540 },
      {
        type: "before",
        callId: "6",
        apiName: "locator.click",
        params: { selector: 'internal:role=button[name="Sign in"i]' },
        startTime: 600,
      },
      { type: "after", callId: "6", endTime: 800 },
      {
        type: "before",
        callId: "7",
        apiName: "expect.toBeVisible",
        params: { selector: "#home" },
        startTime: 850,
      },
      { type: "after", callId: "7", endTime: 900 },
      {
        type: "before",
        callId: "8",
        apiName: "locator.click",
        params: { selector: 'internal:role=button[name="New project"i]' },
        startTime: 1000,
      },
      { type: "after", callId: "8", endTime: 1200 },
    ];

    const { actions, droppedRetries } = parseTraceActions(entries);
    assert.strictEqual(droppedRetries, 2);
    assert.strictEqual(actions.length, 5);
    assert.strictEqual(inferStartRecordingIndex(actions), 4);
  });

  test("compiles synthetic deflated trace.zip into defineScenario TypeScript", () => {
    const traceLines = [
      JSON.stringify({
        type: "before",
        callId: "c1",
        apiName: "page.goto",
        params: { url: "http://localhost:3000/login" },
        startTime: 10,
      }),
      JSON.stringify({ type: "after", callId: "c1", endTime: 120 }),
      JSON.stringify({
        type: "before",
        callId: "c2",
        apiName: "locator.fill",
        params: { selector: 'input[name="password"]', value: "hunter2" },
        startTime: 200,
      }),
      JSON.stringify({ type: "after", callId: "c2", endTime: 260 }),
      JSON.stringify({
        type: "before",
        callId: "c3",
        apiName: "locator.click",
        params: { selector: 'internal:role=button[name="Log in"i]' },
        startTime: 300,
      }),
      JSON.stringify({ type: "after", callId: "c3", endTime: 480 }),
      JSON.stringify({
        type: "before",
        callId: "c4",
        apiName: "locator.click",
        params: { selector: 'internal:role=button[name="Create project"i]' },
        startTime: 700,
      }),
      JSON.stringify({ type: "after", callId: "c4", endTime: 900 }),
      JSON.stringify({
        type: "before",
        callId: "c5",
        apiName: "locator.fill",
        params: { selector: 'internal:label="Project name"i', value: "Atlas" },
        startTime: 1000,
      }),
      JSON.stringify({ type: "after", callId: "c5", endTime: 1200 }),
      JSON.stringify({
        type: "before",
        callId: "c6",
        apiName: "locator.click",
        params: { selector: 'internal:text="Save"i' },
        startTime: 1300,
      }),
      JSON.stringify({ type: "after", callId: "c6", endTime: 1500 }),
    ].join("\n");

    const stacksLines = JSON.stringify({
      callId: "c4",
      stack: [{ file: "/repo/tests/projects.spec.ts", line: 18 }],
    });

    const zip = makeZip([
      { name: "0-trace.trace", content: traceLines, deflate: true },
      { name: "0-trace.stacks", content: stacksLines, deflate: false },
    ]);

    const archive = readTraceZip(zip);
    assert.deepStrictEqual(archive.files, ["0-trace.stacks", "0-trace.trace"]);
    assert.strictEqual(archive.stacksByCallId.get("c4"), "projects.spec.ts:18");

    const compiled = compileTraceToScenario(zip, { name: "create-project" });
    assert.strictEqual(compiled.scenarioName, "create-project");
    assert.strictEqual(compiled.startRecordingAtIndex, 3);
    assert.ok(compiled.code.includes("defineScenario("));
    assert.ok(compiled.code.includes('name: "create-project"'));
    assert.ok(compiled.code.includes("await s.wait(800);"));
    assert.ok(compiled.code.includes("// Setup / auth steps above stay off camera."));
    assert.ok(compiled.code.includes("await s.startRecording();"));
    assert.ok(compiled.code.includes('{ role: "button", name: "Create project" }'));
    assert.ok(compiled.code.includes('{ role: "textbox", name: "Project name" }'));
    assert.ok(compiled.code.includes('{ text: "Save" }'));
    assert.ok(compiled.code.includes("// from projects.spec.ts:18"));
    assert.ok(compiled.code.includes("// await s.caption("));
    assert.ok(compiled.code.includes("// await s.callout("));

    const dir = mkdtempSync(join(tmpdir(), "screenplay-trace-"));
    try {
      const zipPath = join(dir, "sample.zip");
      const outPath = join(dir, "demo.ts");
      writeFileSync(zipPath, zip);
      importTraceFile(zipPath, outPath, { name: "file-demo", captionSlots: false });
      assert.ok(existsSync(outPath));
      const written = readFileSync(outPath, "utf8");
      assert.ok(written.includes('name: "file-demo"'));
      assert.ok(!written.includes("// await s.caption("));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ScreenplayReporter", () => {
  test("collects test attachments and writes summary JSON and Markdown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "screenplay-reporter-"));
    try {
      const reporter = createScreenplayReporter({
        summaryDir: dir,
        render: false,
      });
      reporter.onBegin();
      reporter.onTestEnd(
        {
          title: "creates project",
          titlePath: () => ["projects", "creates project"],
        },
        {
          status: "passed",
          duration: 3200,
          attachments: [
            {
              name: SCREENPLAY_TAKE_ATTACHMENT,
              contentType: SCREENPLAY_TAKE_CONTENT_TYPE,
              body: Buffer.from(
                JSON.stringify({
                  name: "create-project",
                  title: "projects › creates project",
                  outDir: "/tmp/take-1",
                  manifestPath: "/tmp/take-1/manifest.json",
                  durationMs: 3200,
                  frames: 96,
                  createdAt: "2026-01-01T00:00:00.000Z",
                }),
              ),
            },
          ],
        },
      );

      const summary = await reporter.onEnd({ status: "passed" });
      assert.strictEqual(summary.totalTakes, 1);
      assert.strictEqual(summary.takes[0]!.name, "create-project");

      const jsonPath = join(dir, "screenplay-summary.json");
      const mdPath = join(dir, "screenplay-summary.md");
      assert.ok(existsSync(jsonPath));
      assert.ok(existsSync(mdPath));

      const md = readFileSync(mdPath, "utf8");
      assert.ok(md.includes("### Screenplay Demos"));
      assert.ok(md.includes("projects › creates project"));
      assert.ok(md.includes("3.2s"));
      assert.ok(md.includes("96"));

      const empty = buildSummaryReport([], { suiteStatus: "passed" });
      assert.ok(formatSummaryMarkdown(empty).includes("No `@demo` takes recorded"));
      clearRecordedTakes();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
