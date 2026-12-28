import { createCanvas, Path2D } from "@napi-rs/canvas";
import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config.js";
import { springStep } from "../src/motion.js";
import { decodeUserConfigSync } from "../src/schema/config.js";
import type { ScenarioConfig, UserScenarioConfig } from "../src/types.js";
import { buildRenderPlanV1 } from "../src/compositor/blood-bridge.js";
import { planChapters, type ChapteredTake } from "../src/compositor/chapters.js";
import { drawFrame, type CompositorSetup, type FrameInstruction } from "../src/compositor/draw.js";
import {
  cardEntrance,
  cursorPose,
  cursorVariant,
  kineticWord,
  makeCameraEvaluator,
  planCamera,
} from "../src/compositor/plan.js";
import { planRender } from "../src/compositor/render.js";
import { addTilt } from "../src/compositor/tilt.js";
import { manifest } from "./helpers.js";

const cfg = (patch: UserScenarioConfig = {}) =>
  resolveConfig(
    {
      viewport: { width: 320, height: 180 },
      output: { width: 320, height: 180, fps: 30, motionBlur: { enabled: false } },
      frame: { padding: 30, borderRadius: 8, shadow: { blur: 12, offsetY: 4 } },
      cursor: { size: 210 },
      captions: { fontSize: 96 },
    },
    patch,
  );
const single = manifest([], { config: cfg(), duration: 1000 });
single.frames = single.frames.slice(0, 1);
const base = planRender(single, cfg());
const still = base.instructions[0];

function pixels(setup: CompositorSetup, f: FrameInstruction) {
  const { width: w, height: h } = setup;
  const canvas = createCanvas(w, h),
    bg = createCanvas(w, h);
  const b = bg.getContext("2d"),
    gradient = b.createLinearGradient(0, 0, w, 0);
  gradient.addColorStop(0, "#333");
  gradient.addColorStop(1, "#ddd");
  b.fillStyle = gradient;
  b.fillRect(0, 0, w, h);
  drawFrame(
    {
      ctx: canvas.getContext("2d"),
      canvas,
      bg,
      setup,
      img: null,
      cache: {},
      makeCanvas: createCanvas,
      makePath: (d) => new Path2D(d),
    },
    f,
    (file) => {
      const image = createCanvas(w, h);
      const c = image.getContext("2d");
      c.fillStyle = file.startsWith("a/") ? "#ff0000" : "#0000ff";
      c.fillRect(0, 0, w, h);
      c.fillStyle = "#fff";
      c.fillRect(80, 0, 3, h);
      return image;
    },
  );
  return canvas.data();
}

describe("physical camera", () => {
  it.each([0, 8, 20, 30, 1000])("composes exact intervals at damping %i", (damping) => {
    const spec = { stiffness: 100, damping, mass: 1 };
    const initial = { position: -0.5, velocity: 4 };
    const a = springStep(initial, 1, 0.23, spec);
    const b = springStep(a, 1, 0.33, spec);
    const c = springStep(initial, 1, 0.56, spec);
    expect(c.position).toBeCloseTo(b.position, 10);
    expect(c.velocity).toBeCloseTo(b.velocity, 10);
    expect(springStep(a, -1, 0, spec)).toEqual(a);
    expect(Number.isFinite(springStep(initial, 1, 1000, spec).position)).toBe(true);
  });

  it("matches a free oscillator and distinguishes preset responses", () => {
    const initial = { position: 0, velocity: 0 };
    const first = springStep(initial, 1, Math.PI / 4, { stiffness: 8, mass: 2, damping: 0 });
    expect(first.position).toBeCloseTo(1, 10);
    expect(first.velocity).toBeCloseTo(2, 10);
    expect(springStep(initial, 1, 0.18, "snappy").position).toBeGreaterThan(1);
    expect(springStep(initial, 1, 0.18, "smooth").position).toBeGreaterThan(
      springStep(initial, 1, 0.18, "gentle").position,
    );
  });

  it("retains pan and log zoom momentum when a shorter move interrupts a longer one", () => {
    const m = manifest(
      [
        {
          type: "zoom",
          t: 0,
          target: { cx: 230, cy: 120, scale: 1.6 },
          duration: 700,
          easing: "smooth",
          source: "manual",
        },
        {
          type: "zoom",
          t: 130,
          target: { cx: 100, cy: 20, scale: 1.2 },
          duration: 320,
          easing: "linear",
          source: "manual",
        },
      ],
      { config: cfg() },
    );
    const keys = planCamera(m, cfg({ zoom: { spring: "gentle" } }));
    const at = makeCameraEvaluator(keys, 320, 180);
    const after = at(130.001),
      mid = at(130),
      before = at(129.999);
    for (const axis of ["cx", "cy", "scale"] as const) {
      const speed = (mid[axis] - before[axis]) * 1000;
      expect(speed).toBeGreaterThan(0);
      expect((after[axis] - mid[axis]) * 1000).toBeCloseTo(speed, 4);
    }
    expect(at(1800).cx).toBeCloseTo(100);
    expect(at(130)).toEqual(mid);
    expect(planCamera(m, cfg({ camera: { physics: "spring" } }))[0].spring).toBe("smooth");
    expect(planCamera(m, cfg({ camera: { physics: "bezier" }, zoom: { spring: true } }))).toEqual(
      planCamera(m, cfg()),
    );
  });

  it("keeps the backdrop covered when an underdamped return overshoots full view", () => {
    const key = { cx: 160, cy: 90, scale: 2 };
    const at = makeCameraEvaluator(
      [
        { t: 0, duration: 0, target: key, easing: "linear", follow: false },
        {
          t: 100,
          duration: 700,
          target: { ...key, scale: 1 },
          easing: "linear",
          follow: false,
          spring: "snappy",
        },
      ],
      320,
      180,
    );
    expect(at(150).scale).toBeGreaterThan(1);
    expect(at(280).scale).toBe(1);
  });

  it("carries a bounded tilt impulse into a stop and clears it at a cut", () => {
    const frames = Array.from({ length: 80 }, (_, i) => ({
      ...still,
      cam: { px: Math.min(160, 60 + i * 20), py: 90, scale: 1 },
    }));
    addTilt(
      frames,
      frames.map(() => false),
      cfg().output,
      { maxDeg: 5, perspective: 700 },
      true,
    );
    const yaw = (f: FrameInstruction) => f.cam.tilt?.ry ?? 0;
    expect(yaw(frames[7])).toBeGreaterThan(0);
    expect(Math.abs(yaw(frames[79]))).toBeLessThan(1e-5);
    const cut = frames
      .slice(0, 10)
      .map(({ cam: { px, py, scale }, ...rest }) => ({ ...rest, cam: { px, py, scale } }));
    addTilt(
      cut,
      cut.map((_, i) => i === 6),
      cfg().output,
      { maxDeg: 5, perspective: 700 },
      true,
    );
    expect(yaw(cut[6])).toBe(0);
  });
});

it("validates the motion controls and rejects unsafe oscillator and backdrop values", () => {
  const look = {
    camera: { physics: "spring" },
    zoom: { spring: { preset: "smooth", damping: 18, mass: 1.2, stiffness: 175 } },
    frame: {
      dynamicShadow: true,
      backdropMotion: { grain: 0.45, parallax: 0.25, animatedMesh: true },
    },
    captions: { style: "kinetic" },
    cards: { entrance: "slide-up" },
    cursor: { variant: "grabbing" },
    chapters: { transition: "zoom-through" },
  };
  expect(decodeUserConfigSync(look)).toEqual(look);
  for (const spring of [{ mass: 0 }, { stiffness: -2 }, { damping: -1 }, "bad"])
    expect(() => decodeUserConfigSync({ zoom: { spring } })).toThrow();
  for (const backdropMotion of [{ grain: NaN }, { parallax: 1.2 }, { grain: -1 }])
    expect(() => decodeUserConfigSync({ frame: { backdropMotion } })).toThrow();
  expect(() => decodeUserConfigSync({ camera: { physics: "bad" } })).toThrow();
});

it("uses the duration of each word and holds the final word through fade-out", () => {
  expect(kineticWord("a longer word", 0)?.index).toBe(0);
  expect(kineticWord("a longer word", 0.22)?.index).toBe(1);
  expect(kineticWord("one two", 0.25)?.scale).toBeCloseTo(1.12);
  expect(kineticWord("one two", 0.5)).toEqual({ index: 1, scale: 1 });
  expect(kineticWord("one two", 2)).toEqual({ index: 1, scale: 1 });
  expect(kineticWord("  ", 0.5)).toBeUndefined();
});

it.each(["spring", "fade", "slide-up"] as const)(
  "staggers %s entrances without shifting the final baseline",
  (mode) => {
    const early = cardEntrance(mode, 100, 2400, 1080)!;
    expect(early.title.alpha).toBeGreaterThan(0);
    expect(early.subtitle.alpha).toBe(0);
    expect(early.title.offset > 0).toBe(mode !== "fade");
    expect(cardEntrance(mode, 700, 2400, 1080)).toEqual({
      title: { alpha: 1, offset: 0 },
      subtitle: { alpha: 1, offset: 0 },
    });
    expect(cardEntrance(undefined, 0, 2400, 1080)).toBeUndefined();
  },
);

it("keeps dither deterministic, moves the mesh, and decouples zoom and shadow", () => {
  const look = {
    ...base.setup,
    backdropMotion: { parallax: 0, grain: 0.7, animatedMesh: true },
    dynamicShadow: true,
  };
  const image = pixels(look, still);
  expect(image.equals(pixels(look, still))).toBe(true);
  expect(image.equals(pixels(look, { ...still, backdropTime: 1 }))).toBe(false);
  expect(
    image.equals(pixels({ ...look, backdropMotion: { ...look.backdropMotion, grain: 0 } }, still)),
  ).toBe(false);
  const zoom = {
    ...still,
    cam: { ...still.cam, scale: 1.12, tilt: { rx: 0.1, ry: -0.12, perspective: 800 } },
  };
  const fixed = pixels(look, zoom);
  expect(image.subarray(0, 20)).toEqual(fixed.subarray(0, 20));
  expect(fixed.equals(pixels({ ...look, dynamicShadow: false }, zoom))).toBe(false);
  expect(
    fixed.equals(
      pixels({ ...look, backdropMotion: { ...look.backdropMotion, parallax: 1 } }, zoom),
    ),
  ).toBe(false);
});

it("maps DOM cursor hints, honours the override and relaxes a short press", () => {
  const samples = [
    { t: 0, x: 0, y: 45, variant: cursorVariant("text") },
    { t: 200, x: 260, y: 45 },
  ];
  const downs = [{ t: 30, up: 50 }];
  expect(cursorPose(samples, downs, 75, cfg().cursor, false)?.variant).toBe("ibeam");
  const cursor = cfg({ cursor: { variant: "pointer" } }).cursor;
  const pose = cursorPose(samples, downs, 90, cursor, false)!;
  expect(pose.variant).toBe("pointer");
  expect(pose.angle).toBeGreaterThan(0);
  expect(pose.press).toBeGreaterThan(0.8);
  expect(cursorPose(samples, downs, 90, cursor, true)?.angle).toBe(0);
  expect(cursorPose(samples, downs, 800, cursor, false)?.press).toBe(0);
  const images = new Set<string>();
  for (const variant of ["pointer", "arrow", "ibeam", "grab", "grabbing"] as const) {
    const cur = { ...pose, x: 130, y: 80, visible: true, pressed: true, variant };
    const image = pixels(base.setup, { ...still, cursor: cur });
    expect(image.equals(pixels(base.setup, { ...still, cursor: { ...cur, press: 0 } }))).toBe(
      false,
    );
    images.add(image.toString("base64"));
  }
  expect(images.size).toBe(5);
});

function joined(transition: ScenarioConfig["chapters"]["transition"], duration = 1000) {
  const config = cfg({ chapters: { transition, duration: 300 } });
  const chapters = ["a", "b", "c"].map((name, i) => ({
    index: i + 1,
    name,
    rel: name,
    layout: null,
    manifest: manifest([{ type: "sound", t: 0, file: name }], { config, duration }),
  }));
  const ct: ChapteredTake = {
    chapters,
    manifest: chapters[0].manifest,
    dir: "",
    takePath: "",
    dropped: false,
    left: [],
    take: {
      version: 1,
      config,
      createdAt: "",
      updatedAt: "",
      chapters: chapters.map(({ name }) => ({ name, dir: name, status: "recorded", setup: false })),
    },
  };
  return planChapters(ct, config, (m, c) => planRender(m, c));
}

it.each(["slide", "whip-pan", "zoom-through"] as const)(
  "joins live %s frames with travel blur and synchronized audio",
  (kind) => {
    const plan = joined(kind);
    const live = plan.instructions.filter((f) => f.fade);
    expect(live.length).toBe(18);
    expect(plan.instructions.length).toBe(72);
    expect(plan.sounds.map((s) => s.at)).toEqual([0, 700, 1400]);
    expect(plan.chapterStarts.map((s) => s.at)).toEqual([0, 700, 1400]);
    expect(new Set(live.map((f) => f.file)).size).toBe(18);
    expect(new Set(live.map((f) => f.fade!.from.file)).size).toBe(18);
    const mid = live[4],
      fade = mid.fade!;
    expect(fade.alpha).toBeCloseTo(0.5);
    expect(fade.motion?.kind).toBe(kind);
    expect(fade.motion!.blur).toBeGreaterThan(live[0].fade!.motion!.blur);
    const image = pixels(plan.setup, mid);
    expect(
      image.equals(pixels(plan.setup, { ...mid, fade: { ...fade, motion: { kind, blur: 0 } } })),
    ).toBe(false);
    const min = kind === "zoom-through" ? 110 : 220;
    expect(image[4 * (90 * 320 + 70)]).toBeGreaterThan(min);
    expect(image[4 * (90 * 320 + 250) + 2]).toBeGreaterThan(min);
    const tiny = joined(kind, 120);
    expect(tiny.instructions.every((f) => !f.fade?.from.fade)).toBe(true);
  },
);

it("carries a saved look through the planner, shutter, Skia draw and V1 export", () => {
  const config = cfg(
    decodeUserConfigSync({
      camera: { physics: "spring" },
      frame: {
        tilt: true,
        dynamicShadow: true,
        backdropMotion: { parallax: 0.25, grain: 0.5, animatedMesh: true },
      },
      theme: { accent: "#fa7a22" },
      cursor: { variant: "grab" },
      output: { motionBlur: { enabled: true, samples: 5 } },
      captions: { style: "kinetic" },
      cards: { entrance: "slide-up", intro: { title: "Start", subtitle: "Here", duration: 900 } },
    }),
  );
  const m = manifest(
    [
      { type: "caption", t: 0, text: "one two", hold: 800 },
      { type: "mouse", t: 0, x: 10, y: 20 },
      { type: "mousedown", t: 90, x: 80, y: 45, button: "left" },
      { type: "mouseup", t: 180, x: 80, y: 45, button: "left" },
      {
        type: "zoom",
        t: 0,
        target: { cx: 80, cy: 45, scale: 1.9 },
        duration: 500,
        source: "manual",
        easing: "linear",
      },
    ],
    { config, duration: 1200 },
  );
  m.frames = m.frames.slice(0, 1);
  const plan = planRender(m, config);
  const { setup, instructions } = plan;
  const live = instructions[32];
  expect(live.caption?.word?.index).toBe(0);
  expect(instructions[45].caption?.word?.index).toBe(1);
  expect(live.cam.tilt?.rx).toBeGreaterThan(0);
  expect(live.cursor?.press).toBeGreaterThan(0.5);
  expect(live.blur?.[0].cursor?.variant).toBe("grab");
  expect(instructions[2].card?.entrance?.subtitle.alpha).toBe(0);
  const plain = { ...live, caption: { text: "one two", alpha: 1 } };
  expect(pixels(setup, live).equals(pixels(setup, plain))).toBe(false);
  const exported = buildRenderPlanV1({
    cfg: config,
    setup,
    instructions,
    framesDir: ".",
    outputPath: "unused",
    background: { css: "#111" },
    fonts: [],
    draft: false,
    withAudio: false,
  });
  expect(exported.version).toBe(1);
  expect(exported.setup).toMatchObject({
    dynamicShadow: true,
    backdropMotion: config.frame.backdropMotion,
    cursor: { variant: "grab" },
    captions: { style: "kinetic", accent: "#fa7a22" },
  });
  expect(exported.frames.length).toBe(instructions.length);
  expect(exported.frames[32].instruction.backdropTime).toBeCloseTo(32 / 30);
  expect(exported.frames[32].instruction.caption?.word?.box?.w).toBeGreaterThan(0);
  expect(exported.frames[2].instruction.card?.split).toBeGreaterThan(0);
  expect(live.caption?.word).not.toHaveProperty("box");
  expect(still).not.toHaveProperty("backdropTime");
  expect(base.setup).not.toHaveProperty("dynamicShadow");
});
