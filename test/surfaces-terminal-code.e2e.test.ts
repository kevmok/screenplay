import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import { defineScenario } from "../src/scenario.js";
import { recordScenario, dryRunScenario, type RecordResult } from "../src/runner/index.js";
import { renderRecording, type RenderResult } from "../src/compositor/render.js";

const dir = mkdtempSync(join(tmpdir(), "screenplay-surfaces-"));
const secret = "orchid-8712-sunrise";
const config = {
  viewport: { width: 800, height: 480, deviceScaleFactor: 1 },
  output: { width: 640, height: 360, fps: 15 },
  terminal: { cols: 64, rows: 16, env: { DEMO_KEY: secret }, secrets: { env: ["DEMO_KEY"] } },
  dryRun: { contactSheet: false },
};
let take: RecordResult, render: RenderResult;
let terminal = "",
  dom = "",
  code = "",
  cast = "",
  dry = "",
  interactive = "";
let status: number, scrollTop: number;
const marks: string[] = [];
let runningPid: number | undefined;
let pipeOutput = "";
let castFrames: string[] = [];
beforeAll(async () => {
  const file = join(dir, "session.cast");
  writeFileSync(
    file,
    [
      '{"version":3,"term":{"cols":64,"rows":16}}',
      '[0,"o","orchid-87"]',
      '[0.05,"o","12-sunrise"]',
      '[0,"m","done"]',
      '[0,"x","0"]',
    ].join("\n"),
  );
  take = await recordScenario(
    defineScenario(config, async (s) => {
      await s.startRecording();
      await s.terminal.run(
        process.platform === "win32"
          ? "echo %DEMO_KEY%"
          : `test -t 1 && stty size; printf '%s\\n' "$DEMO_KEY"`,
      );
      await s.terminal.waitFor("[secret:DEMO_KEY]");
      status = await s.terminal.waitForExit();
      terminal = s.terminal.snapshot().lines.join("\n");
      dom = (await s.page.locator("main").textContent()) ?? "";
      await s.wait(300);
      if (process.platform !== "win32") {
        await s.terminal.run('read answer; echo "accepted-$answer"; exit 7');
        await s.terminal.type("hello");
        await s.terminal.key("Enter");
        await s.terminal.waitFor(/accepted-hello/);
        assert.equal(await s.terminal.waitForExit(), 7);
        interactive = s.terminal.snapshot().lines.join("\n");
      }
      await s.page.evaluate(() => {
        const el = document.querySelector("main")!;
        const paints: string[] = [];
        new MutationObserver(() => paints.push(el.textContent ?? "")).observe(el, {
          childList: true,
        });
        Object.assign(window, { paints });
      });
      await s.terminal.playCast(file, { onMarker: (name) => marks.push(name) });
      castFrames = await s.page.evaluate(() => Reflect.get(window, "paints"));
      cast = (await s.page.locator("main").textContent()) ?? "";
      await s.code({
        title: "queue.ts",
        lang: "ts",
        diff:
          "@@ -1 +1 @@\n-const count = 0;\n+const count = 1;\n" +
          Array.from({ length: 22 }, (_, i) => ` line ${i}`).join("\n"),
        reveal: 24,
        highlightLines: [3],
        highlightWords: ["count"],
        scrollToLine: 12,
      });
      code = await s.page.locator("main").innerHTML();
      scrollTop = await s.page.locator("main").evaluate((el) => el.scrollTop);
      await s.wait(350);
      await s.stopRecording();
      if (process.platform !== "win32") {
        // Leave a process blocked on the PTY so the session finalizer must reap it.
        await s.terminal.run('echo "pid=$$"; read pending');
        await s.terminal.waitFor(/pid=\d+/);
        runningPid = Number(/pid=(\d+)/.exec(s.terminal.snapshot().lines.join("\n"))?.[1]);
      }
    }),
    { outDir: join(dir, "take"), session: false },
  );
  render = await renderRecording({ recordingDir: take.outDir, draft: true, contactSheet: false });
  const fallback =
    process.platform === "win32"
      ? config
      : { ...config, terminal: { ...config.terminal, env: { ...config.terminal.env, PATH: dir } } };
  const rehearsal = await dryRunScenario(
    defineScenario(fallback, async (s) => {
      await s.terminal.run(
        process.platform === "win32"
          ? "echo %DEMO_KEY%"
          : "test -t 1 || echo piped; echo $DEMO_KEY",
      );
      await s.terminal.waitForExit();
      pipeOutput = s.terminal.snapshot().lines.join("\n");
    }),
    { outDir: join(dir, "dry"), fast: true, session: false },
  );
  assert.equal(rehearsal.error, undefined);
  dry = readFileSync(join(rehearsal.outDir, "dry-run", "steps.json"), "utf8");
}, 60000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a PTY reports its geometry, takes input and paints only the masked projection", () => {
  assert.equal(status, 0);
  if (process.platform !== "win32") {
    assert.match(terminal, /16 64/);
    assert.match(interactive, /accepted-hello/);
  }
  for (const value of [terminal, dom, cast]) {
    assert.ok(value.includes("[secret:DEMO_KEY]"));
    assert.ok(!value.includes(secret));
  }
  assert.deepEqual(marks, ["done"]);
  assert.ok(castFrames.some((text) => text.includes("[secret:DEMO_KEY]")));
  assert.ok(!castFrames.some((text) => text.includes("orchid-87")));
  for (const f of readdirSync(take.outDir).filter((f) => /\.jsonl?$/.test(f)))
    assert.ok(!readFileSync(join(take.outDir, f), "utf8").includes(secret), f);
  assert.ok(!dry.includes(secret));
});
test("closes active shells at scope exit and still captures without Python", () => {
  assert.match(pipeOutput, /\[secret:DEMO_KEY\]/);
  if (process.platform !== "win32") {
    assert.match(pipeOutput, /piped\n\[secret:DEMO_KEY\]/);
    assert.ok(runningPid && runningPid > 1);
    assert.throws(() => process.kill(runningPid!, 0), { code: "ESRCH" });
  }
});
test("reveals a highlighted diff, scrolls and renders a draft MP4", () => {
  assert.match(code, /added focus/);
  assert.match(code, /<mark>count<\/mark>/);
  assert.ok(!code.includes("visibility: hidden"));
  assert.ok(scrollTop > 0);
  assert.ok(take.manifest.frames.length > 5);
  assert.ok(render.frames > 0);
  assert.equal(readFileSync(render.outFile).toString("ascii", 4, 8), "ftyp");
});
