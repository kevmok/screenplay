import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildHumanScenario,
  coalesceHumanEvents,
  humanTargetFromMeta,
  HumanRawEvent,
  isSensitiveField,
  type HumanElementMeta,
} from "../src/authoring/capture-human.js";
import {
  canRestoreCheckpoint,
  checkpointCacheDir,
  findCheckpoint,
  hashPrefixSteps,
  hashStorageState,
  loadPrefixSnapshot,
  matchesFromStep,
  readCheckpointStore,
  savePrefixSnapshot,
  stitchCaptureState,
  writeCheckpointEntry,
  type CheckpointEntry,
} from "../src/authoring/checkpoints.js";
import {
  classifyScenarioChange,
  formatFailureContext,
  snapshotScenarioFiles,
} from "../src/authoring/dev-watch.js";
import {
  boxIoU,
  createUnifiedDiff,
  evaluateHealSafety,
  patchTargetInSource,
  rankHealCandidates,
} from "../src/authoring/heal.js";
import { collectLocalImportGraph, importScenario } from "../src/load-scenario.js";
import { classifyPageKind } from "../src/resolver.js";

const tmp = () => mkdtempSync(join(tmpdir(), "screenplay-authoring-dx-"));

const field = (overrides: Partial<HumanElementMeta> = {}): HumanElementMeta => ({
  tag: "INPUT",
  role: "textbox",
  name: "Project name",
  nameFrom: "label",
  inputType: "text",
  ...overrides,
});

describe("capture-human", () => {
  it("coalesces typing bursts, drops redundant focus click, merges scrolls, and respects undo", () => {
    const events: HumanRawEvent[] = [
      { kind: "navigate", t: 10, url: "http://localhost:3000" },
      { kind: "control", t: 20, action: "start" },
      { kind: "click", t: 30, url: "http://localhost:3000", target: field() },
      { kind: "input", t: 40, url: "http://localhost:3000", target: field(), value: "a" },
      { kind: "input", t: 50, url: "http://localhost:3000", target: field(), value: "ac" },
      { kind: "input", t: 60, url: "http://localhost:3000", target: field(), value: "acme-app" },
      { kind: "scroll", t: 70, url: "http://localhost:3000", dx: 0, dy: 120 },
      { kind: "scroll", t: 80, url: "http://localhost:3000", dx: 0, dy: 180 },
      {
        kind: "click",
        t: 90,
        url: "http://localhost:3000",
        target: { tag: "BUTTON", role: "button", name: "Wrong", nameFrom: "content" },
      },
      { kind: "control", t: 95, action: "undo" },
      {
        kind: "click",
        t: 100,
        url: "http://localhost:3000",
        target: {
          tag: "BUTTON",
          role: "button",
          name: "Create",
          nameFrom: "content",
          near: "acme-app",
          within: "#modal",
        },
      },
      { kind: "control", t: 110, action: "zoom" },
      { kind: "control", t: 120, action: "caption", text: "Created project" },
      { kind: "control", t: 130, action: "stop" },
    ];

    const steps = coalesceHumanEvents(events);
    assert.deepStrictEqual(
      steps.map((s) => s.kind),
      ["startRecording", "type", "scroll", "click", "zoom", "caption", "stopRecording"],
    );
    const typed = steps[1];
    assert.strictEqual(typed.kind, "type");
    assert.strictEqual(typed.value, "acme-app");
    assert.strictEqual(typed.sensitive, false);

    const scrolled = steps[2];
    assert.strictEqual(scrolled.kind, "scroll");
    assert.strictEqual(scrolled.dy, 300);

    const clicked = steps[3];
    assert.strictEqual(clicked.kind, "click");
    assert.deepStrictEqual(clicked.target, {
      role: "button",
      name: "Create",
      near: "acme-app",
      within: "#modal",
    });
  });

  it("never retains values typed into password or secret inputs and emits placeholder comments", () => {
    const pw = field({ name: "Password", inputType: "password", fieldName: "password" });
    const token = field({ name: "API Token", inputType: "text", fieldName: "api_key" });
    assert.strictEqual(isSensitiveField(pw), true);
    assert.strictEqual(isSensitiveField(token), true);
    assert.strictEqual(isSensitiveField(field({ name: "Email", inputType: "email" })), false);

    const built = buildHumanScenario({
      name: "login-flow",
      startUrl: "http://localhost:3000/login",
      events: [
        { kind: "control", t: 1, action: "start" },
        { kind: "input", t: 2, url: "http://localhost:3000/login", target: pw, value: "s3cr3t!" },
        {
          kind: "input",
          t: 3,
          url: "http://localhost:3000/login",
          target: token,
          value: "sk-live-1234",
        },
      ],
    });

    assert.strictEqual(built.maskedCount, 2);
    assert.notInclude(built.source, "s3cr3t!");
    assert.notInclude(built.source, "sk-live-1234");
    assert.include(built.source, "Skipped sensitive/password input");
    assert.include(built.source, "defineScenario(");
    assert.include(built.source, "await s.startRecording();");
    assert.include(built.source, "await s.stopRecording();");
  });

  it("maps accessible targets and falls back to coordinates only on canvas", () => {
    assert.deepStrictEqual(
      humanTargetFromMeta({
        tag: "BUTTON",
        role: "button",
        name: "Deploy",
        nameFrom: "content",
        near: "prod",
        within: "main",
        x: 100,
        y: 200,
      }),
      { role: "button", name: "Deploy", near: "prod", within: "main" },
    );
    assert.deepStrictEqual(
      humanTargetFromMeta({
        tag: "CANVAS",
        role: "canvas",
        name: "",
        nameFrom: "none",
        isCanvas: true,
        x: 412.6,
        y: 198.2,
      }),
      { x: 413, y: 198 },
    );
  });

  it("decodes valid raw events and rejects invalid payloads via Schema", () => {
    const decode = Schema.decodeUnknownOption(HumanRawEvent);
    assert.isTrue(Option.isSome(decode({ kind: "scroll", t: 1, url: "http://x", dx: 0, dy: 50 })));
    assert.isTrue(Option.isNone(decode({ kind: "scroll", t: "nope", url: "http://x" })));
  });
});

describe("checkpoints", () => {
  it("hashes prefix steps deterministically and storageState independent of key order", () => {
    const h1 = hashPrefixSteps([
      { name: "goto", detail: "http://localhost:3000" },
      { name: "click", detail: "Sign in" },
    ]);
    const h2 = hashPrefixSteps([
      { name: "goto", detail: "http://localhost:3000" },
      { name: "click", detail: "Sign in" },
    ]);
    const h3 = hashPrefixSteps([
      { name: "goto", detail: "http://localhost:3000" },
      { name: "click", detail: "Log in" },
    ]);
    assert.strictEqual(h1, h2);
    assert.notStrictEqual(h1, h3);

    assert.strictEqual(
      hashStorageState({ origins: [], cookies: [{ a: 1, b: 2 }] }),
      hashStorageState({ cookies: [{ b: 2, a: 1 }], origins: [] }),
    );
  });

  it("persists, validates, looks up, and stitches prefix checkpoints cleanly", () => {
    const takeDir = tmp();
    const framesDir = join(takeDir, "frames");
    mkdirSync(framesDir, { recursive: true });
    writeFileSync(join(framesDir, "f000001-t100.jpg"), "frame-bytes");

    const state = { cookies: [{ name: "sid", value: "abc" }], origins: [] };
    const prefixHash = hashPrefixSteps([{ name: "goto", detail: "http://localhost:3000" }]);
    const entry: CheckpointEntry = {
      name: "logged-in",
      stepIndex: 2,
      prefixHash,
      url: "http://localhost:3000/dashboard",
      storageStateFile: "state-logged-in.json",
      storageStateHash: hashStorageState(state),
      timeMs: 1000,
      frameIndex: 1,
      eventIndex: 1,
      overlay: {
        cursor: { x: 100, y: 200 },
        manualZoomActive: false,
        recordingState: "recording",
        lastUrl: "http://localhost:3000/dashboard",
        stepIndex: 2,
      },
      createdAt: new Date().toISOString(),
    };

    writeCheckpointEntry(takeDir, entry, state);
    savePrefixSnapshot(
      takeDir,
      framesDir,
      entry,
      [{ file: "f000001-t100.jpg", t: 100 }],
      [{ type: "url", t: 50, url: "http://localhost:3000/dashboard" }],
    );

    const store = readCheckpointStore(takeDir);
    assert.strictEqual(findCheckpoint(store, "logged-in")?.stepIndex, 2);
    assert.strictEqual(findCheckpoint(store, 2)?.name, "logged-in");
    assert.strictEqual(findCheckpoint(store, "2")?.name, "logged-in");
    assert.strictEqual(matchesFromStep("logged-in", 2, "logged-in"), true);
    assert.strictEqual(matchesFromStep("2", 2), true);

    assert.deepStrictEqual(
      canRestoreCheckpoint(entry, {
        storeDir: checkpointCacheDir(takeDir),
        expectedPrefixHash: prefixHash,
        expectedUrl: "http://localhost:3000/dashboard/",
        expectedStorageStateHash: hashStorageState(state),
      }),
      { ok: true },
    );
    assert.strictEqual(
      canRestoreCheckpoint(entry, {
        storeDir: checkpointCacheDir(takeDir),
        expectedPrefixHash: "changed",
      }).ok,
      false,
    );
    assert.strictEqual(
      canRestoreCheckpoint(entry, {
        storeDir: checkpointCacheDir(takeDir),
        expectedUrl: "http://localhost:3000/other",
      }).ok,
      false,
    );

    const outFrames = join(takeDir, "restored-frames");
    const snap = loadPrefixSnapshot(takeDir, entry, outFrames);
    assert.isNotNull(snap);
    assert.strictEqual(snap!.frames.length, 1);

    const stitched = stitchCaptureState(
      { frames: snap!.frames, events: snap!.events, timeMs: 1000 },
      {
        frames: [{ file: "f000002-t100.jpg", t: 200 }],
        events: [{ type: "step", t: 250, name: "click" }],
        duration: 500,
      },
    );
    assert.strictEqual(stitched.duration, 1500);
    assert.deepStrictEqual(
      stitched.frames.map((f) => f.t),
      [100, 1200],
    );
    assert.deepStrictEqual(
      stitched.events.map((e) => e.t),
      [50, 1250],
    );
  });
});

describe("import graph and dev watch diffing", () => {
  it.effect(
    "discovers local imports recursively (including cycles) and checks helper session calls",
    () =>
      Effect.gen(function* () {
        const dir = tmp();
        mkdirSync(join(dir, "helpers"), { recursive: true });
        const entry = join(dir, "demo.ts");
        const helperA = join(dir, "helpers", "a.ts");
        const helperB = join(dir, "helpers", "b.ts");
        writeFileSync(
          entry,
          `// import { nope } from "./ignored.js";\nimport { a } from "./helpers/a.js";\nexport default { config: {}, run: async (s: any) => { await a(s); } };\n`,
        );
        writeFileSync(
          helperA,
          `import { b } from "./b.js";\nexport async function a(s: any) { await b(s); }\n`,
        );
        writeFileSync(
          helperB,
          `import { a } from "./a.js";\nexport async function b(s: any) { await s.waitForUrl("/x"); return a; }\n`,
        );

        const graph = collectLocalImportGraph(entry);
        assert.deepStrictEqual(graph.files, [entry, helperA, helperB]);

        const err = yield* Effect.flip(importScenario(entry));
        assert.strictEqual(err._tag, "ScenarioLoadError");
        assert.include(err.message, helperB);
        assert.include(err.message, "s.waitForUrl()");
        assert.include(err.message, "s.waitForURL()");
      }),
  );

  it("distinguishes look-only changes, step changes (with nearest checkpoint), and no-op edits", () => {
    const dir = tmp();
    const entry = join(dir, "demo.ts");
    const v1 = `import { defineScenario } from "screenplay-video";
export default defineScenario({ name: "demo", frame: { padding: 40 } }, async (s) => {
  await s.goto("http://localhost:3000");
  await s.checkpoint("home");
  await s.click({ role: "button", name: "Deploy" });
  await s.wait(500);
});
`;
    writeFileSync(entry, v1);
    const snap1 = snapshotScenarioFiles(entry);

    // Comment/whitespace-only change
    writeFileSync(entry, `${v1}\n// trailing comment\n`);
    const snapNoop = snapshotScenarioFiles(entry);
    assert.strictEqual(classifyScenarioChange(snap1, snapNoop).kind, "none");

    // Look/config-only change
    writeFileSync(entry, v1.replace("padding: 40", "padding: 80"));
    const snapLook = snapshotScenarioFiles(entry);
    assert.strictEqual(classifyScenarioChange(snap1, snapLook).kind, "look");

    // Step change after checkpoint "home"
    writeFileSync(entry, v1.replace('"Deploy"', '"Ship"'));
    const snapStep = snapshotScenarioFiles(entry);
    const diff = classifyScenarioChange(snap1, snapStep);
    assert.strictEqual(diff.kind, "steps");
    if (diff.kind === "steps") {
      assert.strictEqual(diff.checkpointName, "home");
      assert.strictEqual(diff.earliestLine, 5);
    }

    // Failure context includes offending line and nearby steps
    const ctx = formatFailureContext(new Error(`boom at ${entry}:5:3`), entry);
    assert.include(ctx, `Source (${entry}:5):`);
    assert.include(
      ctx,
      '>    5 |   await s.click({ role: "button", name: "Deploy" });'.replace("Deploy", "Ship"),
    );
    assert.include(ctx, "Nearby steps:");
  });
});

describe("heal", () => {
  it("classifies login, 404, error, and normal pages", () => {
    assert.strictEqual(classifyPageKind("http://app/login", ["Sign in"], ""), "login");
    assert.strictEqual(
      classifyPageKind("http://app/items/99", ["404"], "Page not found"),
      "not_found",
    );
    assert.strictEqual(
      classifyPageKind("http://app/dashboard", ["Oops"], "Something went wrong"),
      "error",
    );
    assert.strictEqual(
      classifyPageKind("http://app/dashboard", ["Projects"], "All projects"),
      "normal",
    );
  });

  it("computes IoU and ranks candidates using role, name, anchor, and previous box IoU", () => {
    assert.strictEqual(
      boxIoU({ x: 0, y: 0, width: 100, height: 50 }, { x: 0, y: 0, width: 100, height: 50 }),
      1,
    );
    assert.strictEqual(
      boxIoU({ x: 0, y: 0, width: 10, height: 10 }, { x: 100, y: 100, width: 10, height: 10 }),
      0,
    );

    const ranked = rankHealCandidates(
      { role: "button", name: "Create project", within: "main" },
      [
        {
          handle: "@e1",
          role: "link",
          name: "Settings",
          region: "nav",
          x: 10,
          y: 10,
          width: 80,
          height: 30,
          score: 0.1,
        },
        {
          handle: "@e2",
          role: "button",
          name: "Create new project",
          region: "main",
          x: 400,
          y: 200,
          width: 140,
          height: 40,
          score: 0.8,
        },
      ],
      { x: 402, y: 200, width: 138, height: 40 },
    );

    assert.strictEqual(ranked[0].candidate.handle, "@e2");
    assert.isAbove(ranked[0].iouScore, 0.9);
    assert.isAbove(ranked[0].confidence, 0.85);
    assert.isBelow(ranked[1].confidence, 0.25);

    const safe = evaluateHealSafety(ranked, { pageKind: "normal" });
    assert.strictEqual(safe.safe, true);
  });

  it("refuses login, 404, error, low-confidence, and ambiguous candidates", () => {
    const strong = rankHealCandidates({ role: "button", name: "Deploy" }, [
      {
        handle: "@e1",
        role: "button",
        name: "Deploy now",
        x: 0,
        y: 0,
        width: 80,
        height: 32,
        score: 0.8,
      },
    ]);
    assert.strictEqual(evaluateHealSafety(strong, { pageKind: "login" }).safe, false);
    assert.strictEqual(evaluateHealSafety(strong, { pageKind: "not_found" }).safe, false);
    assert.strictEqual(evaluateHealSafety(strong, { pageKind: "error" }).safe, false);
    assert.strictEqual(evaluateHealSafety([], { pageKind: "normal" }).safe, false);

    const low = rankHealCandidates({ role: "button", name: "Export CSV" }, [
      { handle: "@e1", role: "link", name: "Help", x: 0, y: 0, width: 40, height: 20, score: 0.1 },
    ]);
    assert.strictEqual(evaluateHealSafety(low, { pageKind: "normal" }).safe, false);

    const ambiguous = rankHealCandidates({ role: "button", name: "Save" }, [
      {
        handle: "@e1",
        role: "button",
        name: "Save draft",
        x: 0,
        y: 0,
        width: 80,
        height: 32,
        score: 0.7,
      },
      {
        handle: "@e2",
        role: "button",
        name: "Save copy",
        x: 100,
        y: 0,
        width: 80,
        height: 32,
        score: 0.7,
      },
    ]);
    const ambDecision = evaluateHealSafety(ambiguous, { pageKind: "normal" });
    assert.strictEqual(ambDecision.safe, false);
    if (!ambDecision.safe) assert.include(ambDecision.reason, "ambiguous");
  });

  it("patches target literals in source and generates a clean unified diff", () => {
    const original = [
      'import { defineScenario } from "screenplay-video";',
      "export default defineScenario(async (s) => {",
      '  await s.click({ role: "button", name: "Create project" });',
      '  await s.waitFor({ text: "Done" });',
      "});",
      "",
    ].join("\n");

    const hit = patchTargetInSource(
      original,
      { role: "button", name: "Create project" },
      { role: "button", name: "New project" },
    );
    assert.isNotNull(hit);
    assert.strictEqual(hit!.line, 3);
    assert.include(hit!.patched, '{ role: "button", name: "New project" }');

    const diff = createUnifiedDiff("/tmp/demo.ts", original, hit!.patched);
    assert.include(diff, "--- a/demo.ts");
    assert.include(diff, "+++ b/demo.ts");
    assert.include(diff, '-  await s.click({ role: "button", name: "Create project" });');
    assert.include(diff, '+  await s.click({ role: "button", name: "New project" });');
  });
});
