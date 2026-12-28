import assert from "node:assert/strict";
import { createCanvas, loadImage, Path2D } from "@napi-rs/canvas";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { buildRenderPlanV1 } from "../src/compositor/blood-bridge.js";
import { drawFrame, layerFile, type FrameInstruction } from "../src/compositor/draw.js";
import { liftGeometry, LIFT_IN, LIFT_OUT } from "../src/compositor/lift.js";
import { planRender, planTake } from "../src/compositor/render.js";
import { resolveConfig } from "../src/config.js";
import { maskPlate, savePlate } from "../src/runner/lift.js";
import { decodeUserConfigSync } from "../src/schema/config.js";
import { decodeManifestSync } from "../src/schema/manifest.js";
import type { RecordedEvent } from "../src/types.js";
import { manifest } from "./helpers.js";

const config = resolveConfig({
  viewport: { width: 320, height: 192, deviceScaleFactor: 1 },
  output: { width: 320, height: 192, fps: 50, motionBlur: { enabled: false } },
  frame: { padding: 0, borderRadius: 0, shadow: false },
  zoom: { auto: false },
  cursor: { enabled: false },
  idleTrim: { enabled: false },
});
const plate = {
  type: "lift",
  id: "lift-1",
  t: 100,
  file: "layers/lift-1.png",
  rect: { x: 100, y: 56, width: 120, height: 80 },
  radius: 10,
  elevation: 40,
  scale: 1.2,
  backdropBlur: 4,
  dim: 0.2,
  specular: true,
} satisfies RecordedEvent;
const span = { start: plate.t, end: 1300, plate };
const take = manifest([plate, { type: "unlift", t: span.end }], { config, duration: 2000 });
const content = { x: 0, y: 0, w: 320, h: 192 };
const at = (t: number) => liftGeometry(span, t, content, 1);

describe("lift timing and geometry", () => {
  it("eases in and out, sweeps once, and omits the layer at rest", () => {
    assert.equal(at(99), undefined);
    assert.equal(at(100), undefined);
    const half = at(100 + LIFT_IN / 2)!;
    assert.ok(half.progress > 0 && half.progress < 1);
    expect(half.dim).toBeCloseTo(plate.dim * half.progress);
    expect(half.backdropBlur).toBeCloseTo(4 * half.progress);
    expect(half.rect.w).toBeCloseTo(120 * (1 + 0.2 * half.progress));
    const up = at(100 + LIFT_IN)!;
    assert.equal(up.progress, 1);
    assert.deepEqual(up.rect, { x: 88, y: 48, w: 144, h: 96 });
    assert.equal(up.radius, 12);
    assert.ok(up.shadowY > half.shadowY && up.shadowBlur > half.shadowBlur);
    assert.ok(half.specularPhase! < up.specularPhase!);
    assert.equal(at(span.end)!.specularPhase, 1);
    const leaving = at(span.end + LIFT_OUT / 2)!;
    expect(leaving.progress).toBeCloseTo(1 - half.progress);
    assert.equal(at(span.end + LIFT_OUT), undefined);
  });

  it("lowers an interrupted lift from its actual height", () => {
    const interrupted = { ...span, end: 150 };
    const after = liftGeometry(interrupted, 151, content, 1)!;
    assert.ok(after.progress < at(150)!.progress);
    expect(after.progress).toBeCloseTo(at(150)!.progress, 4);
  });

  it("uses the Ry Rx normal and composition density for parallax, including reversed tilt", () => {
    const view = { ...content, x: 14, y: 7 };
    const flat = liftGeometry(span, 600, view, 2)!;
    assert.deepEqual(flat.source, { x: 214, y: 119, w: 240, h: 160 });
    for (const sign of [-1, 1]) {
      const rx = sign * 0.1,
        ry = sign * 0.25;
      const tilted = liftGeometry(span, 600, view, 2, { rx, ry, perspective: 900 })!;
      expect(tilted.rect.x - flat.rect.x).toBeCloseTo(-80 * Math.cos(rx) * Math.sin(ry));
      expect(tilted.rect.y - flat.rect.y).toBeCloseTo(80 * Math.sin(rx));
      assert.equal(tilted.rect.w, flat.rect.w);
    }
  });

  it("applies 3D perspective tilt and Z-parallax to centered lifts when frame.tilt is enabled", () => {
    const tiltedCfg = resolveConfig(config, {
      frame: { padding: 24, tilt: { maxDeg: 12, perspective: 950 } },
    });
    const frames = planRender(take, tiltedCfg).instructions;
    const early = frames[18];
    const late = frames[55];
    assert.ok(early.lift && late.lift);
    assert.ok(early.cam.tilt && late.cam.tilt);
    assert.ok(Math.abs(early.cam.tilt.ry) > 0.05);
    assert.ok(Math.sign(early.cam.tilt.ry) !== Math.sign(late.cam.tilt.ry));
    assert.ok(Math.abs(early.lift.rect.x - late.lift.rect.x) > 4);
  });

  it("retimes an existing plate on the unedited clock and retains the original take", () => {
    const changed = resolveConfig(
      config,
      decodeUserConfigSync({
        edits: [
          { lift: true, at: "0.2s", until: 1.1, backdropBlur: 0, elevation: 80, specular: false },
          { caption: "Demo", at: 0.5, until: 1.3 },
        ],
      }),
    );
    const frames = planRender(take, changed).instructions;
    assert.equal(frames[10].lift, undefined);
    assert.equal(frames[30].lift!.shadowY, at(600)!.shadowY * 2);
    assert.equal(frames[30].lift!.backdropBlur, 0);
    assert.equal(frames[30].lift!.specularPhase, undefined);
    assert.equal(frames[30].caption?.text, "Demo");
    assert.equal(frames[70].lift, undefined);
    assert.equal(plate.elevation, 40);
    assert.throws(() => planRender(manifest([], { config }), changed), /recorded plate/);
    assert.throws(() => decodeUserConfigSync({ edits: [{ lift: true, elevation: -1 }] }));
  });

  it("retunes only the selected chapter and resolves each plate alongside its own frames", () => {
    const cfg = resolveConfig(config, {
      chapters: { transition: "cut" },
      edits: [
        { lift: true, chapter: "Second", at: 0.1, until: 1.3, specular: false, elevation: 0 },
      ],
    });
    const chapters = ["First", "Second"].map((name, i) => ({
      name,
      index: i + 1,
      rel: `chapters/${i + 1}`,
      manifest: take,
      layout: null,
    }));
    const { instructions } = Effect.runSync(
      planTake(take, cfg, null, null, {
        dir: "/take",
        takePath: "/take/take.json",
        manifest: take,
        dropped: false,
        left: [],
        chapters,
        take: {
          version: 1,
          createdAt: "",
          updatedAt: "",
          config,
          chapters: chapters.map(({ name, rel }) => ({
            name,
            dir: rel,
            setup: false,
            status: "recorded",
          })),
        },
      }),
    );
    const raised = instructions.filter((f) => f.lift?.progress === 1);
    assert.equal(layerFile(raised[0]), "chapters/1/layers/lift-1.png");
    assert.ok(raised[0].lift!.shadowBlur > 0);
    assert.equal(layerFile(raised.at(-1)!), "chapters/2/layers/lift-1.png");
    assert.equal(raised.at(-1)!.lift!.shadowBlur, 0);
    assert.equal(raised.at(-1)!.lift!.specularPhase, undefined);
  });

  it("serializes only active lifts, with a take-relative manifest and absolute V1 texture", () => {
    const decoded = decodeManifestSync(take);
    assert.deepEqual(decoded.events[1], plate);
    const { setup, instructions } = planRender(decoded, config);
    const lifted = { ...instructions[30], file: "page.png" };
    const plan = buildRenderPlanV1({
      cfg: config,
      setup,
      instructions: [lifted, lifted],
      framesDir: "/take/frames",
      outputPath: "/out.mp4",
      fonts: [],
      background: { css: "#000" },
      draft: false,
      withAudio: false,
    });
    assert.equal(plan.version, 1);
    assert.equal(plan.frames[0].repeat, 2);
    assert.equal(plan.frames[0].instruction.lift?.file, "/take/layers/lift-1.png");
    assert.equal(lifted.lift?.file, plate.file);
    assert.equal(
      layerFile({ ...lifted, file: "chapters/02-dialog/frames/a.png" }),
      "chapters/02-dialog/layers/lift-1.png",
    );
    assert.ok(!("lift" in instructions[0]));
    assert.throws(() =>
      decodeManifestSync({ ...take, events: [{ ...plate, file: "../escape.png" }] }),
    );
  });
});

describe("lifted plate privacy and pixels", () => {
  it("burns overlapping masks at device density before writing a transparent plate", async () => {
    const c = createCanvas(240, 160);
    const g = c.getContext("2d");
    g.fillStyle = "#ff0000";
    g.fillRect(0, 0, 240, 160);
    const png = await maskPlate(c.toBuffer("image/png"), plate.rect, 10, [
      { x: 90, y: 80, width: 30.3, height: 18 },
      { x: 217, y: 88, width: 50, height: 10 },
    ]);
    const image = await loadImage(png);
    g.clearRect(0, 0, 240, 160);
    g.drawImage(image, 0, 0);
    const pixel = (x: number, y: number) => [...g.getImageData(x, y, 1, 1).data];
    assert.equal(pixel(0, 0)[3], 0);
    for (const x of [0, 40, 46, 239]) assert.deepEqual(pixel(x, 66), [32, 33, 36, 255]);
    assert.deepEqual(pixel(110, 66), [255, 0, 0, 255]);
    await assert.rejects(maskPlate(png, plate.rect, 10, [{ ...plate.rect, x: NaN }]), /redaction/);
  });

  it("embeds only masked pixels when the take folder has not been assigned", async () => {
    const c = createCanvas(120, 80);
    const g = c.getContext("2d");
    g.fillStyle = "red";
    g.fillRect(0, 0, 120, 80);
    const saved = await Effect.runPromise(
      savePlate(undefined, plate.id, c.toBuffer("image/png"), plate.rect, plate.radius, [
        plate.rect,
      ]),
    );
    assert.equal(saved.file, plate.file);
    assert.ok(saved.png);
    const image = await loadImage(Buffer.from(saved.png, "base64"));
    g.clearRect(0, 0, 120, 80);
    g.drawImage(image, 0, 0);
    const pixels = g.getImageData(0, 0, 120, 80).data;
    assert.equal(pixels[3], 0);
    for (let i = 0; i < pixels.length; i += 4)
      if (pixels[i + 3] > 0)
        assert.ok(pixels[i] <= pixels[i + 2], "red pixels survived around a masked corner");
  });

  it("keeps the frozen mask and the moving target covered together", () => {
    const m = manifest(
      [
        { type: "redact", t: 0, id: "r", target: "input" },
        { type: "track", t: 0, id: "r", rects: [{ x: 112, y: 80, width: 10, height: 12 }] },
        plate,
        { type: "track", t: 400, id: "r", rects: [{ x: 240, y: 80, width: 10, height: 12 }] },
      ],
      { config, duration: 1200 },
    );
    const frame = planRender(m, config).instructions[30];
    assert.deepEqual(
      frame.redact?.map((b) => b.x).sort((a, b) => a - b),
      [109, 237],
    );
  });

  it("dims and blurs the base, clips rounded corners, carries late masks and sweeps light", () => {
    const { setup, instructions } = planRender(take, config);
    const frame = instructions[30];
    const page = createCanvas(320, 192);
    const bg = page.getContext("2d");
    bg.fillStyle = "#fff";
    bg.fillRect(0, 0, 320, 192);
    bg.fillStyle = "#000";
    for (let x = 0; x < 60; x += 2) bg.fillRect(x, 0, 1, 192);
    const card = createCanvas(120, 80);
    const c = card.getContext("2d");
    c.fillStyle = "#ff0000";
    c.fillRect(0, 0, 120, 80);
    const draw = (f: FrameInstruction) => {
      const canvas = createCanvas(320, 192);
      drawFrame(
        {
          ctx: canvas.getContext("2d"),
          canvas,
          setup,
          bg: null,
          img: null,
          makePath: (d) => new Path2D(d),
          makeCanvas: createCanvas,
          cache: {},
        },
        f,
        (file) => (file.includes("layers") ? card : page),
      );
      return (x: number, y: number) => [...canvas.getContext("2d").getImageData(x, y, 1, 1).data];
    };
    const noLight = { ...frame, lift: { ...frame.lift!, specularPhase: undefined } };
    const dark = draw(noLight);
    assert.ok(Math.abs(dark(24, 24)[0] - dark(25, 24)[0]) < 8);
    assert.equal(dark(294, 24)[0], 204);
    assert.deepEqual(dark(160, 96), [255, 0, 0, 255]);
    assert.ok(dark(88, 48)[1] > 80);
    assert.ok(dark(160, 150)[0] < dark(160, 30)[0]);
    const light = draw({ ...frame, lift: { ...frame.lift!, specularPhase: 0.5 } });
    assert.ok(light(160, 96)[1] > dark(160, 96)[1]);
    const masked = draw({
      ...noLight,
      redact: [{ x: 105, y: 70, w: 10, h: 18, style: "blur", amount: 12 }],
    });
    assert.deepEqual(masked(99, 75), [32, 33, 36, 255]);
    assert.deepEqual(masked(118, 75), [255, 0, 0, 255]);
  });
});
