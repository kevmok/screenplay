import { afterAll } from "vitest";
import { assert, beforeAll, describe, it } from "@effect/vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { createCanvas } from "@napi-rs/canvas";
import * as NodeWorkerPlatform from "@effect/platform-node/NodeWorker";
import { Effect, Stream } from "effect";
import { decodeUserConfigSync } from "../src/schema/config.js";
import { resolveConfig, withThemeFontFrom } from "../src/config.js";
import { importScenario } from "../src/load-scenario.js";
import { fontsDir, themeFace } from "../src/compositor/fonts.js";
import { readCharacterMap } from "../src/compositor/font-file.js";
import { checkTheme, labelContrast } from "../src/compositor/theme.js";
import { nativeCanvas } from "../src/compositor/canvas.js";
import {
  planRender,
  render,
  renderPool,
  RenderLayer,
  type RenderResult,
} from "../src/compositor/render.js";
import type { FrameInstruction } from "../src/compositor/draw.js";
import type { NativeLook } from "../src/compositor/native-worker.js";
import { resolveFfmpeg } from "../src/ffmpeg.js";
import type { RecordedEvent, UserScenarioConfig } from "../src/types.js";
import { manifest } from "./helpers.js";

/** The bundled bold Inter stands in for a brand's font: one file, one weight, on every OS. */
const BRAND = join(fontsDir(), "Inter-Bold.woff2");
const BRAND_THEME = {
  font: BRAND,
  accent: "#2563eb",
  surface: "#fdf6e3",
  text: "#1c1917",
  radius: 0,
};

const root = mkdtempSync(join(tmpdir(), "screenplay-theme-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the theme key", () => {
  it("decodes, and every key is optional", () => {
    assert.deepStrictEqual(
      decodeUserConfigSync({ theme: { accent: "#2563eb", radius: 6 } }).theme,
      { accent: "#2563eb", radius: 6 },
    );
    assert.deepStrictEqual(resolveConfig().theme, {});
  });

  it("refuses a negative radius and a font that is not a path, naming the key", () => {
    assert.throws(
      () => decodeUserConfigSync({ theme: { radius: -2 } }, "--config"),
      /--config is not valid: .*theme\.radius/,
    );
    assert.throws(
      () => decodeUserConfigSync({ theme: { font: 12 } }, "--config"),
      /--config is not valid: .*theme\.font/,
    );
  });

  it("leaves callouts.color unset, so the theme's accent can show", () => {
    assert.strictEqual(resolveConfig().callouts.color, undefined);
    const plan = (config: UserScenarioConfig) =>
      planRender(manifest([], { config }), resolveConfig(config)).setup.callouts!.color;
    assert.strictEqual(plan({}), "#ffb020");
    assert.strictEqual(plan({ theme: { accent: "#2563eb" } }), "#2563eb");
    assert.strictEqual(
      plan({ theme: { accent: "#2563eb" }, callouts: { color: "#e11d48" } }),
      "#e11d48",
      "the callout's own colour wins",
    );
  });
});

describe("a theme's font path", () => {
  it("is made absolute from the folder given, and the cwd by default", () => {
    assert.deepStrictEqual(
      withThemeFontFrom({ theme: { font: "brand/Acme.woff2" } }, "/work/demo"),
      { theme: { font: "/work/demo/brand/Acme.woff2" } },
    );
    assert.deepStrictEqual(withThemeFontFrom({ theme: { font: "Acme.ttf" } }), {
      theme: { font: resolve("Acme.ttf") },
    });
    const absolute = { theme: { font: "/fonts/Acme.ttf" } };
    assert.strictEqual(withThemeFontFrom(absolute, "/work"), absolute);
    assert.deepStrictEqual(withThemeFontFrom({ name: "x" }, "/work"), { name: "x" });
  });

  it.effect("in a scenario's config is found from the scenario's folder", () =>
    Effect.gen(function* () {
      const dir = join(root, "scenario");
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "demo.mjs");
      writeFileSync(
        file,
        "export default { config: { theme: { font: './fonts/Acme.woff2' } }, run: async () => {} };\n",
      );
      const scenario = yield* importScenario(file);
      assert.strictEqual(scenario.config?.theme?.font, join(dir, "fonts", "Acme.woff2"));
    }),
  );
});

/** A font with only a character map: `tables` are its cmap subtables, each a platform, an encoding and its bytes. */
function sfnt(subtables: [number, number, Buffer][]): Buffer {
  const head = Buffer.alloc(4 + subtables.length * 8);
  head.writeUInt16BE(subtables.length, 2);
  let at = head.length;
  subtables.forEach(([platform, encoding, data], i) => {
    head.writeUInt16BE(platform, 4 + i * 8);
    head.writeUInt16BE(encoding, 6 + i * 8);
    head.writeUInt32BE(at, 8 + i * 8);
    at += data.length;
  });
  // Zeros after the table, which no reader looks at, make it worth compressing in a WOFF.
  const cmap = Buffer.concat([head, ...subtables.map((s) => s[2]), Buffer.alloc(256)]);
  const dir = Buffer.alloc(12 + 16);
  dir.writeUInt32BE(0x00010000, 0);
  dir.writeUInt16BE(1, 4);
  dir.write("cmap", 12, "latin1");
  dir.writeUInt32BE(28, 20);
  dir.writeUInt32BE(cmap.length, 24);
  return Buffer.concat([dir, cmap]);
}

/** A format 4 subtable mapping `from`..`to` to glyphs 1 and up. */
function format4(from: number, to: number): Buffer {
  const b = Buffer.alloc(14 + 2 * 2 + 2 + 2 * 2 * 3);
  b.writeUInt16BE(4, 0);
  b.writeUInt16BE(b.length, 2);
  b.writeUInt16BE(4, 6);
  // Two segments, the last the 0xFFFF one every format 4 table ends with.
  b.writeUInt16BE(to, 14);
  b.writeUInt16BE(0xffff, 16);
  b.writeUInt16BE(from, 20);
  b.writeUInt16BE(0xffff, 22);
  b.writeUInt16BE((1 - from) & 0xffff, 24);
  b.writeUInt16BE(1, 26);
  return b;
}

/** A format 12 subtable mapping one character to glyph 7. */
function format12(c: number): Buffer {
  const b = Buffer.alloc(16 + 12);
  b.writeUInt16BE(12, 0);
  b.writeUInt32BE(b.length, 4);
  b.writeUInt32BE(1, 12);
  b.writeUInt32BE(c, 16);
  b.writeUInt32BE(c, 20);
  b.writeUInt32BE(7, 24);
  return b;
}

/** The same font as a WOFF, its one table compressed. */
function woff(font: Buffer): Buffer {
  const offset = font.readUInt32BE(20),
    length = font.readUInt32BE(24);
  const table = font.subarray(offset, offset + length);
  const packed = deflateSync(table);
  const head = Buffer.alloc(44 + 20);
  head.write("wOFF", 0, "latin1");
  head.writeUInt32BE(0x00010000, 4);
  head.writeUInt32BE(head.length + packed.length, 8);
  head.writeUInt16BE(1, 12);
  head.write("cmap", 44, "latin1");
  head.writeUInt32BE(head.length, 48);
  head.writeUInt32BE(packed.length, 52);
  head.writeUInt32BE(length, 56);
  return Buffer.concat([head, packed]);
}

describe("readCharacterMap", () => {
  const has = (data: Buffer, text: string) => {
    const map = readCharacterMap(data);
    if ("error" in map) throw new Error(map.error);
    return [...text].map((c) => map.has(c.codePointAt(0)!));
  };

  it("reads a WOFF2, such as the bundled Inter", () => {
    assert.deepStrictEqual(has(readFileSync(BRAND), "Aé⌘中"), [true, true, true, false]);
  });

  it("reads format 4 for the first plane, and format 12 before it when there is one", () => {
    const bmp = sfnt([[3, 1, format4(0x41, 0x43)]]);
    assert.deepStrictEqual(has(bmp, "ABCD😀"), [true, true, true, false, false]);
    const full = sfnt([
      [3, 1, format4(0x41, 0x43)],
      [3, 10, format12(0x1f600)],
    ]);
    assert.deepStrictEqual(has(full, "😀A"), [true, false]);
  });

  it("reads a WOFF, its tables compressed", () => {
    assert.deepStrictEqual(has(woff(sfnt([[0, 3, format4(0x61, 0x7a)]])), "az!"), [
      true,
      true,
      false,
    ]);
  });

  it("says why a file is not a font it can read", () => {
    assert.deepStrictEqual(readCharacterMap(Buffer.from("<!doctype html><title>x</title>")), {
      error: "it is not a TrueType, OpenType, WOFF or WOFF2 font",
    });
    assert.deepStrictEqual(readCharacterMap(sfnt([[3, 1, format4(0x41, 0x43)]]).subarray(0, 40)), {
      error: "it ends early",
    });
    assert.deepStrictEqual(readCharacterMap(sfnt([[1, 0, format4(0x41, 0x43)]])), {
      error: "its character map has no Unicode table",
    });
  });
});

describe("checkTheme", () => {
  const check = (theme: UserScenarioConfig["theme"], text = "Send money") =>
    Effect.flatMap(nativeCanvas, (canvas) => checkTheme(theme ?? {}, text, canvas));

  it("finds white on the dark glass readable, and light grey on mid grey not", () => {
    assert.isAbove(labelContrast([255, 255, 255, 1], [14, 14, 18, 0.82]), 4.5);
    assert.isBelow(labelContrast([229, 231, 235, 1], [156, 163, 175, 1]), 4.5);
    // A see-through surface is judged over the page that reads worse: white text on a faint dark glass over white.
    assert.isBelow(labelContrast([255, 255, 255, 1], [0, 0, 0, 0.2]), 4.5);
  });

  it.effect("passes a readable theme with a font that has the text, without a warning", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* check(BRAND_THEME, "Pay ⌘K, 12 €"), []);
    }),
  );

  it.effect("warns when the label text is hard to read on its surface, and still renders", () =>
    Effect.gen(function* () {
      const [warning, ...rest] = yield* check({ surface: "#9ca3af", text: "#e5e7eb" });
      assert.deepStrictEqual(rest, []);
      assert.strictEqual(
        warning,
        "theme: label text #e5e7eb on #9ca3af has a contrast of 2.1:1, under the 4.5:1 small text needs to read. Make one of them darker or lighter.",
      );
      assert.match(
        (yield* check({ text: "#333333" }))[0],
        /^theme: label text #333333 on the dark label surface has a contrast of 1\.\d:1/,
      );
    }),
  );

  it.effect("refuses a colour the canvas can't read, naming the key", () =>
    Effect.gen(function* () {
      const e = yield* Effect.flip(check({ surface: "blurple" }));
      assert.strictEqual(
        e.message,
        'theme.surface is "blurple", which is not a CSS colour such as "#1f6feb" or "rgb(31 111 235)".',
      );
      assert.deepStrictEqual(
        yield* check({ accent: "rebeccapurple", surface: "rgb(10 20 30 / 90%)" }),
        [],
      );
    }),
  );

  it.effect(
    "refuses a font file that is not there or is not a font, naming the key and the path",
    () =>
      Effect.gen(function* () {
        const gone = join(root, "Acme.woff2");
        assert.strictEqual(
          (yield* Effect.flip(check({ font: gone }))).message,
          `theme.font is ${gone}, which is not there. A relative path in a scenario's config is found from the scenario's folder, and in --config from the folder screenplay runs in.`,
        );
        const page = join(root, "page.ttf");
        writeFileSync(page, "<!doctype html>");
        assert.strictEqual(
          (yield* Effect.flip(check({ font: page }))).message,
          `theme.font is ${page}, which screenplay can't draw with: it is not a TrueType, OpenType, WOFF or WOFF2 font. Give a .ttf, .otf, .woff or .woff2 file.`,
        );
      }),
  );

  it.effect(
    "refuses a font without the take's letters, and draws its missing symbols in Inter",
    () =>
      Effect.gen(function* () {
        const e = yield* Effect.flip(check({ font: BRAND }, "Pay 你好"));
        assert.strictEqual(
          e.message,
          `theme.font ${BRAND} has no "你", "好", which the take's overlays show. Give a font that has them, or drop theme.font to draw them in the bundled Inter.`,
        );
        assert.deepStrictEqual(yield* check({ font: BRAND }, "Done 🎉"), [
          `theme.font ${BRAND} has no "🎉", so the overlays draw those in the bundled Inter.`,
        ]);
      }),
  );
});

/** A take on disk with a caption and a callout from 0.1 s, its page a flat grey. */
function take(name: string, events: RecordedEvent[], config: UserScenarioConfig) {
  const dir = join(root, name);
  mkdirSync(join(dir, "frames"), { recursive: true });
  const m = manifest(events, { duration: 1500, config });
  const canvas = createCanvas(192, 108);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#8a8a8a";
  ctx.fillRect(0, 0, 192, 108);
  const jpeg = canvas.toBuffer("image/jpeg");
  for (const f of m.frames) writeFileSync(join(dir, "frames", f.file), jpeg);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(m));
  return { dir, manifest: m };
}

const overlays: RecordedEvent[] = [
  { type: "caption", t: 100, text: "Send money in seconds" },
  { type: "callout", t: 100, id: "c1", target: "x", text: "Your balance" },
  { type: "track", t: 100, id: "c1", rects: [{ x: 700, y: 400, width: 420, height: 160 }] },
];
const still: UserScenarioConfig = {
  output: { width: 960, height: 540, fps: 30, workers: 1, motionBlur: { enabled: false } },
  frame: { background: "#203040" },
  cursor: { enabled: false },
  zoom: { auto: false },
  idleTrim: { enabled: false },
};

describe("a theme in the render workers", () => {
  /** One frame with the overlays on, drawn without them, with the default look, with the brand's, and with its colours in Inter. */
  let frames: { bare: Uint8Array; plain: Uint8Array; branded: Uint8Array; inter: Uint8Array };
  beforeAll(
    () =>
      Effect.gen(function* () {
        const { dir, manifest: m } = take("pixels", overlays, still);
        const look = (theme: UserScenarioConfig["theme"]) => {
          const cfg = resolveConfig(still, { theme });
          return planRender(m, cfg);
        };
        const plain = look({});
        const on = plain.instructions.find(
          (f) => f.caption?.alpha === 1 && (f.callouts?.[0]?.alpha ?? 0) > 0.999,
        )!;
        const bare: FrameInstruction = { ...on, caption: null, callouts: [] };
        const pool = yield* renderPool(1, undefined, [themeFace(BRAND)]);
        const draw = (f: FrameInstruction, setup: NativeLook["setup"]) =>
          Stream.runCollect(
            pool.frames([f], {
              setup,
              framesDir: join(dir, "frames"),
              background: { css: "#203040" },
              pixels: "rgba",
            }),
          ).pipe(Effect.map((c) => [...c][0]));
        frames = {
          bare: yield* draw(bare, plain.setup),
          plain: yield* draw(on, plain.setup),
          branded: yield* draw(on, look(BRAND_THEME).setup),
          inter: yield* draw(on, look({ ...BRAND_THEME, font: undefined }).setup),
        };
      }).pipe(Effect.scoped, Effect.provide(NodeWorkerPlatform.layerPlatform), Effect.runPromise),
    30_000,
  );

  it("changes the overlays' pixels and nothing else", () => {
    const { bare, plain, branded } = frames;
    const W = 960,
      H = 540;
    const differs = (a: Uint8Array, b: Uint8Array, i: number) =>
      a[i * 4] !== b[i * 4] || a[i * 4 + 1] !== b[i * 4 + 1] || a[i * 4 + 2] !== b[i * 4 + 2];
    // Where the default look draws its overlays, widened by a font's and a shadow's worth.
    const near = new Uint32Array((W + 1) * (H + 1));
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++)
        near[(y + 1) * (W + 1) + x + 1] =
          (differs(plain, bare, y * W + x) ? 1 : 0) +
          near[y * (W + 1) + x + 1] +
          near[(y + 1) * (W + 1) + x] -
          near[y * (W + 1) + x];
    const R = 20;
    const inZone = (x: number, y: number) => {
      const x0 = Math.max(0, x - R),
        y0 = Math.max(0, y - R),
        x1 = Math.min(W, x + R + 1),
        y1 = Math.min(H, y + R + 1);
      return (
        near[y1 * (W + 1) + x1] -
          near[y0 * (W + 1) + x1] -
          near[y1 * (W + 1) + x0] +
          near[y0 * (W + 1) + x0] >
        0
      );
    };
    let changed = 0,
      outside = 0;
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        if (differs(branded, plain, y * W + x)) changed++;
        if (differs(branded, bare, y * W + x) && !inZone(x, y)) outside++;
      }
    assert.isAbove(changed, 2000, "the brand's surface, text and accent are drawn");
    assert.strictEqual(outside, 0, "no pixel away from the overlays changes");
  });

  it("draws the label surface in the theme's colour, and its text in the brand's font", () => {
    const count = (px: Uint8Array, [r, g, b]: number[]) => {
      let n = 0;
      for (let i = 0; i < px.length; i += 4)
        if (px[i] === r && px[i + 1] === g && px[i + 2] === b) n++;
      return n;
    };
    assert.isAbove(count(frames.branded, [0xfd, 0xf6, 0xe3]), 3000);
    assert.strictEqual(count(frames.plain, [0xfd, 0xf6, 0xe3]), 0);
    // The worker drew with the brand's file: in the bundled semibold the same colours draw other pixels.
    assert.notDeepEqual(frames.branded, frames.inter);
  });
});

describe("a render with a theme", () => {
  let gif: { dir: string; res: RenderResult; rgb: Buffer };
  beforeAll(
    () =>
      Effect.gen(function* () {
        const { dir } = take("gif", overlays, still);
        // Relative, so from the folder the tests run in: the repo's root. A large callout draws its box
        // thick enough to have pixels of the accent itself, not only its antialiased edges.
        const theme = { ...BRAND_THEME, font: "assets/fonts/Inter-Bold.woff2" };
        const res = yield* render({
          recordingDir: dir,
          outFile: join(dir, "demo.gif"),
          config: {
            theme,
            callouts: { style: "box", fontSize: 72 },
            output: { gif: { size: 480, fps: 10 } },
          },
          contactSheet: false,
          log: () => {},
        });
        const rgb = execFileSync(
          resolveFfmpeg(),
          ["-v", "error", "-i", res.outFile, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
          { maxBuffer: 1 << 26 },
        );
        gif = { dir, res, rgb };
      }).pipe(Effect.provide(RenderLayer), Effect.runPromise),
    30_000,
  );

  it("keeps the theme's colours through a GIF's palette", () => {
    const near = ([r, g, b]: number[], d = 4) => {
      let n = 0;
      for (let i = 0; i < gif.rgb.length; i += 3)
        if (
          Math.abs(gif.rgb[i] - r) <= d &&
          Math.abs(gif.rgb[i + 1] - g) <= d &&
          Math.abs(gif.rgb[i + 2] - b) <= d
        )
          n++;
      return n;
    };
    assert.isAbove(near([0xfd, 0xf6, 0xe3]), 5000, "the label surface");
    assert.isAbove(
      near([0x25, 0x63, 0xeb], 12),
      1000,
      "the box round the callout's element, in the accent",
    );
  });

  it("saves the font's path absolute with the look, so a later render finds it from anywhere", () => {
    const saved = JSON.parse(readFileSync(join(gif.dir, "manifest.json"), "utf8")).renderConfig;
    assert.strictEqual(saved.theme.font, join(fontsDir(), "Inter-Bold.woff2"));
    assert.deepStrictEqual(gif.res.warnings, []);
  });

  it.live("with a font that is not there fails before a frame is drawn", () =>
    Effect.gen(function* () {
      const { dir } = take("no-font", overlays, still);
      const gone = join(dir, "Acme.woff2");
      const e = yield* Effect.flip(
        render({
          recordingDir: dir,
          outFile: join(dir, "demo.mp4"),
          config: { theme: { font: gone } },
          contactSheet: false,
          log: () => {},
        }),
      );
      assert.strictEqual(e._tag, "RenderError");
      assert.include(e.message, `theme.font is ${gone}, which is not there.`);
      assert.isFalse(existsSync(join(dir, "demo.mp4")));
      assert.isFalse(existsSync(join(dir, ".segments")));
    }).pipe(Effect.provide(RenderLayer)),
  );
});
