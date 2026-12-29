import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createCanvas, GlobalFonts, Image, Path2D } from "@napi-rs/canvas";
import { paintBackground } from "../src/compositor/background.js";
import { buildRenderPlanV1, unsupportedByBlood } from "../src/compositor/blood-bridge.js";
import { planChapters, type ChapteredTake } from "../src/compositor/chapters.js";
import {
  drawComposite,
  type CompositorSetup,
  type FrameInstruction,
} from "../src/compositor/draw.js";
import { overlayFont, overlayFontFiles } from "../src/compositor/fonts.js";
import { BACKGROUND_PRESETS, resolveBackgroundPreset } from "../src/compositor/presets.js";
import { logoLayout, planRender, render, RenderLayer } from "../src/compositor/render.js";
import { Effect } from "effect";
import { resolveConfig, resolveLogo, resolveProgressBar, withLogoFrom } from "../src/config.js";
import { decodeUserConfigSync } from "../src/schema/config.js";
import type { RecordingManifest, ScenarioConfig, UserScenarioConfig } from "../src/types.js";
import type { Unedited } from "../src/compositor/edits.js";
import { manifest } from "./helpers.js";

const GPU_BINARY = existsSync(resolve("blood-render/target/screenplay-engine"))
  ? resolve("blood-render/target/screenplay-engine")
  : resolve("blood-render/target/screenplay-gpu");
const root = mkdtempSync(join(tmpdir(), "screenplay-presets-logo-progress-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const EXPECTED_PRESETS = [
  "midnight",
  "sunset",
  "ocean",
  "emerald",
  "graphite",
  "aurora",
  "paper",
  "slate",
  "cobalt",
  "amber",
] as const;

function makeLogoPng(w = 128, h = 64): Buffer {
  const c = createCanvas(w, h);
  const ctx = c.getContext("2d");
  // Leave corners transparent to verify PNG alpha preservation on both Skia and Metal.
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "#38bdf8";
  ctx.beginPath();
  ctx.arc(h / 2, h / 2, h * 0.42, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(h * 0.9, h * 0.28, w - h * 1.05, h * 0.44);
  return c.toBuffer("image/png");
}

function makePagePng(w = 832, h = 432): Buffer {
  const c = createCanvas(w, h);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#f8fafc";
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, w, 56);
  ctx.fillStyle = "#e2e8f0";
  for (let y = 80; y < h - 24; y += 52) ctx.fillRect(32, y, w - 64, 24);
  return c.toBuffer("image/png");
}

function comparePixels(a: Uint8Array, b: Uint8Array, w: number, h: number) {
  expect(a.length).toBe(w * h * 4);
  expect(b.length).toBe(a.length);
  let square = 0;
  let abs = 0;
  let ssimSum = 0;
  for (let y = 0; y < h; y += 8) {
    for (let x = 0; x < w; x += 8) {
      for (let ch = 0; ch < 3; ch++) {
        let s = 0,
          t = 0,
          ss = 0,
          tt = 0,
          st = 0;
        for (let j = 0; j < 8; j++) {
          for (let i = 0; i < 8; i++) {
            const at = ((y + j) * w + x + i) * 4 + ch;
            const u = a[at],
              v = b[at];
            s += u;
            t += v;
            ss += u * u;
            tt += v * v;
            st += u * v;
            square += (u - v) ** 2;
            abs += Math.abs(u - v);
          }
        }
        const m = s / 64,
          n = t / 64;
        const c1 = 2.55 ** 2,
          c2 = 7.65 ** 2;
        ssimSum +=
          ((2 * m * n + c1) * (2 * (st / 64 - m * n) + c2)) /
          ((m * m + n * n + c1) * ((ss + tt) / 64 - m * m - n * n + c2));
      }
    }
  }
  const count = w * h * 3;
  return {
    ssim: (ssimSum * 64) / count,
    psnr: square === 0 ? Infinity : 10 * Math.log10((255 ** 2 * count) / square),
    mae: abs / count,
  };
}

describe("curated background presets", () => {
  it("exports all 10 presets and resolves case-insensitively with trimming", () => {
    expect(Object.keys(BACKGROUND_PRESETS).sort()).toEqual([...EXPECTED_PRESETS].sort());
    for (const name of EXPECTED_PRESETS) {
      expect(resolveBackgroundPreset(name)).toBe(BACKGROUND_PRESETS[name]);
      expect(resolveBackgroundPreset(`  ${name.toUpperCase()}  `)).toBe(BACKGROUND_PRESETS[name]);
    }
    expect(resolveBackgroundPreset("#123456")).toBe("#123456");
    expect(resolveBackgroundPreset("linear-gradient(90deg, #000, #fff)")).toBe(
      "linear-gradient(90deg, #000, #fff)",
    );
    // Prototype keys must pass through untouched.
    expect(resolveBackgroundPreset("toString")).toBe("toString");
    expect(resolveBackgroundPreset("constructor")).toBe("constructor");
  });

  it("paints every preset natively in Skia and passes blood-bridge validation", () => {
    const c = createCanvas(160, 90);
    const ctx = c.getContext("2d");
    for (const name of EXPECTED_PRESETS) {
      expect(paintBackground(ctx, name, 160, 90), name).toBe(true);
      const cfg = resolveConfig({ frame: { background: name } });
      expect(unsupportedByBlood(cfg), name).toBeUndefined();
    }
  });

  it("resolves preset names inside buildRenderPlanV1", () => {
    const framesDir = join(root, "preset-frames");
    mkdirSync(framesDir, { recursive: true });
    writeFileSync(join(framesDir, "f000000.jpg"), "a");
    const cfg = resolveConfig({
      output: { width: 640, height: 360, fps: 10 },
      frame: { background: "  MIDNIGHT " },
    });
    const plan = planRender(manifest([], { duration: 100, config: cfg }), cfg);
    const exported = buildRenderPlanV1({
      cfg,
      setup: plan.setup,
      instructions: plan.instructions,
      framesDir,
      outputPath: join(root, "preset.mp4"),
      background: { css: "  MIDNIGHT " },
      fonts: [],
      draft: false,
      withAudio: false,
    });
    expect(exported.background).toEqual({ css: BACKGROUND_PRESETS.midnight });
  });
});

describe("corner logo / watermark (frame.logo)", () => {
  it("decodes string and object forms and validates bounds", () => {
    expect(decodeUserConfigSync({ frame: { logo: "./logo.png" } }).frame?.logo).toBe("./logo.png");
    expect(
      decodeUserConfigSync({
        frame: { logo: { path: "./logo.png", position: "top-left", height: 28, opacity: 0.7 } },
      }).frame?.logo,
    ).toEqual({ path: "./logo.png", position: "top-left", height: 28, opacity: 0.7 });
    expect(() =>
      decodeUserConfigSync({ frame: { logo: { path: "./logo.png", opacity: 1.5 } } }),
    ).toThrow(/opacity/);
    expect(() =>
      decodeUserConfigSync({ frame: { logo: { path: "./logo.png", height: 0 } } }),
    ).toThrow(/height/);
    expect(() =>
      decodeUserConfigSync({ frame: { logo: { path: "./logo.png", margin: -4 } } }),
    ).toThrow(/margin/);
  });

  it("fills defaults and resolves relative paths from base", () => {
    expect(resolveLogo(undefined)).toBeNull();
    expect(resolveLogo("./mark.png")).toEqual({
      path: "./mark.png",
      position: "bottom-right",
      height: 36,
      opacity: 0.85,
      margin: 28,
    });
    expect(withLogoFrom({ frame: { logo: "assets/mark.png" } }, "/demo")).toEqual({
      frame: { logo: "/demo/assets/mark.png" },
    });
    expect(
      withLogoFrom({ frame: { logo: { path: "mark.png", position: "top-right" } } }, "/demo"),
    ).toEqual({
      frame: { logo: { path: "/demo/mark.png", position: "top-right" } },
    });
    const abs = { frame: { logo: "/abs/mark.png" } };
    expect(withLogoFrom(abs, "/demo")).toBe(abs);
  });

  it("computes corner positions from natural aspect ratio scaled by uiBase", () => {
    const base = resolveLogo({ path: "/abs/logo.png", height: 30, margin: 20, opacity: 0.6 })!;
    expect(
      logoLayout({ ...base, position: "top-left" }, "/abs/logo.png", 200, 100, 1000, 500, 2),
    ).toEqual({
      path: "/abs/logo.png",
      x: 40,
      y: 40,
      w: 120,
      h: 60,
      opacity: 0.6,
    });
    expect(
      logoLayout({ ...base, position: "bottom-right" }, "/abs/logo.png", 200, 100, 1000, 500, 2),
    ).toEqual({
      path: "/abs/logo.png",
      x: 840,
      y: 400,
      w: 120,
      h: 60,
      opacity: 0.6,
    });
    expect(
      logoLayout({ ...base, position: "top-right" }, "/abs/logo.png", 200, 100, 1000, 500, 1),
    ).toMatchObject({ x: 920, y: 20, w: 60, h: 30 });
    expect(
      logoLayout({ ...base, position: "bottom-left" }, "/abs/logo.png", 200, 100, 1000, 500, 1),
    ).toMatchObject({ x: 20, y: 450, w: 60, h: 30 });
  });

  it("omits setup.logo when unset", () => {
    const cfg = resolveConfig({ output: { width: 640, height: 360, fps: 10 } });
    const plan = planRender(manifest([], { duration: 100 }), cfg);
    expect("logo" in plan.setup).toBe(false);
  });
});

describe("animated chapter progress bar (chapters.progressBar)", () => {
  const planOne = (m: RecordingManifest, c: ScenarioConfig, unedited: Unedited) =>
    planRender(m, c, null, null, unedited);

  it("decodes boolean and object forms and applies theme.accent default", () => {
    expect(decodeUserConfigSync({ chapters: { progressBar: true } }).chapters?.progressBar).toBe(
      true,
    );
    expect(
      decodeUserConfigSync({
        chapters: { progressBar: { position: "top", height: 6, labels: true } },
      }).chapters?.progressBar,
    ).toEqual({ position: "top", height: 6, labels: true });
    expect(() => decodeUserConfigSync({ chapters: { progressBar: { height: 0 } } })).toThrow(
      /height/,
    );

    expect(resolveProgressBar(undefined)).toBeNull();
    expect(resolveProgressBar(false)).toBeNull();
    expect(resolveProgressBar(true)).toEqual({
      position: "bottom",
      height: 4,
      color: "#ffffff",
      trackColor: "rgba(255,255,255,0.22)",
      labels: false,
    });
    expect(resolveProgressBar(true, { accent: "#22d3ee" })?.color).toBe("#22d3ee");
    expect(resolveProgressBar({ color: "#f97316" }, { accent: "#22d3ee" })?.color).toBe("#f97316");
  });

  it("omits progressBar and progress when disabled and emits 1 segment on single takes", () => {
    const offCfg = resolveConfig({
      output: { width: 640, height: 360, fps: 10, motionBlur: { enabled: false } },
    });
    const off = planRender(manifest([], { duration: 500 }), offCfg);
    expect("progressBar" in off.setup).toBe(false);
    expect("progress" in off.instructions[0]).toBe(false);

    const onCfg = resolveConfig({
      output: { width: 640, height: 360, fps: 10, motionBlur: { enabled: false } },
      chapters: { progressBar: true },
      theme: { accent: "#38bdf8" },
    });
    const on = planRender(manifest([], { duration: 500 }), onCfg);
    expect(on.setup.progressBar).toMatchObject({
      position: "bottom",
      color: "#38bdf8",
      trackColor: "rgba(255,255,255,0.22)",
      labels: false,
      segments: [{ label: "", start: 0, end: 1 }],
    });
    expect(on.setup.progressBar!.height).toBeCloseTo(4 * on.setup.uiBase);
    expect(on.instructions[0].progress).toBe(0);
    expect(on.instructions.at(-1)?.progress).toBe(1);
  });

  it("emits normalized chapter segments and monotonic progress across chaptered takes", () => {
    const makeTake = (chapters: { name: string; duration: number }[]): ChapteredTake => {
      const manifests = chapters.map((c) => manifest([], { duration: c.duration }));
      return {
        dir: "/tmp/take",
        takePath: "/tmp/take/take.json",
        take: {
          version: 1,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          config: resolveConfig(),
          chapters: chapters.map((c, i) => ({
            name: c.name,
            dir: `chapters/0${i + 1}`,
            setup: i > 0,
            status: "recorded" as const,
          })),
        },
        chapters: chapters.map((c, i) => ({
          index: i + 1,
          name: c.name,
          rel: `chapters/0${i + 1}`,
          manifest: manifests[i],
          layout: null,
        })),
        manifest: manifests[0],
        dropped: false,
        left: [],
      };
    };

    const ct = makeTake([
      { name: "Intro", duration: 1000 },
      { name: "Build", duration: 2000 },
      { name: "Ship", duration: 1000 },
    ]);
    const cfg: UserScenarioConfig = {
      output: { width: 640, height: 360, fps: 10, motionBlur: { enabled: false } },
      chapters: { transition: "cut", progressBar: { labels: true, position: "top" } },
    };
    const plan = planChapters(ct, resolveConfig(cfg), planOne);
    expect(plan.instructions).toHaveLength(40);
    expect(plan.setup.progressBar?.segments).toEqual([
      { label: "Intro", start: 0, end: 0.25 },
      { label: "Build", start: 0.25, end: 0.75 },
      { label: "Ship", start: 0.75, end: 1 },
    ]);
    expect(plan.instructions[0].progress).toBe(0);
    expect(plan.instructions.at(-1)?.progress).toBe(1);
    for (let i = 1; i < plan.instructions.length; i++) {
      expect(plan.instructions[i].progress!).toBeGreaterThan(plan.instructions[i - 1].progress!);
    }
  });

  it("normalizes oklch colors in progressBar when exporting a Blood plan", () => {
    const framesDir = join(root, "pb-frames");
    mkdirSync(framesDir, { recursive: true });
    writeFileSync(join(framesDir, "f000000.jpg"), "a");
    const cfg = resolveConfig({
      output: { width: 640, height: 360, fps: 10 },
      chapters: {
        progressBar: {
          color: "oklch(70% 0.15 220)",
          trackColor: "oklch(100% 0 0 / 25%)",
        },
      },
    });
    expect(unsupportedByBlood(cfg)).toBeUndefined();
    const plan = planRender(manifest([], { duration: 100, config: cfg }), cfg);
    const exported = buildRenderPlanV1({
      cfg,
      setup: plan.setup,
      instructions: plan.instructions,
      framesDir,
      outputPath: join(root, "pb.mp4"),
      background: { css: "ocean" },
      fonts: [],
      draft: false,
      withAudio: false,
    });
    expect(exported.background).toEqual({ css: BACKGROUND_PRESETS.ocean });
    expect(exported.setup.progressBar?.color).toMatch(/^rgba\(/);
    expect(exported.setup.progressBar?.trackColor).toMatch(/^rgba\(/);
  });
});

describe.skipIf(!existsSync(GPU_BINARY))(
  "Skia vs Metal parity (preset + logo + progress bar)",
  () => {
    type ParityCase = {
      skia: Uint8Array;
      gpu: Uint8Array;
      width: number;
      height: number;
    };
    let combo: ParityCase;
    const presetCases = new Map<string, ParityCase>();
    let topBarCase: ParityCase;
    let opaqueCardCase: ParityCase;
    let opaqueCardHidden: {
      gpuExactDiff: number;
      skiaExactDiff: number;
    };
    let e2eResult: {
      skiaRenderer: string;
      skiaExists: boolean;
      gpuRenderer: string;
      gpuExists: boolean;
    };

    function runGpu(
      dir: string,
      setup: CompositorSetup,
      instruction: FrameInstruction,
      backgroundCss: string,
      fonts: ReturnType<typeof overlayFontFiles>,
      tag: string,
    ): Uint8Array {
      const planPath = join(dir, `plan-${tag}.json`);
      const outPath = join(dir, `out-${tag}.rgba`);
      writeFileSync(
        planPath,
        JSON.stringify({
          version: 1,
          setup,
          framesDir: dir,
          outputPath: outPath,
          background: { css: backgroundCss },
          fonts,
          format: "rgba",
          encoder: "videotoolbox",
          fps: 25,
          crf: 18,
          lossless: false,
          draft: false,
          maxBytes: null,
          frames: [{ instruction, repeat: 1, ptsNs: 0, durationNs: 40000000 }],
        }),
      );
      execFileSync(GPU_BINARY, ["render", planPath]);
      return new Uint8Array(readFileSync(outPath));
    }

    beforeAll(async () => {
      const fonts = overlayFontFiles();
      for (const { path, family, weight } of fonts) {
        GlobalFonts.registerFromPath(path, family, { weight });
      }

      // 1. Combined aurora preset + PNG watermark logo + 3-segment labeled progress bar.
      {
        const dir = join(root, "parity");
        mkdirSync(dir, { recursive: true });
        const pagePng = makePagePng(832, 432);
        const logoPng = makeLogoPng(128, 64);
        writeFileSync(join(dir, "page.png"), pagePng);
        writeFileSync(join(dir, "logo.png"), logoPng);
        const W = 960;
        const H = 544;
        const content = { x: 64, y: 56, w: 832, h: 432 };
        const logo = logoLayout(
          resolveLogo({
            path: join(dir, "logo.png"),
            position: "top-right",
            height: 32,
            margin: 20,
            opacity: 0.85,
          })!,
          join(dir, "logo.png"),
          128,
          64,
          W,
          H,
          1,
        );
        const setup: CompositorSetup = {
          width: W,
          height: H,
          window: content,
          content,
          shadow: { blur: 36, offsetY: 12, color: "rgba(0,0,0,0.45)" },
          bar: null,
          borderRadius: 18,
          uiBase: 1,
          font: overlayFont(),
          cursor: { size: 20, style: "arrow", color: "#ffb020", clickScale: true },
          keys: { fontSize: 22, position: "bottom", offset: 0.08 },
          captions: { fontSize: 22, position: "bottom", offset: 0.08, maxWidth: 0.8 },
          callouts: { fontSize: 18, color: "#ffb020", maxWidth: 260 },
          logo,
          progressBar: {
            position: "bottom",
            height: 4,
            color: "#22d3ee",
            trackColor: "rgba(255,255,255,0.22)",
            labels: true,
            segments: [
              { label: "Intro", start: 0, end: 0.3 },
              { label: "Editor", start: 0.3, end: 0.7 },
              { label: "Export", start: 0.7, end: 1 },
            ],
          },
        };
        const instruction: FrameInstruction = {
          file: "page.png",
          cam: { px: 480, py: 272, scale: 1 },
          cursor: null,
          ripples: [],
          uiScale: 1,
          hud: null,
          progress: 0.52,
        };
        const img = new Image();
        img.src = pagePng;
        const logoImg = new Image();
        logoImg.src = logoPng;
        const canvas = createCanvas(W, H);
        const bg = createCanvas(W, H);
        expect(paintBackground(bg.getContext("2d"), "aurora", W, H)).toBe(true);
        drawComposite(
          {
            ctx: canvas.getContext("2d"),
            canvas,
            setup,
            img,
            bg,
            logo: logoImg,
            makeCanvas: createCanvas,
            makePath: (d) => new Path2D(d),
            cache: {},
          },
          instruction,
        );
        const gpu = runGpu(
          dir,
          setup,
          instruction,
          resolveBackgroundPreset("aurora"),
          fonts,
          "combo",
        );
        combo = { skia: new Uint8Array(canvas.data()), gpu, width: W, height: H };
      }

      // 2. All 10 curated background presets.
      {
        const dir = join(root, "all-presets");
        mkdirSync(dir, { recursive: true });
        const pagePng = makePagePng(256, 144);
        writeFileSync(join(dir, "page.png"), pagePng);
        const W = 320;
        const H = 184;
        const content = { x: 32, y: 20, w: 256, h: 144 };
        const setup: CompositorSetup = {
          width: W,
          height: H,
          window: content,
          content,
          shadow: false,
          bar: null,
          borderRadius: 12,
          uiBase: 1,
          font: overlayFont(),
          cursor: { size: 20, style: "arrow", color: "#fff", clickScale: true },
          keys: { fontSize: 16, position: "bottom", offset: 0.08 },
          captions: { fontSize: 16, position: "bottom", offset: 0.08, maxWidth: 0.8 },
        };
        const instruction: FrameInstruction = {
          file: "page.png",
          cam: { px: W / 2, py: H / 2, scale: 1 },
          cursor: null,
          ripples: [],
          uiScale: 1,
          hud: null,
        };
        const img = new Image();
        img.src = pagePng;
        for (const name of EXPECTED_PRESETS) {
          const canvas = createCanvas(W, H);
          const bg = createCanvas(W, H);
          expect(paintBackground(bg.getContext("2d"), name, W, H), name).toBe(true);
          drawComposite(
            {
              ctx: canvas.getContext("2d"),
              canvas,
              setup,
              img,
              bg,
              makeCanvas: createCanvas,
              makePath: (d) => new Path2D(d),
              cache: {},
            },
            instruction,
          );
          const gpu = runGpu(dir, setup, instruction, resolveBackgroundPreset(name), [], name);
          presetCases.set(name, { skia: new Uint8Array(canvas.data()), gpu, width: W, height: H });
        }
      }

      // 3. Top bar without labels + opaque title card hiding logo and progress bar.
      {
        const dir = join(root, "top-and-card");
        mkdirSync(dir, { recursive: true });
        const pagePng = makePagePng(832, 432);
        const logoPng = makeLogoPng(64, 32);
        writeFileSync(join(dir, "page.png"), pagePng);
        writeFileSync(join(dir, "logo.png"), logoPng);
        const W = 960;
        const H = 544;
        const content = { x: 64, y: 56, w: 832, h: 432 };
        const logo = logoLayout(
          resolveLogo({ path: join(dir, "logo.png"), height: 32, margin: 20, opacity: 0.85 })!,
          join(dir, "logo.png"),
          64,
          32,
          W,
          H,
          1,
        );
        const setup: CompositorSetup = {
          width: W,
          height: H,
          window: content,
          content,
          shadow: false,
          bar: null,
          borderRadius: 16,
          uiBase: 1,
          font: overlayFont(),
          cursor: { size: 20, style: "arrow", color: "#fff", clickScale: true },
          keys: { fontSize: 16, position: "bottom", offset: 0.08 },
          captions: { fontSize: 16, position: "bottom", offset: 0.08, maxWidth: 0.8 },
          logo,
          progressBar: {
            position: "top",
            height: 4,
            color: "#fbbf24",
            trackColor: "rgba(255,255,255,0.22)",
            labels: false,
            segments: [
              { label: "A", start: 0, end: 0.5 },
              { label: "B", start: 0.5, end: 1 },
            ],
          },
        };
        const img = new Image();
        img.src = pagePng;
        const logoImg = new Image();
        logoImg.src = logoPng;
        const bg = createCanvas(W, H);
        expect(paintBackground(bg.getContext("2d"), "midnight", W, H)).toBe(true);

        const renderOne = (tag: string, extra: Partial<FrameInstruction>): ParityCase => {
          const instruction: FrameInstruction = {
            file: "page.png",
            cam: { px: W / 2, py: H / 2, scale: 1 },
            cursor: null,
            ripples: [],
            uiScale: 1,
            hud: null,
            ...extra,
          };
          const canvas = createCanvas(W, H);
          drawComposite(
            {
              ctx: canvas.getContext("2d"),
              canvas,
              setup,
              img,
              bg,
              logo: logoImg,
              makeCanvas: createCanvas,
              makePath: (d) => new Path2D(d),
              cache: {},
            },
            instruction,
          );
          const gpu = runGpu(
            dir,
            setup,
            instruction,
            resolveBackgroundPreset("midnight"),
            fonts,
            tag,
          );
          return { skia: new Uint8Array(canvas.data()), gpu, width: W, height: H };
        };

        topBarCase = renderOne("top-bar", { progress: 0.65 });
        opaqueCardCase = renderOne("opaque-card", {
          progress: 0.65,
          card: { title: "Screenplay", subtitle: "A quick tour of the workspace", alpha: 1 },
        });
        const plainSetup: CompositorSetup = {
          ...setup,
          logo: undefined,
          progressBar: undefined,
        };
        const plainInstruction: FrameInstruction = {
          file: "page.png",
          cam: { px: W / 2, py: H / 2, scale: 1 },
          cursor: null,
          ripples: [],
          uiScale: 1,
          hud: null,
          card: { title: "Screenplay", subtitle: "A quick tour of the workspace", alpha: 1 },
        };
        const plainCanvas = createCanvas(W, H);
        drawComposite(
          {
            ctx: plainCanvas.getContext("2d"),
            canvas: plainCanvas,
            setup: plainSetup,
            img,
            bg,
            makeCanvas: createCanvas,
            makePath: (d) => new Path2D(d),
            cache: {},
          },
          plainInstruction,
        );
        const plainGpu = runGpu(
          dir,
          plainSetup,
          plainInstruction,
          resolveBackgroundPreset("midnight"),
          fonts,
          "plain-card",
        );
        const plainSkia = new Uint8Array(plainCanvas.data());
        let gpuExactDiff = 0;
        let skiaExactDiff = 0;
        for (let i = 0; i < plainGpu.length; i++) {
          gpuExactDiff = Math.max(gpuExactDiff, Math.abs(opaqueCardCase.gpu[i] - plainGpu[i]));
          skiaExactDiff = Math.max(skiaExactDiff, Math.abs(opaqueCardCase.skia[i] - plainSkia[i]));
        }

        opaqueCardHidden = { gpuExactDiff, skiaExactDiff };
      }

      // 4. End-to-end render() pipeline on both Skia and Metal.
      {
        const takeDir = join(root, "e2e-take");
        const framesDir = join(takeDir, "frames");
        mkdirSync(framesDir, { recursive: true });
        writeFileSync(join(framesDir, "f000000.png"), makePagePng(320, 180));
        writeFileSync(join(takeDir, "brand.png"), makeLogoPng(96, 48));
        const m = manifest([], {
          viewport: { width: 320, height: 180, deviceScaleFactor: 1 },
          duration: 500,
          config: {
            output: { width: 320, height: 180, fps: 10, motionBlur: { enabled: false } },
            frame: { background: "cobalt", padding: 16, logo: "brand.png" },
            chapters: { progressBar: { labels: false } },
          },
        });
        m.frames = [{ t: 0, file: "f000000.png" }];
        writeFileSync(join(takeDir, "manifest.json"), JSON.stringify(m));

        const prevRenderer = process.env.SCREENPLAY_RENDERER;
        const prevBinary = process.env.SCREENPLAY_GPU_BINARY;
        try {
          process.env.SCREENPLAY_GPU_BINARY = GPU_BINARY;

          process.env.SCREENPLAY_RENDERER = "skia";
          const skiaRes = await Effect.runPromise(
            render({
              recordingDir: takeDir,
              outFile: join(takeDir, "skia.mp4"),
              contactSheet: false,
            }).pipe(Effect.provide(RenderLayer)),
          );

          process.env.SCREENPLAY_RENDERER = "blood-only";
          const gpuRes = await Effect.runPromise(
            render({
              recordingDir: takeDir,
              outFile: join(takeDir, "metal.mp4"),
              contactSheet: false,
            }).pipe(Effect.provide(RenderLayer)),
          );
          e2eResult = {
            skiaRenderer: skiaRes.renderer,
            skiaExists: existsSync(skiaRes.outFile),
            gpuRenderer: gpuRes.renderer,
            gpuExists: existsSync(gpuRes.outFile),
          };
        } finally {
          if (prevRenderer === undefined) delete process.env.SCREENPLAY_RENDERER;
          else process.env.SCREENPLAY_RENDERER = prevRenderer;
          if (prevBinary === undefined) delete process.env.SCREENPLAY_GPU_BINARY;
          else process.env.SCREENPLAY_GPU_BINARY = prevBinary;
        }
      }
    }, 60_000);

    it("matches Skia on aurora preset, PNG watermark logo, and 3-segment labeled progress bar", () => {
      const metrics = comparePixels(combo.skia, combo.gpu, combo.width, combo.height);
      console.log("preset+logo+progress parity:", metrics);
      expect(metrics.ssim).toBeGreaterThanOrEqual(0.99);
      expect(metrics.psnr).toBeGreaterThanOrEqual(38);
      expect(metrics.mae).toBeLessThanOrEqual(2);
    });

    it("renders all 10 background presets identically on Skia and Metal", () => {
      for (const name of EXPECTED_PRESETS) {
        const c = presetCases.get(name)!;
        const metrics = comparePixels(c.skia, c.gpu, c.width, c.height);
        expect(metrics.ssim, name).toBeGreaterThanOrEqual(0.99);
        expect(metrics.psnr, name).toBeGreaterThanOrEqual(45);
        expect(metrics.mae, name).toBeLessThanOrEqual(1);
      }
    });

    it("hides logo and progress bar under opaque title cards and matches top bar without labels", () => {
      const topMetrics = comparePixels(
        topBarCase.skia,
        topBarCase.gpu,
        topBarCase.width,
        topBarCase.height,
      );
      expect(topMetrics.ssim).toBeGreaterThanOrEqual(0.99);
      expect(topMetrics.psnr).toBeGreaterThanOrEqual(38);
      expect(topMetrics.mae).toBeLessThanOrEqual(2);

      expect(opaqueCardHidden.gpuExactDiff).toBe(0);
      expect(opaqueCardHidden.skiaExactDiff).toBe(0);
    });

    it("renders end-to-end through render() on both Skia and Metal", () => {
      expect(e2eResult).toEqual({
        skiaRenderer: "native",
        skiaExists: true,
        gpuRenderer: "blood",
        gpuExists: true,
      });
    });
  },
);
