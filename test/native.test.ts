import { test } from "vitest";
import assert from "node:assert/strict";
import { createCanvas, Image } from "@napi-rs/canvas";
import { paintBackground } from "../src/compositor/background.js";
import { rgbaToI420 } from "../src/compositor/native-worker.js";
import { drawComposite, type DrawEnv, type FrameInstruction } from "../src/compositor/draw.js";
import { planRender } from "../src/compositor/render.js";
import { resolveConfig } from "../src/config.js";
import { Path2D } from "@napi-rs/canvas";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { manifest } from "./helpers.js";

const pixel = (c: ReturnType<typeof createCanvas>, x: number, y: number) =>
  Array.from(c.getContext("2d").getImageData(x, y, 1, 1).data);
const near = (a: number[], b: number[], tol = 6) =>
  a.slice(0, 3).every((v, i) => Math.abs(v - b[i]) <= tol);

test("linear gradients run along their angle, ends to corners", () => {
  const c = createCanvas(200, 100);
  assert.ok(
    paintBackground(c.getContext("2d"), "linear-gradient(90deg, #ff0000, #0000ff)", 200, 100),
  );
  assert.ok(near(pixel(c, 0, 50), [255, 0, 0], 8));
  assert.ok(near(pixel(c, 199, 50), [0, 0, 255], 8));
  const d = createCanvas(200, 100);
  paintBackground(d.getContext("2d"), "linear-gradient(to bottom, #000 0%, #fff 100%)", 200, 100);
  assert.ok(pixel(d, 100, 5)[0] < pixel(d, 100, 95)[0]);
});

test("colours, layers and radial gradients draw; unknown CSS is refused", () => {
  const ctx = createCanvas(10, 10).getContext("2d");
  assert.ok(paintBackground(ctx, "#123456", 10, 10));
  assert.ok(paintBackground(ctx, "black", 10, 10));
  assert.ok(paintBackground(ctx, "radial-gradient(circle at 30% 20%, #fff, #000), #333", 10, 10));
  assert.ok(
    paintBackground(ctx, "linear-gradient(135deg, #1e1b4b 0%, #4c1d95 50%, #be185d 100%)", 10, 10),
  );
  assert.equal(paintBackground(ctx, "conic-gradient(red, blue)", 10, 10), false);
  assert.equal(paintBackground(ctx, "notacolour", 10, 10), false);
  // Stops the canvas cannot take, and sizes it does not draw, go to Chromium instead of throwing.
  assert.equal(paintBackground(ctx, "linear-gradient(#000 10px, #fff)", 10, 10), false);
  assert.equal(paintBackground(ctx, "linear-gradient(red 0% 50%, blue)", 10, 10), false);
  assert.equal(paintBackground(ctx, "linear-gradient(red, 30%, blue)", 10, 10), false);
  assert.equal(
    paintBackground(ctx, "radial-gradient(circle 200px at 50% 50%, #fff, #000)", 10, 10),
    false,
  );
});

test("a corner gradient runs corner to corner on a wide frame, as in CSS", () => {
  const W = 400,
    H = 100;
  const c = createCanvas(W, H);
  assert.ok(
    paintBackground(c.getContext("2d"), "linear-gradient(to bottom right, #000, #fff)", W, H),
  );
  // The 50% line joins the other two corners, so those corners get the middle colour.
  const tr = pixel(c, W - 1, 0)[0],
    bl = pixel(c, 0, H - 1)[0];
  assert.ok(Math.abs(tr - 128) < 12 && Math.abs(bl - 128) < 12, `corners ${tr} ${bl}`);
});

test("YUV conversion matches BT.709 reference values", () => {
  const yuv = (r: number, g: number, b: number) => {
    const src = new Uint8Array(16);
    for (let k = 0; k < 4; k++) src.set([r, g, b, 255], k * 4);
    const out = new Uint8Array(6);
    rgbaToI420(src, 2, 2, out);
    return [out[0], out[4], out[5]];
  };
  assert.deepEqual(yuv(255, 255, 255), [235, 128, 128]);
  assert.deepEqual(yuv(0, 0, 0), [16, 128, 128]);
  assert.deepEqual(yuv(255, 0, 0), [63, 102, 240]);
});

test("YUV conversion gives the same bytes as the reference, from any start in memory", () => {
  // The conversion as first written, a byte at a time: luma in one pass, chroma in another.
  const reference = (src: Uint8Array, W: number, H: number) => {
    const out = new Uint8Array((W * H * 3) / 2);
    const cw = W >> 1,
      ch = H >> 1;
    for (let i = 0, p = 0; i < W * H; i++, p += 4)
      out[i] = (16 * 1024 + 187 * src[p] + 629 * src[p + 1] + 63 * src[p + 2] + 512) >> 10;
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        const p0 = (2 * y * W + 2 * x) * 4,
          p1 = p0 + W * 4;
        const r = src[p0] + src[p0 + 4] + src[p1] + src[p1 + 4];
        const g = src[p0 + 1] + src[p0 + 5] + src[p1 + 1] + src[p1 + 5];
        const b = src[p0 + 2] + src[p0 + 6] + src[p1 + 2] + src[p1 + 6];
        out[W * H + y * cw + x] = (128 * 4096 - 103 * r - 346 * g + 449 * b + 2048) >> 12;
        out[W * H + cw * ch + y * cw + x] = (128 * 4096 + 449 * r - 408 * g - 41 * b + 2048) >> 12;
      }
    }
    return out;
  };
  const W = 64,
    H = 36;
  // Every byte value, in no order, in a buffer one byte longer than the frame.
  const backing = new Uint8Array(W * H * 4 + 1);
  for (let i = 0, seed = 7; i < backing.length; i++)
    backing[i] = (seed = (seed * 1103515245 + 12345) >>> 0) >>> 24;
  for (const src of [backing.subarray(0, W * H * 4), backing.subarray(1)]) {
    const out = new Uint8Array((W * H * 3) / 2);
    rgbaToI420(src, W, H, out);
    assert.deepEqual(out, reference(src, W, H));
  }
});

test("a drawn frame has the background, the page, and the cursor where planned", () => {
  const cfg = resolveConfig({
    output: { width: 640, height: 360 },
    frame: { padding: 32, background: "#203040", shadow: false },
  });
  const m = manifest([{ type: "mouse", t: 0, x: 960, y: 540 }], { config: cfg });
  const plan = planRender(m, cfg);
  const W = 640,
    H = 360;
  const canvas = createCanvas(W, H);
  const bg = createCanvas(W, H);
  paintBackground(bg.getContext("2d"), "#203040", W, H);
  // A flat white "page".
  const src = createCanvas(384, 216);
  const sctx = src.getContext("2d");
  sctx.fillStyle = "#ffffff";
  sctx.fillRect(0, 0, 384, 216);
  const img = new Image();
  img.src = src.toBuffer("image/png");
  const env: DrawEnv = {
    ctx: canvas.getContext("2d"),
    canvas,
    setup: plan.setup,
    img,
    bg,
    makeCanvas: (w, h) => createCanvas(w, h),
    makePath: (d) => new Path2D(d),
    cache: {},
  };
  drawComposite(env, plan.instructions[0]);
  assert.ok(near(pixel(canvas, 5, 5), [0x20, 0x30, 0x40]), "padding shows the background");
  assert.ok(near(pixel(canvas, 100, 100), [255, 255, 255]), "the page fills the content box");
  // The arrow's tip sits on the cursor point; just inside it is the black fill.
  const cur = plan.instructions[0].cursor!;
  assert.ok(
    pixel(canvas, Math.round(cur.x + 2), Math.round(cur.y + 6))[0] < 100,
    "the cursor is drawn",
  );
});

test("cached backdrop with interior clip matches separate background and shadow across camera moves", () => {
  const cfg = resolveConfig({
    output: { width: 640, height: 360 },
    frame: {
      padding: 40,
      background: "linear-gradient(135deg, #1e1b4b 0%, #be185d 100%)",
      borderRadius: 16,
    },
  });
  const m = manifest([{ type: "mouse", t: 0, x: 960, y: 540 }], { config: cfg });
  const plan = planRender(m, cfg);
  const { width: W, height: H, window: Wn, borderRadius, shadow } = plan.setup;
  assert.ok(shadow, "default config has a window shadow");

  const bg = createCanvas(W, H);
  paintBackground(bg.getContext("2d"), cfg.frame.background as string, W, H);
  const src = createCanvas(384, 216);
  const sctx = src.getContext("2d");
  sctx.fillStyle = "#f4f6f8";
  sctx.fillRect(0, 0, 384, 216);
  const img = new Image();
  img.src = src.toBuffer("image/png");

  // Reference shadow layer drawn separately (matching drawComposite's quadratic roundRect).
  const refShadow = createCanvas(W, H);
  const rsc = refShadow.getContext("2d");
  rsc.shadowBlur = shadow.blur;
  rsc.shadowOffsetY = shadow.offsetY;
  rsc.shadowColor = shadow.color;
  rsc.fillStyle = "#000";
  const r = borderRadius;
  rsc.beginPath();
  rsc.moveTo(Wn.x + r, Wn.y);
  rsc.lineTo(Wn.x + Wn.w - r, Wn.y);
  rsc.quadraticCurveTo(Wn.x + Wn.w, Wn.y, Wn.x + Wn.w, Wn.y + r);
  rsc.lineTo(Wn.x + Wn.w, Wn.y + Wn.h - r);
  rsc.quadraticCurveTo(Wn.x + Wn.w, Wn.y + Wn.h, Wn.x + Wn.w - r, Wn.y + Wn.h);
  rsc.lineTo(Wn.x + r, Wn.y + Wn.h);
  rsc.quadraticCurveTo(Wn.x, Wn.y + Wn.h, Wn.x, Wn.y + Wn.h - r);
  rsc.lineTo(Wn.x, Wn.y + r);
  rsc.quadraticCurveTo(Wn.x, Wn.y, Wn.x + r, Wn.y);
  rsc.closePath();
  rsc.fill();

  // Merged backdrop, drawn whole: no shadow on refEnv, and its frame is a PNG, which may be see-through.
  const refBackdrop = createCanvas(W, H);
  const rbc = refBackdrop.getContext("2d");
  rbc.drawImage(bg, 0, 0, W, H);
  rbc.drawImage(refShadow, 0, 0);

  const cams = [
    { px: W / 2, py: H / 2, scale: 1 },
    { px: Wn.x + 80, py: Wn.y + 60, scale: 1.75 },
    { px: Wn.x + Wn.w - 40, py: Wn.y + Wn.h - 40, scale: 2.3 },
    { px: W / 2, py: H / 2, scale: 0.9 },
  ];

  const actualCanvas = createCanvas(W, H);
  const env: DrawEnv = {
    ctx: actualCanvas.getContext("2d"),
    canvas: actualCanvas,
    setup: plan.setup,
    img,
    bg,
    makeCanvas: (w, h) => createCanvas(w, h),
    makePath: (d) => new Path2D(d),
    cache: {},
  };

  const refCanvas = createCanvas(W, H);
  const refEnv: DrawEnv = {
    ctx: refCanvas.getContext("2d"),
    canvas: refCanvas,
    setup: { ...plan.setup, shadow: false },
    img,
    bg: refBackdrop,
    makeCanvas: (w, h) => createCanvas(w, h),
    makePath: (d) => new Path2D(d),
    cache: {},
  };

  for (const cam of cams) {
    const ins = { ...plan.instructions[0], cam, cursor: null, blur: undefined };
    drawComposite(env, ins);
    drawComposite(refEnv, { ...ins, file: "page.png" });
    const actual = actualCanvas.data();
    const expected = refCanvas.data();

    let maxDiff = 0;
    for (let i = 0; i < actual.length; i += 4) {
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(actual[i + c] - expected[i + c]);
        if (d > maxDiff) maxDiff = d;
      }
    }
    assert.ok(maxDiff <= 4, `cam=${JSON.stringify(cam)} max channel diff ${maxDiff} > 4`);
  }
});

test("without a shadow, the background under the page is left out and no page pixel changes", () => {
  const W = 640,
    H = 360;
  const background = "linear-gradient(135deg, #ff4b4b 0%, #4cff95 50%, #ffffff 100%)";
  const bg = createCanvas(W, H);
  paintBackground(bg.getContext("2d"), background, W, H);
  const picture = (color: string) => {
    const src = createCanvas(384, 216);
    const ctx = src.getContext("2d");
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 384, 216);
    ctx.fillStyle = "#203040";
    for (let i = 0; i < 24; i++) ctx.fillRect(i * 16, (i * 37) % 216, 7, 21);
    const img = new Image();
    img.src = src.toBuffer("image/png");
    return img;
  };
  const page = picture("#f4f6f8");
  const clear = picture("rgba(0,0,0,0)");

  // Paddings that put the page's edges between pixels, and cameras that cut through every side.
  const looks = [
    { padding: 40, borderRadius: 16, window: false },
    { padding: 41.3, borderRadius: 0, window: false },
    { padding: 37.7, borderRadius: 16, window: "macos" },
    { padding: 40, borderRadius: 0, window: "macos" },
    { padding: 0, borderRadius: 0, window: false, fit: "fill" },
  ] as const;
  for (const frame of looks) {
    const cfg = resolveConfig({
      output: { width: W, height: H },
      frame: { ...frame, background, shadow: false },
    });
    const plan = planRender(manifest([], { config: cfg }), cfg);
    const { content: C } = plan.setup;
    const draw = (img: Image, extra: Partial<FrameInstruction>) => {
      const canvas = createCanvas(W, H);
      const env: DrawEnv = {
        ctx: canvas.getContext("2d"),
        canvas,
        setup: plan.setup,
        img,
        bg,
        makeCanvas: (w, h) => createCanvas(w, h),
        makePath: (d) => new Path2D(d),
        cache: {},
      };
      drawComposite(env, { ...plan.instructions[0], cursor: null, ...extra });
      return canvas;
    };
    const cams = [
      { px: W / 2, py: H / 2, scale: 1 },
      { px: C.x + 90.3, py: C.y + 70.9, scale: 1.73 },
      { px: C.x + C.w - 60, py: C.y + C.h - 40, scale: 2.31 },
      { px: W / 2, py: H / 2, scale: 0.9 },
    ];
    const blur = [1.2, 1.31, 1.44].map((scale) => ({ px: 330, py: 170, scale, cursor: null }));
    for (const shot of [...cams.map((cam) => ({ cam })), { cam: cams[0], blur }]) {
      // A PNG may be see-through, so the background is drawn whole under one: the reference.
      const actual = draw(page, { ...shot, file: "page.jpg" }).data();
      const expected = draw(page, { ...shot, file: "page.png" }).data();
      const name = JSON.stringify({ frame, shot });
      // Inside the page and clear of its edges, for every camera the frame averages.
      const views = "blur" in shot ? shot.blur : [shot.cam];
      const inPage = (i: number) =>
        views.every((cam) => {
          const x = cam.px + ((i % W) + 0.5 - W / 2) / cam.scale - C.x,
            y = cam.py + (Math.floor(i / W) + 0.5 - H / 2) / cam.scale - C.y;
          return x > 2 && y > 2 && x < C.w - 2 && y < C.h - 2;
        });
      let onPage = 0,
        around = 0;
      for (let i = 0; i < actual.length; i++) {
        const d = Math.abs(actual[i] - expected[i]);
        if (d === 0) continue;
        if (inPage(i >> 2)) onPage = Math.max(onPage, d);
        else around = Math.max(around, d);
      }
      assert.equal(onPage, 0, `the page changed by ${onPage}: ${name}`);
      // Skia samples the scaled background from where each run of pixels starts, and the clip starts
      // some of them later, which rounds a few by one.
      assert.ok(around <= 1, `the background changed by ${around}: ${name}`);
    }
    // A page with holes shows what is really under it: nothing where the background was left out,
    // and all of it where the frame's format may have holes.
    const hole = [W / 2 + 4, H / 2 + 4] as const;
    assert.deepEqual(pixel(draw(clear, { file: "page.jpg" }), ...hole).slice(0, 3), [0, 0, 0]);
    assert.ok(
      near(pixel(draw(clear, { file: "page.png" }), ...hole), pixel(bg, ...hole), 12),
      "the background shows through a PNG",
    );
  }
});

test("a render worker loads no Effect, which would hold up every worker's first frame", async () => {
  // Every package the worker's own modules import, as a bundle of it would leave them to Node.
  const { metafile } = await build({
    entryPoints: [fileURLToPath(new URL("../src/compositor/native-worker.ts", import.meta.url))],
    bundle: true,
    write: false,
    metafile: true,
    platform: "node",
    format: "esm",
    packages: "external",
    logLevel: "silent",
  });
  const packages = Object.values(metafile.inputs).flatMap((input) =>
    input.imports.filter((i) => i.external).map((i) => i.path),
  );
  assert.ok(packages.includes("@napi-rs/canvas"), packages.join(", "));
  assert.deepEqual(
    packages.filter((p) => /^(effect|@effect\/)/.test(p)),
    [],
  );
});
