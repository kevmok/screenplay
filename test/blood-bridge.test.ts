import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Effect, Exit, Fiber, Layer } from "effect";
import {
  type BloodDone,
  bloodRenderer,
  buildRenderPlanV1,
  drawStatsOf,
  frameNs,
  parseBloodEvent,
  type RenderPlanInput,
  type RenderPlanV1,
  resolveGpuBinary,
  runBloodRender,
  unsupportedByBlood,
} from "../src/compositor/blood-bridge.js";
import { type DrawStats, emptyStats } from "../src/compositor/native-worker.js";
import { planRender, render, RenderLayer, type RenderResult } from "../src/compositor/render.js";
import type { FrameInstruction } from "../src/compositor/draw.js";
import { resolveConfig } from "../src/config.js";
import { RenderError } from "../src/errors.js";
import type { RecordedEvent, UserScenarioConfig } from "../src/types.js";
import { manifest } from "./helpers.js";

const FAKE_GPU = resolve("test/fixtures/fake-screenplay-gpu.mjs");
const ENV = ["SCREENPLAY_RENDERER", "SCREENPLAY_GPU_BINARY"] as const;
const before = ENV.map((key) => process.env[key]);

let root: string;
let frames: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "screenplay-blood-"));
  frames = join(root, "frames");
  mkdirSync(frames);
  // Every three source frames in a row are the same picture, as a still page sends them.
  for (let i = 0; i < 200; i++)
    writeFileSync(
      join(frames, `f${String(i).padStart(6, "0")}.jpg`),
      `picture ${String(Math.floor(i / 3)).padStart(4, "0")}`,
    );
});
afterAll(() => {
  for (const [i, key] of ENV.entries())
    if (before[i] === undefined) delete process.env[key];
    else process.env[key] = before[i];
  rmSync(root, { recursive: true, force: true });
});

const still = (file: string, extra: Partial<FrameInstruction> = {}): FrameInstruction => ({
  file,
  cam: { px: 32, py: 18, scale: 1 },
  cursor: { x: 10, y: 10, pressed: false, visible: true },
  ripples: [],
  uiScale: 1,
  hud: null,
  ...extra,
});

/** What the hook would hand `buildRenderPlanV1` for a take of `events`, with paths no machine has. */
function input(
  events: RecordedEvent[],
  config: UserScenarioConfig,
  extra: Partial<RenderPlanInput> = {},
): RenderPlanInput {
  const m = manifest(events, { duration: 1500, config });
  const cfg = resolveConfig(config);
  const { setup, instructions } = planRender(m, cfg);
  return {
    cfg,
    setup,
    instructions,
    framesDir: frames,
    outputPath: "/out/demo.mp4",
    background: { css: "#0e1118" },
    fonts: [
      { family: "Screenplay Inter", weight: "600", path: "/app/assets/fonts/Inter-SemiBold.woff2" },
    ],
    draft: false,
    withAudio: false,
    platform: "darwin",
    ...extra,
  };
}

const small = { width: 640, height: 360, fps: 10 } as const;

describe("frameNs", () => {
  it("rounds each frame's time down to a whole ns, without drift", () => {
    expect([0, 1, 2, 3, 60].map((n) => frameNs(n, 60))).toEqual([
      0, 16_666_666, 33_333_333, 50_000_000, 1_000_000_000,
    ]);
    // Ten hours in, where adding up 16,666,666 ns a frame would be 1.44 ms off.
    expect(frameNs(2_160_000, 60)).toBe(36_000_000_000_000);
  });

  it("takes a fractional rate as its decimal text says", () => {
    expect(frameNs(23_976, 23.976)).toBe(1_000_000_000_000);
    expect(frameNs(1, 23.976)).toBe(41_708_375);
  });
});

describe("buildRenderPlanV1", () => {
  it("exports the same automatic camera moves and motion blur the compositor planned", () => {
    const take = input([{ type: "mousedown", button: "left", t: 700, x: 750, y: 400 }], {
      output: small,
      zoom: { auto: true },
    });
    const frames = buildRenderPlanV1(take).frames.flatMap((f) =>
      Array.from({ length: f.repeat }, () => f.instruction),
    );
    expect(frames.map((f) => f.cam)).toEqual(take.instructions.map((f) => f.cam));
    expect(frames.at(-1)?.cam.scale).toBe(1.55);
    expect(frames.some((f) => f.blur)).toBe(true);
  });

  it("collapses runs of the same frame, and their times meet exactly", () => {
    const f = (i: number) => `f${String(i).padStart(6, "0")}.jpg`;
    const plan = buildRenderPlanV1({
      ...input([], { output: { ...small, fps: 60 } }),
      // The first three files are one picture, and so are the next three.
      instructions: [0, 1, 2, 3, 3, 4, 5].map((i) => still(f(i))).concat(still(f(5), { url: "a" })),
    });
    expect(plan.frames.map((p) => [p.instruction.file, p.repeat, p.ptsNs, p.durationNs])).toEqual([
      [f(0), 3, 0, 50_000_000],
      [f(3), 4, 50_000_000, 66_666_666],
      [f(3), 1, 116_666_666, 16_666_667],
    ]);
    const last = plan.frames.at(-1)!;
    expect(last.ptsNs + last.durationNs).toBe(frameNs(8, 60));
  });

  it("keeps static holds collapsed when GPU progressBar moves by less than half a pixel", () => {
    const f0 = "f000000.jpg";
    const base = input([], { output: { ...small, fps: 30 } });
    // Track width at 640 px with uiBase = 1 is ~624 px; 0.0002 step is ~0.12 px per frame.
    const instructions = Array.from({ length: 10 }, (_, i) =>
      still(f0, { progress: i === 9 ? 1 : i * 0.0002 }),
    );
    const plan = buildRenderPlanV1({
      ...base,
      setup: {
        ...base.setup,
        progressBar: {
          position: "bottom",
          height: 4,
          color: "#22d3ee",
          trackColor: "rgba(255,255,255,0.2)",
          labels: false,
          segments: [{ label: "", start: 0, end: 1 }],
        },
      },
      instructions,
    });
    expect(plan.frames.length).toBeLessThan(instructions.length);
    expect(plan.frames[0].instruction.progress).toBe(0);
    expect(plan.frames.at(-1)?.instruction.progress).toBe(1);
    expect(plan.frames.reduce((n, f) => n + f.repeat, 0)).toBe(10);
  });

  it("covers a real take's frames without a gap", () => {
    const take = input([{ type: "mouse", t: 700, x: 900, y: 500 }], {
      output: { ...small, fps: 60 },
    });
    const plan = buildRenderPlanV1(take);
    expect(plan.frames.length).toBeLessThan(take.instructions.length);
    let shown = 0;
    for (const p of plan.frames) {
      expect(p.ptsNs).toBe(frameNs(shown, 60));
      shown += p.repeat;
      expect(p.ptsNs + p.durationNs).toBe(frameNs(shown, 60));
    }
    expect(shown).toBe(take.instructions.length);
  });

  it("names the encoder for the format, the platform and a lossless file", () => {
    const encoder = (config: UserScenarioConfig, platform: NodeJS.Platform = "darwin") => {
      const { format, encoder } = buildRenderPlanV1(input([], config, { platform }));
      return `${format} ${encoder}`;
    };
    expect(encoder({ output: small })).toBe("mp4 videotoolbox");
    expect(encoder({ output: { ...small, format: "webm" } })).toBe("webm vp9");
    expect(encoder({ output: { ...small, format: "webp" } })).toBe("webp libwebp");
    expect(encoder({ output: small }, "linux")).toBe("mp4 x264");
    expect(encoder({ output: { ...small, lossless: true } })).toBe("mp4 x264");
    expect(encoder({ output: { ...small, maxBytes: "1MB" } })).toBe("mp4 x264");
    expect(encoder({ output: { ...small, format: "gif" } })).toBe("gif blood_gif");
    // Asked for by name, and where the hardware encoder can't be used.
    const asked = (encoder: "auto" | "videotoolbox" | "x264") => ({ ...small, encoder });
    expect(encoder({ output: asked("auto") })).toBe("mp4 videotoolbox");
    expect(encoder({ output: asked("x264") })).toBe("mp4 x264");
    expect(encoder({ output: asked("videotoolbox") })).toBe("mp4 videotoolbox");
    expect(encoder({ output: asked("videotoolbox") }, "linux")).toBe("mp4 x264");
    expect(encoder({ output: { ...asked("videotoolbox"), lossless: true } })).toBe("mp4 x264");
    expect(encoder({ output: { ...asked("videotoolbox"), maxBytes: "1MB" } })).toBe("mp4 x264");
    expect(encoder({ output: { ...asked("x264"), format: "gif" } })).toBe("gif blood_gif");
    expect(encoder({ output: { ...small, format: "gif", gif: { encoder: "gifski" } } })).toBe(
      "gif gifski",
    );
  });

  it("passes codec, palette, animation and bitrate settings to the encoder", () => {
    const plan = (output: UserScenarioConfig["output"], withAudio = false) =>
      buildRenderPlanV1(input([], { output: { ...small, ...output } }, { withAudio }));
    expect(plan({})).toMatchObject({
      codec: "h264",
      webpQuality: 85,
      webpLossless: false,
      webpLoop: true,
      gifColors: 256,
      gifLoop: true,
    });
    expect(plan({ codec: "hevc" })).toMatchObject({ encoder: "videotoolbox", codec: "hevc" });
    expect(plan({ codec: "hevc", encoder: "x264" })).toMatchObject({
      encoder: "x264",
      codec: "hevc",
    });
    expect(
      plan({ format: "webp", webp: { quality: 72.5, loop: false, lossless: true } }),
    ).toMatchObject({ webpQuality: 72.5, webpLossless: true, webpLoop: false });
    expect(plan({ format: "webm", maxBytes: "1MB" }, true).videoBitrate).toBe(
      Math.floor((8e6 * 0.96 - 1.5 * 192000) / 2.5),
    );
    expect(plan({ format: "webm", lossless: true }).lossless).toBe(true);
    expect(plan({ format: "gif", gif: { colors: 64, loop: false } })).toMatchObject({
      gifColors: 64,
      gifLoop: false,
    });
  });

  it("converts nested CSS colours on the plan without changing the saved look", () => {
    const css =
      "linear-gradient(135deg, oklch(60% 0.15 240) 10%, color-mix(in srgb, color(srgb 1 0 0) 25%, blue))";
    const take = input(
      [],
      {
        output: small,
        frame: { background: css, shadow: { color: "lab(20% 0 0 / 50%)" } },
        theme: {
          text: "lch(100% 0 90)",
          surface: "oklab(0 0 0)",
          accent: "color(display-p3 1 0 0)",
        },
        cursor: { color: "hwb(240 0% 0%)" },
      },
      { background: { css } },
    );
    expect(unsupportedByBlood(take.cfg)).toBeUndefined();
    const plan = buildRenderPlanV1(take);
    expect(plan.background).toEqual({
      css: expect.stringMatching(
        /^linear-gradient\(135deg, rgba\([^)]+\) 10%, rgba\(64, 0, 191, 1\)\)$/,
      ),
    });
    expect(plan.setup.cursor.color).toBe("rgba(0, 0, 255, 1)");
    expect(plan.setup.callouts?.color).toBe("rgba(255, 0, 0, 1)");
    expect(plan.setup.shadow && plan.setup.shadow.color).toMatch(/^rgba\(.+, 0\.50/);
    expect(plan.setup.label).toMatchObject({
      text: "rgba(255, 255, 255, 1)",
      surface: "rgba(0, 0, 0, 1)",
    });
    expect(take.setup.cursor.color).toBe("hwb(240 0% 0%)");
    expect(take.background).toEqual({ css });
  });

  it("takes the sound's room off the size limit, and gives none where there is none", () => {
    const max = (output: UserScenarioConfig["output"], withAudio = false) =>
      buildRenderPlanV1(input([], { output: { ...small, ...output } }, { withAudio })).maxBytes;
    expect(max({})).toBe(null);
    expect(max({ maxBytes: "1MB" })).toBe(1_000_000);
    // 1.5 s of 192 kbit/s.
    expect(max({ maxBytes: "1MB" }, true)).toBe(964_000);
    expect(max({ format: "gif" })).toBe(10_000_000);
  });
});

/**
 * The plans blood_plan's tests read, as a Blood source file, so what Blood parses is what this
 * exporter writes. A change to the plan changes them: `bunx vitest run -u test/blood-bridge.test.ts`
 * writes them again.
 */
describe("the plans blood_plan is tested with", () => {
  const RECT = { x: 200, y: 160, width: 320, height: 90 };
  const everything = (): RenderPlanV1 => {
    const take = input(
      [
        { type: "url", t: 0, url: "https://app.acme.dev/projects" },
        { type: "caption", t: 0, text: "Ship it — “today” 🚀" },
        { type: "mouse", t: 100, x: 300, y: 200 },
        { type: "redact", t: 0, id: "r1", target: "#key", style: "pixelate" },
        { type: "track", t: 0, id: "r1", rects: [RECT] },
        { type: "callout", t: 200, id: "c1", target: "#deploy", text: "Deploy" },
        { type: "track", t: 200, id: "c1", rects: [{ ...RECT, y: 500 }] },
        {
          type: "zoom",
          t: 300,
          target: { cx: 500, cy: 400, scale: 1.8 },
          duration: 400,
          easing: "smooth",
          source: "manual",
        },
        { type: "mouse", t: 400, x: 320, y: 220 },
        { type: "mousedown", t: 420, x: 320, y: 220, button: "left" },
        { type: "mouseup", t: 500, x: 320, y: 220, button: "left" },
        { type: "spotlight", t: 600, rect: RECT },
        {
          type: "menuOpen",
          t: 700,
          id: 1,
          x: 400,
          y: 300,
          items: [
            { label: "Copy", type: "normal", enabled: true, accelerator: "CmdOrCtrl+C" },
            { label: "", type: "separator", enabled: true },
            { label: "Pinned", type: "checkbox", enabled: false, checked: true },
          ],
        },
        { type: "key", t: 900, key: "Meta+K", source: "press" },
        { type: "mouse", t: 1300, x: 1500, y: 900 },
      ],
      {
        output: { ...small, motionBlur: { enabled: true, samples: 3 } },
        frame: { window: "macos", padding: 24 },
        theme: { surface: "#ffffff", text: "#101014", radius: 10 },
        cards: { intro: { title: "Acme", subtitle: "In a minute", duration: 700 } },
      },
      { background: { image: "/take/backdrop.png", fit: "contain" } },
    );
    const last = take.instructions.at(-1)!;
    const { blur: _, ...from } = take.instructions[0];
    return {
      ...buildRenderPlanV1({
        ...take,
        // Chapters add crossfades; one here stands for them.
        instructions: [...take.instructions, { ...last, fade: { from, alpha: 0.5 } }],
      }),
      framesDir: "/take/frames",
    };
  };
  const device = (): RenderPlanV1 => ({
    ...buildRenderPlanV1(
      input(
        [
          // Pin the original camera move so this exporter fixture is independent of auto-zoom defaults.
          {
            type: "zoom",
            source: "manual",
            t: 0,
            target: { cx: 100, cy: 300, scale: 1.6 },
            duration: 700,
            easing: "smooth",
          },
          { type: "mouse", t: 100, x: 100, y: 300 },
          { type: "mousedown", t: 300, x: 100, y: 300, button: "left" },
          { type: "mouseup", t: 380, x: 100, y: 300, button: "left" },
        ],
        {
          viewport: { width: 390, height: 844 },
          output: {
            width: 360,
            height: 640,
            fps: 23.976,
            format: "gif",
            gif: { loop: false, colors: 64 },
          },
          frame: { device: "phone", padding: 20 },
          cursor: { style: "touch" },
        },
        { outputPath: "/out/phone.gif" },
      ),
    ),
    framesDir: "/take/frames",
  });

  /** A plan as JSON with a frame to a line, so a diff shows which frames changed. */
  const lines = (plan: RenderPlanV1) => {
    const head = JSON.stringify({ ...plan, frames: undefined }).slice(0, -1);
    return `${head},"frames":[\n${plan.frames.map((f) => JSON.stringify(f)).join(",\n")}\n]}`;
  };

  it("have every kind of overlay the compositor draws", () => {
    const seen = new Set(
      everything().frames.flatMap(({ instruction: f }) =>
        Object.entries(f).flatMap(([key, value]) =>
          value === null || (Array.isArray(value) && !value.length) ? [] : [key],
        ),
      ),
    );
    const overlays =
      "url spotlight caption redact callouts menus card blur fade ripples hud cursor".split(" ");
    for (const key of overlays) expect(seen, key).toContain(key);
    expect(device().setup.device?.kind).toBe("phone");
  });

  it("are the ones this exporter writes", async () => {
    const file = `// Written by test/blood-bridge.test.ts from the exporter itself. Don't edit it: run
// \`bunx vitest run -u test/blood-bridge.test.ts\`.
namespace blood_plan

/// A window, a zoom with motion blur, a crossfade and every overlay, at 10 fps.
priv const EVERYTHING: str = r##"${lines(everything())}"##

/// A phone round the page, tapped by touch, as a GIF at 23.976 fps.
priv const PHONE: str = r##"${lines(device())}"##
`;
    await expect(file).toMatchFileSnapshot(
      "../blood-render/blood_plan/src/exported_plans_tests.blood",
    );
  });
});

describe("the renderer's stdout", () => {
  const read = (line: string) => Effect.runSync(parseBloodEvent(line));

  it("reads each event", () => {
    expect(read('{"event":"progress","frame":120,"total":600}')).toEqual({
      event: "progress",
      frame: 120,
      total: 600,
    });
    const done =
      '{"event":"done","frames":600,"drawn":210,"decoded":84,"wallMs":412,"decodeMs":85,"drawMs":110,"encodeMs":217,"bytes":2451020}';
    expect(drawStatsOf(read(done) as BloodDone)).toEqual({
      decodeMs: 85,
      drawMs: 110,
      pixelsMs: 217,
      decoded: 84,
      drawn: 210,
    });
    expect(read('{"event":"error","code":"plan_version","message":"Too new"}')).toEqual({
      event: "error",
      code: "plan_version",
      message: "Too new",
    });
  });

  it("refuses a line that is none of them, quoting it", () => {
    for (const line of [
      "not json",
      '{"event":"finished"}',
      '{"event":"progress","frame":"1","total":2}',
    ]) {
      const error = Effect.runSync(Effect.flip(parseBloodEvent(line)));
      expect(error).toBeInstanceOf(RenderError);
      expect(error.message).toContain(line);
    }
  });
});

describe("resolveGpuBinary", () => {
  const mac = { platform: "darwin", arch: "arm64" } as const;
  const none = () => {
    throw new Error("not installed");
  };

  it("takes SCREENPLAY_GPU_BINARY first, on any machine, and says when it is not there", () => {
    expect(
      resolveGpuBinary({
        platform: "linux",
        arch: "x64",
        env: { SCREENPLAY_GPU_BINARY: FAKE_GPU },
      }),
    ).toEqual({ path: FAKE_GPU, source: "env" });
    const gone = join(root, "gone");
    expect(resolveGpuBinary({ ...mac, env: { SCREENPLAY_GPU_BINARY: gone } })).toEqual({
      error: `SCREENPLAY_GPU_BINARY points to ${gone}, which does not exist.`,
    });
  });

  it("then the package (screenplay-engine, falling back to screenplay-gpu), then a local build", () => {
    const local = join(root, "blood-render", "target", "release");
    mkdirSync(local, { recursive: true });
    writeFileSync(join(local, "screenplay-gpu"), "");
    const asked: string[] = [];
    expect(
      resolveGpuBinary({
        ...mac,
        env: {},
        root,
        resolveModule: (id) => {
          asked.push(id);
          return FAKE_GPU;
        },
      }),
    ).toEqual({
      path: FAKE_GPU,
      source: "package",
    });
    expect(asked).toEqual(["@screenplay-video/native-darwin-arm64/bin/screenplay-engine"]);
    const fallbackAsked: string[] = [];
    expect(
      resolveGpuBinary({
        ...mac,
        env: {},
        root,
        resolveModule: (id) => {
          fallbackAsked.push(id);
          if (id.endsWith("/bin/screenplay-engine")) throw new Error("missing");
          return FAKE_GPU;
        },
      }),
    ).toEqual({
      path: FAKE_GPU,
      source: "package",
    });
    expect(fallbackAsked).toEqual([
      "@screenplay-video/native-darwin-arm64/bin/screenplay-engine",
      "@screenplay-video/native-darwin-arm64/bin/screenplay-gpu",
    ]);
    expect(resolveGpuBinary({ ...mac, env: {}, root, resolveModule: none })).toEqual({
      path: join(local, "screenplay-gpu"),
      source: "local",
    });
  });

  it("says what to do where there is none", () => {
    const error = (at: { platform: NodeJS.Platform; arch: string }) =>
      resolveGpuBinary({ ...at, env: {}, root: join(root, "empty"), resolveModule: none });
    expect(error(mac)).toHaveProperty("error", expect.stringContaining("not installed"));
    expect(error({ platform: "linux", arch: "x64" })).toHaveProperty(
      "error",
      expect.stringContaining("linux-x64"),
    );
  });
});

describe("SCREENPLAY_RENDERER", () => {
  const cfg = (output: UserScenarioConfig["output"] = {}) =>
    resolveConfig({ output: { ...small, ...output } });
  const choose = (renderer: string | undefined, binary: string, outputs = [cfg()]) => {
    if (renderer === undefined) delete process.env.SCREENPLAY_RENDERER;
    else process.env.SCREENPLAY_RENDERER = renderer;
    process.env.SCREENPLAY_GPU_BINARY = binary;
    const lines: string[] = [];
    const exit = Effect.runSyncExit(bloodRenderer(outputs, (m) => lines.push(m)));
    return {
      lines,
      gpu: Exit.isSuccess(exit) ? exit.value : undefined,
      error: Exit.isFailure(exit) ? String(exit.cause) : undefined,
    };
  };

  it("defaults to auto: uses Blood when supported and falls back silently to Skia otherwise", () => {
    for (const renderer of [undefined, "", "auto"]) {
      expect(choose(renderer, FAKE_GPU)).toEqual({ lines: [], gpu: FAKE_GPU, error: undefined });
      expect(
        choose(renderer, FAKE_GPU, [cfg({ format: "webm" }), cfg({ format: "webp" })]).gpu,
      ).toBe(FAKE_GPU);
      expect(
        choose(renderer, FAKE_GPU, [cfg({ lossless: true }), cfg({ maxBytes: "1MB" })]),
      ).toEqual({
        lines: [],
        gpu: FAKE_GPU,
        error: undefined,
      });
      expect(choose(renderer, join(root, "gone"))).toEqual({
        lines: [],
        gpu: null,
        error: undefined,
      });
    }
    expect(choose("skia", FAKE_GPU)).toEqual({ lines: [], gpu: null, error: undefined });
  });

  it("blood falls back to Skia, saying why, for an unsupported setting or a machine without it", () => {
    expect(choose("blood", FAKE_GPU)).toEqual({ lines: [], gpu: FAKE_GPU, error: undefined });
    const oversized = choose("blood", FAKE_GPU, [cfg(), cfg({ width: 18000 })]);
    expect(oversized.gpu).toBe(null);
    expect(oversized.lines).toEqual([
      "! The Blood renderer can't draw this: Metal textures are at most 16384 px wide or tall. Drawing with Skia instead.",
    ]);
    const gone = choose("blood", join(root, "gone"));
    expect(gone.gpu).toBe(null);
    expect(gone.lines[0]).toContain("does not exist. Drawing with Skia instead.");
  });

  it("blood-only fails where blood would fall back", () => {
    expect(choose("blood-only", FAKE_GPU).gpu).toBe(FAKE_GPU);
    expect(choose("blood-only", join(root, "gone")).error).toContain("does not exist");
    expect(choose("blood-only", FAKE_GPU, [cfg({ width: 18000 })]).error).toContain("Metal");
  });

  it("refuses a name it does not know", () => {
    expect(choose("bloood", FAKE_GPU).error).toContain('SCREENPLAY_RENDERER is "bloood"');
  });

  it("counts settings Blood does not render directly as unsupported", () => {
    const gif = (gif: NonNullable<UserScenarioConfig["output"]>["gif"]) =>
      unsupportedByBlood(cfg({ format: "gif", gif }));
    expect(gif({})).toBe(undefined);
    expect(gif({ loop: false })).toBeUndefined();
    expect(gif({ colors: 64 })).toBeUndefined();
    expect(unsupportedByBlood(cfg({ fps: 0.5 }))).toContain("0.5");
    expect(unsupportedByBlood(cfg({ lossless: true }))).toBeUndefined();
    expect(
      unsupportedByBlood(
        resolveConfig({
          output: small,
          frame: { background: "oklch(var(--unknown) 0.15 240)" },
        }),
      ),
    ).toContain("CSS colour");
    const tiny = input([], { output: { width: 320, height: 180, fps: 30 } });
    expect(unsupportedByBlood(tiny.cfg, tiny.setup)).toContain("padding");
  });
});

const Spawner = NodeChildProcessSpawner.layer.pipe(
  Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
);

describe("runBloodRender", () => {
  const scratch = () => join(root, "scratch");
  let failures: Map<string, string>;
  let done: BloodDone;
  const progress: [number, number][] = [];

  beforeAll(async () => {
    const run = (name: string, binary = FAKE_GPU) =>
      runBloodRender(
        binary,
        buildRenderPlanV1(input([], { output: small }, { outputPath: join(root, name) })),
        join(scratch(), name),
        (frame, total) => progress.push([frame, total]),
      ).pipe(Effect.provide(Spawner));
    const locked = join(root, "not-executable");
    writeFileSync(locked, "");
    chmodSync(locked, 0o644);
    writeFileSync(join(root, "stale.mp4"), "an earlier render");
    const names = ["refused", "crash", "garbage", "silent", "short", "stale"];
    const errors = await Effect.runPromise(
      Effect.all(
        [...names.map((n) => run(`${n}.mp4`)), run("locked.mp4", locked)].map(Effect.flip),
        { concurrency: 4 },
      ),
    );
    failures = new Map([...names, "locked"].map((n, i) => [n, errors[i].message]));
    progress.length = 0;
    done = await Effect.runPromise(run("good.mp4"));
  }, 30_000);

  it("reports progress and what the renderer did", () => {
    expect(progress).toEqual([
      [7, 15],
      [15, 15],
    ]);
    expect(done).toMatchObject({ frames: 15, decodeMs: 85, drawMs: 110, encodeMs: 217 });
  });

  it("fails with the renderer's own error, or with what it printed as it died", () => {
    expect(failures.get("refused")).toBe(
      "screenplay-gpu failed (plan_invalid): The render plan's frames is empty",
    );
    expect(failures.get("crash")).toBe(
      "screenplay-gpu exited with 101\nblood trap: bounds_check\n",
    );
    expect(failures.get("locked")).toContain("Could not start");
  });

  it("does not take a render for done that broke the protocol", () => {
    expect(failures.get("garbage")).toContain("hello from a debug print");
    expect(failures.get("silent")).toContain("without saying it was done");
    expect(failures.get("short")).toBe("screenplay-gpu wrote 14 frames of the plan's 15");
    expect(failures.get("stale")).toMatch(/said it wrote 12345 bytes to .*, which has 17$/);
  });

  it("leaves no plan behind, however it ended", () => {
    const left = readdirSync(scratch(), { recursive: true }).filter((f) =>
      String(f).endsWith(".json"),
    );
    expect(left).toEqual([]);
  });

  it("stops the child and removes the plan when interrupted", async () => {
    const slow = join(root, "slow-gpu.sh");
    writeFileSync(
      slow,
      '#!/bin/sh\necho \'{"event":"progress","frame":1,"total":15}\'\nsleep 30\n',
    );
    chmodSync(slow, 0o755);
    const dir = join(scratch(), "interrupted");
    await Effect.runPromise(
      Effect.gen(function* () {
        const plan = buildRenderPlanV1(
          input([], { output: small }, { outputPath: join(root, "interrupted.mp4") }),
        );
        const fiber = yield* runBloodRender(slow, plan, dir).pipe(Effect.forkChild);
        yield* Effect.sleep("150 millis");
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(Spawner)),
    );
    expect(existsSync(join(dir, "render-plan.json"))).toBe(false);
  });
});

describe("a render with SCREENPLAY_RENDERER=blood", () => {
  let result: RenderResult;
  let demoMp4Plan: RenderPlanV1;
  let webm: RenderResult;
  let software: { result: RenderResult; plan: RenderPlanV1 };
  let capped: RenderResult;
  const profile: DrawStats = emptyStats();
  const lines: string[] = [];
  const progress: [number, number][] = [];
  let recordProgress = false;
  const take = () => join(root, "take");
  const asked = (file: string): { planFile: string; plan: RenderPlanV1 } =>
    JSON.parse(readFileSync(join(take(), `asked-${file}.json`), "utf8"));

  const stagedPlan = (format: string) => {
    const files = readdirSync(take()).filter(
      (f) => f.startsWith("asked-.out-") && f.endsWith(`.tmp.${format}.json`),
    );
    expect(files).toHaveLength(1);
    const request = asked(files[0].slice("asked-".length, -".json".length));
    expect(dirname(request.plan.outputPath)).toBe(take());
    expect(existsSync(request.plan.outputPath)).toBe(false);
    return request;
  };

  beforeAll(async () => {
    mkdirSync(join(take(), "frames"), { recursive: true });
    const m = manifest(
      [
        { type: "mouse", t: 0, x: 200, y: 200 },
        { type: "sound", t: 200, file: join(take(), "ding.wav") },
      ],
      {
        duration: 1000,
        config: {
          output: { width: 320, height: 180, fps: 30 },
          frame: { background: "#203040", padding: 10 },
        },
      },
    );
    const jpeg = createCanvas(192, 108).toBuffer("image/jpeg");
    for (const f of m.frames) writeFileSync(join(take(), "frames", f.file), jpeg);
    writeFileSync(join(take(), "manifest.json"), JSON.stringify(m));
    writeFileSync(join(take(), "ding.wav"), wav(0.2));
    process.env.SCREENPLAY_RENDERER = "blood";
    process.env.SCREENPLAY_GPU_BINARY = FAKE_GPU;
    const run = (files: string[], config?: UserScenarioConfig) =>
      render({
        recordingDir: take(),
        config,
        outputs: files.map((file) => ({ file: join(take(), file) })),
        contactSheet: files[0] === "demo.mp4",
        profile,
        log: (l) => lines.push(l),
        onProgress: (done, total) => {
          if (recordProgress) progress.push([done, total]);
        },
      }).pipe(Effect.provide(RenderLayer));
    recordProgress = true;
    result = await Effect.runPromise(run(["demo.mp4", "demo.gif"]));
    recordProgress = false;
    // macOS uses VideoToolbox direct audioFile mux directly to the staged MP4; Linux/Windows
    // resolve encoder "auto" to x264, which writes picture.mp4 before FFmpeg muxing.
    demoMp4Plan =
      process.platform === "darwin" ? stagedPlan("mp4").plan : asked("picture.mp4").plan;
    webm = await Effect.runPromise(run(["demo.webm"]));
    software = {
      result: await Effect.runPromise(run(["soft.mp4"], { output: { encoder: "x264" } })),
      // Read now: every render with sound asks for a picture.mp4.
      plan: asked("picture.mp4").plan,
    };
    capped = await Effect.runPromise(
      run(["capped.mp4"], { output: { encoder: "videotoolbox", maxBytes: "5MB" } }),
    );
  }, 60_000);

  it("writes every output with the GPU renderer, and says so", () => {
    expect(result.renderer).toBe("blood");
    for (const output of result.outputs)
      expect(readFileSync(output.contactSheet!).toString("hex", 0, 2)).toBe("ffd8");
    expect(result.outputs.map((o) => [o.format, o.width, o.height, o.fps])).toEqual([
      ["mp4", 320, 180, 30],
      ["gif", 960 / 3, 540 / 3, 20],
    ]);
    for (const o of result.outputs) expect(readFileSync(o.file).length).toBe(o.bytes);
    expect(lines.some((l) => /at 320x180@30 .* with screenplay-gpu/.test(l))).toBe(true);
    // Both outputs contribute to the profile.
    expect(profile.decodeMs).toBeGreaterThanOrEqual(170);
  });

  it("mixes the sound under the picture (direct audioFile on VideoToolbox MP4, FFmpeg mux on x264)", () => {
    expect(result.outFile).toBe(join(take(), "demo.mp4"));
    const darwin = process.platform === "darwin";
    expect(demoMp4Plan.encoder).toBe(darwin ? "videotoolbox" : "x264");
    expect(demoMp4Plan.fastStart).toBe(darwin);
    expect(demoMp4Plan.audioFile ?? "").toMatch(darwin ? /audio-[0-9a-f]+\.wav$/ : /^$/);
    expect(demoMp4Plan.keyframeSheet).toMatch(/keyframes-[\da-f-]+\.jpg$/);
    expect(existsSync(demoMp4Plan.keyframeSheet!)).toBe(false);
    expect(result.outputs[0].contactSheet).toBe(join(take(), "demo-mp4-keyframes.jpg"));
    const mp4 = readFileSync(result.outFile);
    // A track each for the picture and the sound.
    expect(mp4.includes("avc1")).toBe(true);
    expect(mp4.includes("mp4a")).toBe(true);
    expect(lines.some((l) => l.startsWith("Mixed 1 audio track"))).toBe(true);
    expect(lines.some((l) => l.includes("demo.gif leaves the music and sound cues out"))).toBe(
      true,
    );
  });

  it("asks for the take's frames, collapsed, and cleans the plan up", () => {
    const { planFile, plan } = stagedPlan("gif");
    expect(result.outputs[1].file).toBe(join(take(), "demo.gif"));
    expect(plan).toMatchObject({
      version: 1,
      framesDir: join(take(), "frames"),
      format: "gif",
      encoder: "blood_gif",
      fps: 20,
      maxBytes: 10_000_000,
      background: { css: "#203040" },
    });
    expect(plan.fonts.map((f) => f.weight)).toEqual(["500", "600", "700"]);
    expect(plan.frames).toHaveLength(1);
    expect(plan.frames[0]).toMatchObject({ repeat: 20, ptsNs: 0, durationNs: 1_000_000_000 });
    expect(existsSync(planFile)).toBe(false);
    expect(existsSync(join(take(), ".segments"))).toBe(false);
  });

  it("counts progress monotonically up to every frame of every look", () => {
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.every((p) => p[1] === 50)).toBe(true);
    expect(progress.every((p, i) => i === 0 || p[0] >= progress[i - 1][0])).toBe(true);
    expect(progress.at(-1)).toEqual([50, 50]);
  });

  it("encodes with x264 when asked, still drawn by the GPU renderer", () => {
    expect(software.result.renderer).toBe("blood");
    expect(software.result.warnings).toEqual([]);
    expect(software.plan).toMatchObject({
      format: "mp4",
      encoder: "x264",
      maxBytes: null,
      fastStart: false,
    });
  });

  it("warns when the hardware encoder was asked for and x264 has to stand in", () => {
    expect(capped.renderer).toBe("blood");
    expect(capped.warnings).toEqual([
      expect.stringMatching(
        /^output\.encoder is "videotoolbox", but .*, so x264 encodes capped\.mp4\.$/,
      ),
    ]);
  });

  it("draws a WebM with Blood and muxes the sound under its VP9 picture", () => {
    expect(webm.renderer).toBe("blood");
    expect(webm.outputs[0].bytes).toBeGreaterThan(0);
    expect(asked("picture.webm").plan).toMatchObject({ format: "webm", encoder: "vp9" });
  });
});

/** `seconds` of silence as a 16-bit mono WAV file. */
function wav(seconds: number): Buffer {
  const rate = 8000;
  const data = Buffer.alloc(rate * seconds * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}
