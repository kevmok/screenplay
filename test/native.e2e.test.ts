/**
 * End-to-end test for native desktop app recording on macOS: runs the spike's ScreenplayFixture
 * fully covered by the stand-in window (never disturbing the desktop), records a real scenario
 * through `recordScenario` with the real Blood `screenplay-engine` binary, verifies `manifest.json`,
 * `layout.jsonl` and `steps.jpg`, and renders a real MP4 through `renderRecording`.
 *
 * Skipped automatically when not on macOS, when permissions are off, or when the Blood engine /
 * Swift fixture have not been built locally.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Effect } from "effect";
import { defineScenario, dryRunScenario, recordScenario, renderRecording } from "../src/index.js";
import { findNativeBinary } from "../src/native/binary.js";
import { describeNativeHelper } from "../src/native/driver.js";

const isMac = process.platform === "darwin";
const harnessDir = join(process.cwd(), "blood-render", "blood_native", "harness");
const buildDir = join(harnessDir, "build");
const fixtureApp = join(
  buildDir,
  "ScreenplayFixture.app",
  "Contents",
  "MacOS",
  "ScreenplayFixture",
);
const standinBin = join(buildDir, "standin");

const helperFound = isMac ? findNativeBinary() : { error: "macOS only" };

async function canRunNativeE2e(): Promise<boolean> {
  if (!isMac || "error" in helperFound) return false;
  const report = await Effect.runPromise(Effect.scoped(describeNativeHelper()));
  if (!report.available || report.screenLocked || report.permissionWarning) return false;
  if (!existsSync(fixtureApp) || !existsSync(standinBin)) {
    try {
      execFileSync(join(harnessDir, "macos", "build.sh"), { stdio: "ignore", timeout: 60_000 });
    } catch {
      return false;
    }
  }
  return existsSync(fixtureApp) && existsSync(standinBin);
}

const ready = await canRunNativeE2e();

/** Read the next newline-delimited stdout line from a child process. */
function nextLine(proc: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = "";
    const onData = (d: Buffer) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        proc.stdout!.off("data", onData);
        resolve(buf.slice(0, nl));
      }
    };
    proc.stdout!.on("data", onData);
    proc.once("exit", (code) => reject(new Error(`child exited ${code}`)));
  });
}

describe.skipIf(!ready)("native desktop app recording (macOS e2e)", () => {
  const work = mkdtempSync(join(tmpdir(), "screenplay-native-e2e-"));
  const children: ChildProcess[] = [];
  let fixturePid = 0;

  let takeDir = "";
  let rec: Awaited<ReturnType<typeof recordScenario>>;
  let rendered: Awaited<ReturnType<typeof renderRecording>>;
  let dry: Awaited<ReturnType<typeof dryRunScenario>>;

  beforeAll(async () => {
    const standin = spawn(standinBin, [], { stdio: ["pipe", "pipe", "ignore"] });
    children.push(standin);
    const standinReady = JSON.parse(await nextLine(standin)) as { window: number };

    const frame = { x: 400, y: 300, width: 640, height: 480 };
    const ack = nextLine(standin);
    standin.stdin!.write(
      `cover ${frame.x - 12} ${frame.y - 12} ${frame.width + 24} ${frame.height + 24}\n`,
    );
    await ack;

    const fixture = spawn(
      fixtureApp,
      [
        "--x",
        String(frame.x),
        "--y",
        String(frame.y),
        "--width",
        String(frame.width),
        "--height",
        String(frame.height),
        "--below",
        String(standinReady.window),
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    children.push(fixture);
    await nextLine(fixture);
    fixturePid = fixture.pid!;

    const scenario = defineScenario(
      {
        name: "native-fixture-e2e",
        app: { pid: fixturePid, driver: "native" },
        output: { width: 960, height: 720, fps: 30, motionBlur: { enabled: false } },
        idleTrim: { enabled: false },
        zoom: { auto: false },
      },
      async (s) => {
        await s.startRecording();
        await s.click({ id: "increment" });
        await s.type({ id: "name" }, "Hi", { instant: true });
        await s.setRange({ id: "volume" }, 75);
        await s.menu(["Actions", "Reset Count"]);
        await s.stopRecording();
      },
    );

    takeDir = join(work, "take");
    rec = await recordScenario(scenario, { outDir: takeDir });
    rendered = await renderRecording({ recordingDir: takeDir });
    dry = await dryRunScenario(scenario, { outDir: join(work, "dry"), fast: true });
  }, 60_000);

  afterAll(() => {
    for (const c of children) {
      try {
        c.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    rmSync(work, { recursive: true, force: true });
  });

  it("records frames, manifest, and layout.jsonl for a covered macOS native app", () => {
    expect(rec.manifest.frames.length).toBeGreaterThan(2);
    expect(rec.manifest.config.frame.window).toBe("native");
    expect(existsSync(join(takeDir, "manifest.json"))).toBe(true);
    expect(existsSync(join(takeDir, "layout.jsonl"))).toBe(true);
    const layoutLines = readFileSync(join(takeDir, "layout.jsonl"), "utf8").trim().split("\n");
    expect(layoutLines.length).toBeGreaterThanOrEqual(2);
  });

  it("renders the native recording to an MP4", () => {
    expect(existsSync(rendered.outFile)).toBe(true);
    expect(rendered.frames).toBeGreaterThan(10);
  });

  it("captures still frames and contact sheet during dry-run", () => {
    expect(dry.error).toBeUndefined();
    expect(dry.steps.length).toBeGreaterThanOrEqual(4);
    expect(dry.contactSheet && existsSync(dry.contactSheet)).toBe(true);
  });
});
