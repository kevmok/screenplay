import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { createCanvas, Image, Path2D } from "@napi-rs/canvas";
import { paintBackground } from "../src/compositor/background.js";
import { deviceLayout, deviceWarning } from "../src/compositor/device.js";
import { drawComposite, type DrawEnv } from "../src/compositor/draw.js";
import { layout, planRender } from "../src/compositor/render.js";
import { touchAt } from "../src/compositor/plan.js";
import { resolveConfig, resolveCursorStyle, resolveDevice, viewports } from "../src/config.js";
import { presets } from "../src/presets.js";
import { decodeUserConfig, ScenarioConfig } from "../src/schema/config.js";
import type { DeviceConfig, RecordedEvent, UserScenarioConfig } from "../src/types.js";
import { manifest } from "./helpers.js";

const phone: DeviceConfig = {
  kind: "phone",
  color: "dark",
  statusBar: true,
  time: "9:30",
  camera: "hole",
  homeIndicator: true,
};
const inside = (
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
) =>
  a.x >= b.x - 1e-6 &&
  a.y >= b.y - 1e-6 &&
  a.x + a.w <= b.x + b.w + 1e-6 &&
  a.y + a.h <= b.y + b.h + 1e-6;

/** A take on a phone: a tap at (195, 400) held from 1000 to 1090 ms. */
const phoneTake = (look: UserScenarioConfig) => {
  const cfg = resolveConfig({
    viewport: viewports.phone,
    output: { width: 540, height: 960, motionBlur: { enabled: false } },
    frame: { shadow: false },
    ...look,
  });
  const events: RecordedEvent[] = [
    { type: "mouse", t: 0, x: 100, y: 100 },
    { type: "mouse", t: 900, x: 195, y: 400 },
    { type: "mousedown", t: 1000, x: 195, y: 400 },
    { type: "mouseup", t: 1090, x: 195, y: 400 },
  ];
  return { cfg, m: manifest(events, { config: cfg }) };
};

describe("device layout", () => {
  it("fits a phone inside the padding, centred, with the page's shape below the status bar", () => {
    const d = deviceLayout(phone, 1080, 1920, 96, 390, 844, false);
    assert.isTrue(inside(d.body, { x: 96, y: 96, w: 1080 - 192, h: 1920 - 192 }));
    assert.closeTo(d.body.x + d.body.w / 2, 540, 1e-6);
    assert.closeTo(d.body.y + d.body.h / 2, 960, 1e-6);
    assert.closeTo(d.page.w / d.page.h, 390 / 844, 1e-9);
    assert.isTrue(inside(d.page, d.screen) && inside(d.screen, d.body));
    // The status bar sits above the page, so it never covers the page's own header.
    assert.closeTo(d.status!.box.y + d.status!.box.h, d.page.y, 1e-6);
    assert.closeTo(d.page.y + d.page.h, d.screen.y + d.screen.h, 1e-6);
    assert.closeTo(
      d.bodyRadius - d.screenRadius,
      d.screen.x - d.body.x,
      1e-6,
      "the body's corners are concentric with the screen's",
    );
    assert.isTrue(
      d.buttons.some((b) => b.x < d.body.x) &&
        d.buttons.some((b) => b.x + b.w > d.body.x + d.body.w),
      "buttons on both sides",
    );
  });

  it("stands a phone in a 16:9 frame, and turns it on its side for a landscape page", () => {
    const standing = deviceLayout(phone, 1920, 1080, 96, 390, 844, false);
    assert.closeTo(standing.body.h, 1080 - 192 - 2 * 0.008 * standing.unit, 1e-6, "height-bound");
    const side = deviceLayout(phone, 1920, 1080, 96, 844, 390, false);
    assert.isNull(side.status, "a phone on its side hides the status bar");
    assert.closeTo(side.page.w / side.page.h, 844 / 390, 1e-9);
    assert.isTrue(
      side.camera.x < side.screen.x + side.screen.w / 4,
      "the camera turns to the left edge",
    );
    assert.isTrue(
      side.buttons.some((b) => b.y < side.body.y),
      "the side buttons turn to the top",
    );
    const tablet = deviceLayout({ ...phone, kind: "tablet" }, 1920, 1080, 96, 1180, 820, false);
    assert.isNotNull(tablet.status, "a tablet keeps its status bar on its side");
    assert.strictEqual(tablet.camera.shape, "lens");
    assert.isTrue(tablet.camera.x < tablet.screen.x, "a tablet's camera sits in the bezel");
  });

  it("replaces the window, and fill draws none", () => {
    const cfg = resolveConfig({ frame: { device: "phone", window: "macos" } });
    const l = layout(cfg, 390, 844);
    assert.isNull(l.bar);
    assert.isNotNull(l.device);
    assert.deepStrictEqual(l.content, l.device!.page);
    const fill = layout(resolveConfig({ frame: { device: "phone", fit: "fill" } }), 390, 844);
    assert.isNull(fill.device);
    assert.deepStrictEqual(
      resolveDevice(resolveConfig({ frame: { device: { color: "light" } } }).frame),
      { ...phone, color: "light" },
    );
  });
});

describe("device camera", () => {
  it("shows the whole page on the screen at scale 1, and zooms inside the screen", () => {
    const { cfg, m } = phoneTake({ frame: { device: "phone", shadow: false } });
    const plan = planRender(m, cfg);
    const d = plan.setup.device!;
    const first = plan.instructions[0];
    assert.closeTo(first.cam.px, d.page.x + d.page.w / 2, 1e-6);
    assert.closeTo(first.cam.py, d.page.y + d.page.h / 2, 1e-6);
    assert.isFalse(plan.setup.shadow, "the device draws its own shadow");

    const zoomed = phoneTake({ frame: { device: "phone", shadow: false } });
    zoomed.m.events.splice(1, 0, {
      type: "zoom",
      t: 100,
      target: { cx: 60, cy: 200, scale: 2 },
      duration: 300,
      easing: "smooth",
      source: "manual",
    });
    const zp = planRender(zoomed.m, zoomed.cfg);
    const ins = zp.instructions[45];
    assert.closeTo(ins.cam.scale, 2, 1e-6);
    // The view, half the page wide, stays on the page even for a target near its edge: the
    // body and background never show through the screen.
    const visW = d.page.w / 2,
      visH = d.page.h / 2;
    assert.isAtLeast(ins.cam.px - visW / 2, d.page.x - 1e-6);
    assert.isAtMost(ins.cam.py + visH / 2, d.page.y + d.page.h + 1e-6);
  });

  it("draws a touch only around a tap, and the body the same whatever the camera does", () => {
    const { cfg, m } = phoneTake({
      frame: { device: "phone", shadow: false, background: "#203040" },
    });
    const plan = planRender(m, cfg);
    assert.strictEqual(plan.setup.cursor.style, "touch");
    const at = (ms: number) => plan.instructions[Math.round((ms * 60) / 1000)];
    assert.isFalse(at(600).cursor!.visible, "no finger while the cursor travels");
    assert.isTrue(at(1040).cursor!.visible && at(1040).cursor!.pressed);
    assert.isFalse(at(1600).cursor!.visible);

    const W = 540,
      H = 960;
    const draw = (ins: (typeof plan.instructions)[number]) => {
      const canvas = createCanvas(W, H);
      const bg = createCanvas(W, H);
      paintBackground(bg.getContext("2d"), "#203040", W, H);
      const src = createCanvas(390, 844);
      const s = src.getContext("2d");
      s.fillStyle = "#ffffff";
      s.fillRect(0, 0, 390, 844);
      s.fillStyle = "#1040c0";
      s.fillRect(0, 0, 390, 60);
      const img = new Image();
      img.src = src.toBuffer("image/png");
      const env: DrawEnv = {
        ctx: canvas.getContext("2d"),
        canvas,
        setup: plan.setup,
        img,
        bg,
        makeCanvas: (w, h) => createCanvas(w, h),
        makePath: (p) => new Path2D(p),
        cache: {},
      };
      drawComposite(env, ins);
      return (x: number, y: number) =>
        Array.from(
          canvas.getContext("2d").getImageData(Math.round(x), Math.round(y), 1, 1).data,
        ).slice(0, 3);
    };
    const d = plan.setup.device!;
    const px = draw(at(600));
    assert.deepStrictEqual(px(4, 4), [0x20, 0x30, 0x40], "the background shows around the body");
    assert.isBelow(
      Math.max(...px(d.screen.x - 2, d.screen.y + d.screen.h / 2)),
      20,
      "a dark bezel beside the screen",
    );
    assert.deepStrictEqual(
      px(d.page.x + d.page.w / 2, d.page.y + d.page.h / 2),
      [255, 255, 255],
      "the page on the screen",
    );
    const bar = px(d.status!.box.x + 6, d.status!.box.y + d.status!.box.h - 2);
    assert.isTrue(
      Math.abs(bar[0] - 0x10) < 8 && Math.abs(bar[2] - 0xc0) < 8,
      `the status bar takes the page's top colour, got ${bar}`,
    );

    const tap = draw(at(1040));
    const c = at(1040).cursor!;
    assert.isBelow(
      tap(c.x, c.y)[0],
      230,
      "the touch indicator greys the white page where it lands",
    );
    // The rim, outside the screen, is drawn the same with and without the touch.
    assert.deepStrictEqual(
      tap(d.body.x + 1.5, d.body.y + d.body.h / 2),
      px(d.body.x + 1.5, d.body.y + d.body.h / 2),
    );
  });

  it("fades a touch in before it lands and out where it lifted", () => {
    const samples = [
      { t: 0, x: 0, y: 0 },
      { t: 900, x: 50, y: 60 },
      { t: 1000, x: 50, y: 60 },
      { t: 1090, x: 50, y: 60 },
      { t: 1300, x: 300, y: 300 },
    ];
    const downs = [{ t: 1000, up: 1090, x: 50, y: 60 }];
    assert.isNull(touchAt(samples, downs, 800));
    const coming = touchAt(samples, downs, 950)!;
    assert.closeTo(coming.alpha, 0.5, 1e-9);
    assert.isFalse(coming.pressed);
    assert.deepStrictEqual(touchAt(samples, downs, 1050), {
      x: 50,
      y: 60,
      alpha: 1,
      pressed: true,
    });
    const going = touchAt(samples, downs, 1200)!;
    assert.deepInclude(
      going,
      { x: 50, y: 60, pressed: false },
      "it stays where it lifted while the cursor moves on",
    );
    assert.isTrue(going.alpha > 0 && going.alpha < 1);
    assert.isNull(touchAt(samples, downs, 1500));
  });
});

describe("mobile capture", () => {
  it("auto is a touch on a touch take and an arrow otherwise", () => {
    assert.strictEqual(resolveCursorStyle("auto", { hasTouch: true }), "touch");
    assert.strictEqual(resolveCursorStyle("auto", {}), "arrow");
    assert.strictEqual(resolveCursorStyle("dot", { hasTouch: true }), "dot");
  });

  it("warns once about a device on a desktop-sized take, naming the viewport", () => {
    const cfg = resolveConfig({ frame: { device: "phone" } });
    const note = deviceWarning(cfg, { width: 1280, height: 720 })!;
    assert.include(note, "1280x720");
    assert.include(note, "--viewport phone");
    assert.isUndefined(deviceWarning(cfg, viewports.phone));
    assert.isUndefined(deviceWarning(cfg, { width: 844, height: 390 }), "a phone on its side");
    assert.isUndefined(
      deviceWarning(resolveConfig({ frame: { device: "tablet" } }), { width: 1024, height: 1366 }),
    );
    assert.isUndefined(deviceWarning(resolveConfig(), { width: 1280, height: 720 }));
    assert.include(
      deviceWarning(resolveConfig({ frame: { device: "phone", fit: "fill" } }), viewports.phone)!,
      "frame.device is not drawn",
    );
  });

  it("the phone preset frames a 1080x1920 file, keeping a body the look tuned", () => {
    const cfg = resolveConfig(
      { frame: { device: { color: "light" }, fit: "fill" } },
      presets.phone.config,
    );
    assert.deepStrictEqual([cfg.output.width, cfg.output.height], [1080, 1920]);
    assert.deepStrictEqual(resolveDevice(cfg.frame), { ...phone, color: "light" });
  });

  it.effect("device and viewport keys decode, and a bad one is named", () =>
    Effect.gen(function* () {
      assert.isTrue(
        Schema.is(ScenarioConfig)(
          resolveConfig({
            viewport: viewports.tablet,
            frame: { device: { kind: "tablet", camera: "pill" } },
          }),
        ),
      );
      const ok = yield* decodeUserConfig({
        frame: { device: "phone" },
        viewport: { isMobile: true, hasTouch: true },
        cursor: { style: "touch" },
      });
      assert.deepStrictEqual(ok.frame, { device: "phone" });
      const error = yield* Effect.flip(
        decodeUserConfig({ frame: { device: { kind: "watch" } } }, "--config"),
      );
      assert.strictEqual(error.path, "frame.device.kind");
      assert.include(error.message, `frame.device.kind must be "phone" or "tablet", not "watch"`);
    }),
  );
});
