import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas, Image } from "@napi-rs/canvas";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveConfig, resolvePip, type ResolvedPip } from "../src/config.js";
import { Ffmpeg, resolveFfmpeg } from "../src/ffmpeg.js";
import { loadScenario } from "../src/load-scenario.js";
import { resolveGpuBinary } from "../src/gpu-binary.js";
import { decodeUserConfig } from "../src/schema/config.js";
import { preparePip, preparePipVideo, type PipVideoFrame } from "../src/compositor/pip.js";
import { planRender, renderRecording } from "../src/compositor/render.js";
import { collapseRepeats } from "../src/compositor/repeats.js";
import { manifest } from "./helpers.js";

const video = "camera clip.mp4";
const dimensions = { width: 320, height: 200 };
const take = manifest([], {
  duration: 1200,
  config: {
    viewport: dimensions,
    frame: { padding: 0, borderRadius: 0, shadow: false, background: "#243850" },
    output: { ...dimensions, fps: 10, workers: 1, encoder: "x264", crf: 8 },
  },
});
take.frames = [{ t: 0, file: "still.png" }];

describe("frame.pip", () => {
  it("validates both forms and fills the same defaults", () => {
    const decode = (pip: unknown) => Effect.runSync(decodeUserConfig({ frame: { pip } }));
    expect(decode(video).frame?.pip).toBe(video);
    expect(decode({ path: video, volume: 0 }).frame?.pip).toEqual({ path: video, volume: 0 });
    expect(resolvePip(video)).toEqual({
      path: video,
      position: "bottom-right",
      size: 200,
      shape: "circle",
      margin: 28,
      border: 3,
      borderColor: "rgba(255,255,255,0.88)",
      shadow: true,
      startAt: 0,
      volume: 1,
    });
    expect(resolvePip({ path: video })).toEqual(resolvePip(video));
    for (const invalid of [
      {},
      { path: "" },
      { path: video, shape: "square" },
      { path: video, startAt: -1 },
    ])
      expect(() => decode(invalid)).toThrow();
  });

  it("scales with the page, clamps the box and leaves unconfigured plans untouched", () => {
    const bare = planRender(take, take.config);
    expect(bare.setup).not.toHaveProperty("pip");
    expect(bare.instructions[0]).not.toHaveProperty("pipFile");
    const plan = planRender(take, resolveConfig(take.config, { frame: { pip: video } }));
    expect(plan.setup.pip).toMatchObject({ size: 90, x: 202, y: 82 });
    const half = planRender(
      take,
      resolveConfig(take.config, {
        output: { width: 160, height: 100 },
        frame: { pip: { path: video, position: "top-left", size: 70, border: 4 } },
      }),
    );
    expect(half.setup.pip).toMatchObject({ size: 35, x: 14, y: 14, border: 2 });
  });

  it("collapses only equal camera frames on a still page, including the cut back to the page", () => {
    const still = planRender(take, take.config).instructions[0];
    const a = { ...still, pipFile: "a.png" },
      b = { ...still, pipFile: "b.png" };
    expect(collapseRepeats([a, a, b, still, still], ".").repeats).toEqual([2, 1, 2]);
  });
});

const ffmpeg = resolveFfmpeg();
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "screenplay-pip-"));
  mkdirSync(join(dir, "frames"));
  const page = createCanvas(dimensions.width, dimensions.height);
  const ctx = page.getContext("2d");
  ctx.fillStyle = "#243850";
  ctx.fillRect(0, 0, page.width, page.height);
  writeFileSync(join(dir, "frames", "still.png"), page.toBuffer("image/png"));
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(take));
  // A changing gradient and a tone with a silent lead-in. Seeking 0.2 s should remove that silence.
  execFileSync(ffmpeg, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "nullsrc=s=160x100:r=10:d=1,geq=lum='65+75*X/W+35*Y/H':cb='60+14*N':cr='200-12*N'",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=880:sample_rate=48000:duration=1,volume='gte(t,0.2)':eval=frame",
    "-c:v",
    "libx264",
    "-c:a",
    "aac",
    join(dir, video),
  ]);
  execFileSync(ffmpeg, [
    "-v",
    "error",
    "-i",
    join(dir, video),
    "-c:v",
    "copy",
    "-an",
    join(dir, "silent.mp4"),
  ]);
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("resolves a scenario clip from the folder containing the scenario", async () => {
  const path = join(dir, "scenario.mjs");
  writeFileSync(path, `export default { config: { frame: { pip: "${video}" } }, async run() {} };`);
  expect((await loadScenario(path)).config?.frame?.pip).toBe(join(dir, video));
});

describe.each(["gif", "webp"] as const)("camera frames for %s", (format) => {
  const { instructions } = planRender(take, take.config);
  instructions[0].card = { alpha: 1, title: "Intro" };
  instructions[1].fade = { alpha: 0.5, from: { ...instructions[1] } };
  const image = new Image();
  let muted = false;
  beforeAll(async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sound = yield* preparePip({
          pip: resolvePip(video),
          size: 81,
          output: { ...take.config.output, format, fps: 5 },
          duration: 600,
          instructions,
          dir,
          segDir: dir,
        });
        muted = sound === undefined;
        if (instructions[1].pipFile) image.src = readFileSync(instructions[1].pipFile);
      }).pipe(Effect.scoped, Effect.provide(Ffmpeg.layer)),
    );
  });
  it("skips audio and opaque cards, shares a dissolve frame and cleans up the sampled clip", () => {
    expect(muted).toBe(true);
    expect(instructions[0]).not.toHaveProperty("pipFile");
    expect(instructions[1].fade?.from.pipFile).toBe(instructions[1].pipFile);
    expect([image.width, image.height]).toEqual([81, 81]);
    expect(instructions[2].pipFile).toMatch(/pip_000003\.png$/);
    expect(instructions[3]).not.toHaveProperty("pipFile");
    expect(existsSync(join(dir, "pip-frames"))).toBe(false);
  });
});

describe("preparePipVideo (zero-PNG Blood path)", () => {
  it("writes zero PNG files, attaches pipVideo/pipTimeMs while active, and omits them past EOF", async () => {
    const { instructions } = planRender(take, take.config);
    instructions[0].card = { alpha: 1, title: "Intro" };
    instructions[1].fade = { alpha: 0.5, from: { ...instructions[1] } };
    const pipDir = mkdtempSync(join(tmpdir(), "screenplay-pip-zero-png-"));
    try {
      let hasSound = false;
      await Effect.runPromise(
        Effect.gen(function* () {
          const sound = yield* preparePipVideo({
            pip: resolvePip({ path: video, startAt: 0.2, volume: 0.5 }),
            output: { ...take.config.output, format: "mp4", fps: 10 },
            duration: 1200,
            instructions,
            dir,
          });
          hasSound = sound !== undefined;
        }).pipe(Effect.provide(Ffmpeg.layer)),
      );
      expect(hasSound).toBe(true);
      expect(instructions[0]).not.toHaveProperty("pipVideo");
      const f1 = instructions[1] as PipVideoFrame;
      expect(f1.pipVideo).toBe(join(dir, video));
      expect(f1.pipTimeMs).toBe(300);
      expect(f1.fade).toBeDefined();
      const f1From = f1.fade!.from as PipVideoFrame;
      expect(f1From.pipVideo).toBe(join(dir, video));
      expect(f1From.pipTimeMs).toBe(300);
      // 1.0s clip - 0.2s startAt = 0.8s active -> frame 7 (700ms) active, frame 8 (800ms) inactive.
      expect((instructions[7] as PipVideoFrame).pipVideo).toBe(join(dir, video));
      expect(instructions[8]).not.toHaveProperty("pipVideo");
      expect(instructions[8]).not.toHaveProperty("pipTimeMs");
      expect(existsSync(join(pipDir, "pip-frames"))).toBe(false);
    } finally {
      rmSync(pipDir, { recursive: true, force: true });
    }
  });
});

async function renderPip(
  renderer: "skia" | "blood-only",
  pip: Partial<ResolvedPip>,
  format = "mp4",
) {
  vi.stubEnv("SCREENPLAY_RENDERER", renderer);
  const result = await renderRecording({
    recordingDir: dir,
    resetLook: true,
    contactSheet: false,
    outFile: join(dir, `${renderer}-${pip.shape ?? "circle"}.${format}`),
    config: { frame: { pip: { path: video, size: 80, startAt: 0.2, volume: 0.5, ...pip } } },
  });
  expect(existsSync(join(dir, ".segments"))).toBe(false);
  return result.outFile;
}

// Compare the camera region only, with 16 px around the 80 px clip to include its shadow.
const side = 112;
const stride = side * side * 3;
function pixels(file: string) {
  return execFileSync(ffmpeg, [
    "-v",
    "error",
    "-i",
    file,
    "-vf",
    "crop=112:112:196:76",
    "-pix_fmt",
    "rgb24",
    "-f",
    "rawvideo",
    "-",
  ]);
}

function checkVideo(rgb: Buffer, shape: ResolvedPip["shape"]) {
  expect(rgb.length).toBe(12 * stride);
  const red = (frame: number, x = 56, y = 56) => rgb[stride * frame + 3 * (x + side * y)];
  expect(red(0)).toBeGreaterThan(160);
  expect(red(0) - red(6)).toBeGreaterThan(65);
  expect(red(0, 16, 16)).toBeLessThan(60);
  expect(red(0, 56, 16)).toBeGreaterThan(190);
  if (shape === "circle") expect(red(0, 24, 24)).toBeLessThan(60);
  else expect(red(0, 24, 24)).toBeGreaterThan(120);
  // By the last camera frame the gradient is blue. The next frame shows the dark page.
  const blue = (frame: number) => rgb[stride * frame + 3 * (56 + side * 56) + 2];
  expect(blue(7)).toBeGreaterThan(180);
  expect(blue(8)).toBeLessThan(100);
}

function audio(file: string) {
  const pcm = execFileSync(ffmpeg, [
    "-v",
    "error",
    "-i",
    file,
    "-map",
    "0:a:0",
    "-ar",
    "48000",
    "-ac",
    "1",
    "-f",
    "f32le",
    "-",
  ]);
  return new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4);
}

function checkAudio(samples: Float32Array) {
  expect(samples.length / 48000).toBeCloseTo(0.8, 1);
  const start = samples.subarray(2400, 7200);
  const rms = Math.sqrt(start.reduce((sum, x) => sum + x * x, 0) / start.length);
  expect(rms).toBeCloseTo(0.044, 2);
}

const gpu = resolveGpuBinary();
describe.each(["circle", "squircle"] as const)("%s camera on a still page", (shape) => {
  let skia: Buffer, skiaAudio: Float32Array;
  let metal: Buffer, metalAudio: Float32Array;
  beforeAll(async () => {
    const file = await renderPip("skia", { shape });
    skia = pixels(file);
    skiaAudio = audio(file);
    if ("path" in gpu) {
      const output = await renderPip("blood-only", { shape });
      metal = pixels(output);
      metalAudio = audio(output);
    }
  }, 30_000);

  it("renders a moving, bordered clip in Skia, then removes it and mixes the trimmed audio", () => {
    checkVideo(skia, shape);
    checkAudio(skiaAudio);
  });

  it.skipIf("error" in gpu)("matches Skia in an end-to-end Metal MP4", () => {
    checkVideo(metal, shape);
    checkAudio(metalAudio);
    const n = 8 * stride;
    let absolute = 0,
      square = 0;
    for (let i = 0; i < n; i++) {
      const delta = skia[i] - metal[i];
      absolute += Math.abs(delta);
      square += delta * delta;
    }
    const mae = absolute / n,
      psnr = 10 * Math.log10((255 ** 2 * n) / square);
    console.info(shape, { mae, psnr });
    expect(mae).toBeLessThan(2);
    expect(psnr).toBeGreaterThan(35);
  });
});

describe("camera audio", () => {
  let webm: Float32Array;
  const streams = new Map<string, string>();
  beforeAll(async () => {
    webm = audio(await renderPip("skia", { shape: "circle" }, "webm"));
    for (const [name, pip] of [
      ["muted", { volume: 0 }],
      ["no audio stream", { path: "silent.mp4" }],
    ] as const) {
      const file = await renderPip("skia", pip);
      streams.set(
        name,
        spawnSync(ffmpeg, ["-hide_banner", "-i", file], { encoding: "utf8" }).stderr,
      );
    }
  }, 30_000);

  it("mixes the same trimmed audio into WebM", () => checkAudio(webm));
  it.each(["muted", "no audio stream"])("leaves the video silent with %s", (name) => {
    expect(streams.get(name)).toContain("Video:");
    expect(streams.get(name)).not.toContain("Audio:");
  });
});
