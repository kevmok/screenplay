import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { Effect, Schema } from "effect";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import {
  BATCH_MANIFEST_FILE,
  BUILTIN_PLUGIN_NAME,
  PLUGIN_API_VERSION,
  PluginRegistry,
  applyTemplateRenderSpec,
  captureKeyForRow,
  computePluginManifestIntegrity,
  decodeBatchManifest,
  defineTemplate,
  getPresetWithPlugins,
  listPresetNamesWithPlugins,
  parseRowsFile,
  parseRowsText,
  planBatch,
  rasterizeOverlayLayer,
  registerBuiltinPresets,
  renderBatchEffect,
  resolvePreset,
  validatePluginManifest,
  validateTemplateRows,
  type ScreenplayPlugin,
} from "../src/index.js";
import { render, RenderLayer } from "../src/compositor/render.js";
import { unsupportedByBlood } from "../src/compositor/blood-bridge.js";
import { resolveConfig } from "../src/config.js";
import { decodeUserConfig } from "../src/schema/config.js";
import { manifest as makeManifest } from "./helpers.js";

let root: string;

function makeSyntheticTake(name: string, seconds = 1): string {
  const dir = join(root, name);
  mkdirSync(join(dir, "frames"), { recursive: true });
  const m = makeManifest(
    [
      { type: "mouse", t: 0, x: 160, y: 160 },
      { type: "mouse", t: seconds * 1000, x: 1200, y: 700 },
    ],
    {
      duration: seconds * 1000,
      config: {
        output: { width: 320, height: 180, fps: 10, workers: 1 },
        frame: { padding: 16, background: "#203040", borderRadius: 8, shadow: false },
      },
    },
  );
  const canvas = createCanvas(192, 108);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#335577";
  ctx.fillRect(0, 0, 192, 108);
  const jpg = canvas.toBuffer("image/jpeg");
  for (const frame of m.frames) {
    writeFileSync(join(dir, "frames", frame.file), jpg);
  }
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(m));
  return dir;
}

function makeSolidPng(width: number, height: number, color: string): Buffer {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, width, height);
  return canvas.toBuffer("image/png");
}

function makeCursorPng(): Buffer {
  const canvas = createCanvas(32, 32);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ff2255";
  ctx.fillRect(0, 0, 24, 24);
  return canvas.toBuffer("image/png");
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "screenplay-templates-plugins-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("data-bound templates & row parsing", () => {
  const ProductRow = Schema.Struct({
    sku: Schema.String,
    title: Schema.String,
    caption: Schema.String,
    price: Schema.NumberFromString.pipe(Schema.check(Schema.isGreaterThan(0))),
    locale: Schema.optional(Schema.String),
  });

  it.effect("parses JSONL, JSON arrays, and quoted CSV rows", () =>
    Effect.gen(function* () {
      const jsonl = yield* parseRowsText(
        '# comment\n\n{"sku":"a","title":"Alpha","caption":"Hi","price":"10"}\n{"sku":"b","title":"Beta","caption":"Yo","price":"20"}\n',
        "jsonl",
        "rows.jsonl",
      );
      assert.strictEqual(jsonl.length, 2);

      const json = yield* parseRowsText(
        JSON.stringify([{ sku: "a", title: "Alpha", caption: "Hi", price: "10" }]),
        "json",
        "rows.json",
      );
      assert.strictEqual(json.length, 1);

      const csvPath = join(root, "rows.csv");
      writeFileSync(
        csvPath,
        'sku,title,caption,price\r\n"a-1","Widget, ""Pro""","Hello, world",19.99\r\n"b-2","Gadget","Simple",5\r\n',
      );
      const csvRows = yield* parseRowsFile(csvPath);
      assert.deepStrictEqual(csvRows, [
        { sku: "a-1", title: 'Widget, "Pro"', caption: "Hello, world", price: "19.99" },
        { sku: "b-2", title: "Gadget", caption: "Simple", price: "5" },
      ]);
    }),
  );

  it.effect("rejects invalid rows upfront before capture or render", () =>
    Effect.gen(function* () {
      const tpl = defineTemplate({
        name: "product-card",
        params: ProductRow,
        config: { output: { width: 320, height: 180, fps: 10 } },
      });
      const err = yield* Effect.flip(
        validateTemplateRows(tpl, [
          { sku: "ok-1", title: "One", caption: "Good", price: "12" },
          { sku: "bad-2", title: "Two", caption: "Bad price", price: "-5" },
          { sku: "bad-3", title: "Three" },
        ]),
      );
      assert.strictEqual(err._tag, "TemplateError");
      assert.strictEqual(err.row, 2);
      assert.include(err.message, "row 2");
      assert.include(err.message, "row 3");
    }),
  );

  it.effect("groups overlay-only variants under a single shared capture key", () =>
    Effect.gen(function* () {
      const tpl = defineTemplate({
        name: "feature-variants",
        version: "1.2.0",
        params: Schema.Struct({
          flow: Schema.String,
          caption: Schema.String,
          brand: Schema.String,
          themeAccent: Schema.String,
          locale: Schema.String,
        }),
        config: {
          viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
          output: { width: 320, height: 180, fps: 10 },
        },
        captureKey: (p) => p.flow,
        render: (p) => ({
          brand: p.brand,
          theme: { accent: p.themeAccent },
          locale: p.locale,
          captions: [{ at: 0, hold: 1, text: p.caption }],
          cards: { intro: { title: p.flow, duration: 500 } },
        }),
      });

      const rows = [
        {
          flow: "checkout",
          caption: "Buy now",
          brand: "acme",
          themeAccent: "#ff0000",
          locale: "en",
        },
        {
          flow: "checkout",
          caption: "Jetzt kaufen",
          brand: "acme",
          themeAccent: "#00ff00",
          locale: "de",
        },
        {
          flow: "signup",
          caption: "Start free",
          brand: "beta",
          themeAccent: "#0000ff",
          locale: "en",
        },
      ];

      const k0 = captureKeyForRow(tpl, rows[0], 0);
      const k1 = captureKeyForRow(tpl, rows[1], 1);
      const k2 = captureKeyForRow(tpl, rows[2], 2);
      assert.strictEqual(k0, k1);
      assert.notStrictEqual(k0, k2);

      const planned = yield* planBatch({
        template: tpl,
        rows,
        outDir: join(root, "plan-out"),
      });
      assert.strictEqual(planned.groups.size, 2);
      assert.deepStrictEqual(planned.groups.get(k0)?.rows, [0, 1]);
      assert.deepStrictEqual(planned.groups.get(k2)?.rows, [2]);

      const applied = applyTemplateRenderSpec(
        {},
        {
          captions: [{ text: "Hi", at: 0, hold: 1 }],
          callouts: [{ text: "Click", at: 0.2, hold: 0.8 }],
          voiceover: [{ text: "Spoken line", at: 0.1 }],
          logo: "logo.png",
          brand: "acme",
          theme: { accent: "#123456" },
          cards: { outro: { title: "Done", duration: 500 } },
        },
      );
      assert.strictEqual(applied.config.brand, "acme");
      assert.strictEqual(applied.config.frame?.logo, "logo.png");
      assert.strictEqual(applied.config.theme?.accent, "#123456");
      assert.strictEqual(applied.config.edits?.length, 3);
      assert.isObject(applied.config.voiceover);
    }),
  );

  it.effect(
    "executes batch fan-out with deduped capture, caching on rerun, and isolated row failure",
    () =>
      Effect.gen(function* () {
        const sharedTake = makeSyntheticTake("batch-take", 0.5);
        const batchOut = join(root, "batch-out");
        let captureCalls = 0;

        const tpl = defineTemplate({
          name: "variant-demo",
          version: "1.0.0",
          params: Schema.Struct({
            id: Schema.String,
            flow: Schema.String,
            caption: Schema.String,
            preset: Schema.optional(Schema.String),
          }),
          config: {
            output: { width: 320, height: 180, fps: 10, format: "mp4", workers: 1 },
            frame: { padding: 12, background: "#112233", borderRadius: 6, shadow: false },
          },
          captureParams: ["flow"],
          render: (p) => ({
            outFile: `${p.id}.mp4`,
            preset: p.preset,
            captions: [{ at: 0, hold: 0.5, text: p.caption }],
          }),
        });

        const rows = [
          { id: "v1", flow: "shared", caption: "Variant One" },
          { id: "v2", flow: "shared", caption: "Variant Two" },
          { id: "bad", flow: "shared", caption: "Missing Preset", preset: "does-not-exist" },
        ];

        // Dry run writes planned manifest without capturing or rendering.
        const dryOut = join(root, "batch-dry");
        const dryManifest = yield* renderBatchEffect({
          template: tpl,
          rows,
          outDir: dryOut,
          dryRun: true,
        }).pipe(Effect.provide(RenderLayer));
        assert.isTrue(dryManifest.dryRun);
        assert.strictEqual(dryManifest.captureGroups.length, 1);
        assert.strictEqual(dryManifest.rows.length, 3);
        assert.isTrue(dryManifest.rows.every((r) => r.status === "planned"));
        assert.isTrue(existsSync(join(dryOut, BATCH_MANIFEST_FILE)));

        // First real run captures once via captureTake, renders v1 and v2, isolates bad row.
        const first = yield* renderBatchEffect({
          template: tpl,
          rows,
          outDir: batchOut,
          concurrency: 2,
          captureTake: async () => {
            captureCalls++;
            return sharedTake;
          },
        }).pipe(Effect.provide(RenderLayer));

        assert.strictEqual(captureCalls, 1);
        assert.strictEqual(first.total, 3);
        assert.strictEqual(first.ok, 2);
        assert.strictEqual(first.cached, 0);
        assert.strictEqual(first.failed, 1);
        assert.isTrue(existsSync(join(batchOut, "v1.mp4")));
        assert.isTrue(existsSync(join(batchOut, "v2.mp4")));
        assert.strictEqual(first.rows[2].status, "failed");
        assert.include(first.rows[2].error ?? "", "does-not-exist");

        // Manifest written to disk decodes strictly against BatchManifest schema.
        const rawManifest = JSON.parse(
          readFileSync(join(batchOut, BATCH_MANIFEST_FILE), "utf8"),
        ) as unknown;
        const decoded = yield* decodeBatchManifest(rawManifest);
        assert.strictEqual(decoded.ok, 2);
        assert.strictEqual(decoded.failed, 1);

        // Second run hits content-addressed batch cache for v1 and v2.
        const second = yield* renderBatchEffect({
          template: tpl,
          rows,
          outDir: batchOut,
          concurrency: 2,
          captureTake: async () => {
            captureCalls++;
            return sharedTake;
          },
        }).pipe(Effect.provide(RenderLayer));
        assert.strictEqual(captureCalls, 2);
        assert.strictEqual(second.ok, 0);
        assert.strictEqual(second.cached, 2);
        assert.strictEqual(second.failed, 1);
      }),
  );
});

describe("versioned plugin ABI v1 & registry", () => {
  it.effect("validates API version, semver, capabilities, and SHA-256 integrity", () =>
    Effect.gen(function* () {
      const baseManifest = {
        name: "acme-plugin",
        version: "1.2.3",
        apiVersion: PLUGIN_API_VERSION,
        capabilities: ["preset" as const],
      };
      const digest = computePluginManifestIntegrity(baseManifest);
      const ok = yield* validatePluginManifest({ ...baseManifest, integrity: digest });
      assert.strictEqual(ok.name, "acme-plugin");

      const wrongApi = yield* Effect.flip(
        validatePluginManifest({ ...baseManifest, apiVersion: 2 }),
      );
      assert.strictEqual(wrongApi._tag, "PluginError");
      assert.include(wrongApi.message, "API version 2");

      const badSemver = yield* Effect.flip(
        validatePluginManifest({ ...baseManifest, version: "v1" }),
      );
      assert.strictEqual(badSemver._tag, "PluginError");
      assert.include(badSemver.message, "version");

      const badCap = yield* Effect.flip(
        validatePluginManifest({ ...baseManifest, capabilities: ["shellExec"] }),
      );
      assert.strictEqual(badCap._tag, "PluginError");

      const badDigest = yield* Effect.flip(
        validatePluginManifest({ ...baseManifest, integrity: "0".repeat(64) }),
      );
      assert.strictEqual(badDigest._tag, "PluginError");
      assert.include(badDigest.message, "integrity check failed");

      const registry = new PluginRegistry();
      const undeclared = yield* Effect.flip(
        registry.registerEffect({
          manifest: {
            name: "undeclared-cap",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            capabilities: [],
          },
          presets: [
            {
              name: "ghost",
              description: "Ghost preset",
              config: { output: { width: 320, height: 180 } },
            },
          ],
        }),
      );
      assert.strictEqual(undeclared._tag, "PluginError");
      assert.include(undeclared.message, '"preset" is not declared');
    }),
  );

  it.effect(
    "loads built-in presets through the unified lookup seam and accepts plugins in config",
    () =>
      Effect.gen(function* () {
        const registry = new PluginRegistry();
        assert.isTrue(registerBuiltinPresets(registry));
        assert.isFalse(registerBuiltinPresets(registry));
        assert.isTrue(registry.hasPlugin(BUILTIN_PLUGIN_NAME));

        assert.isDefined(getPresetWithPlugins("landscape", registry));
        registry.register({
          manifest: {
            name: "custom-presets",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            capabilities: ["preset"],
            presets: ["acme-square"],
          },
          presets: [
            {
              name: "acme-square",
              description: "Acme 320x320 square",
              config: { output: { width: 320, height: 320, fps: 10 }, frame: { fit: "fill" } },
            },
          ],
        });
        assert.isDefined(resolvePreset("acme-square", registry));
        assert.include(listPresetNamesWithPlugins(registry), "acme-square");
        assert.isTrue(registry.unregister("custom-presets"));
        assert.isUndefined(resolvePreset("acme-square", registry));

        const cfg = yield* decodeUserConfig({ plugins: ["./my-plugin.mjs"] });
        assert.deepStrictEqual(cfg.plugins, ["./my-plugin.mjs"]);
      }),
  );

  it.effect("pre-rasterizes overlay RGBA layers and triggers Skia parity fallback", () =>
    Effect.gen(function* () {
      const cacheDir = join(root, "overlay-cache");
      const sprite = yield* rasterizeOverlayLayer(
        {
          name: "red-badge",
          at: 0,
          until: 1,
          rect: { x: 10, y: 10, w: 16, h: 16 },
          opacity: 0.9,
          drawRgba: ({ width, height }) => {
            const buf = new Uint8Array(width * height * 4);
            for (let i = 0; i < width * height; i++) {
              buf[i * 4] = 255;
              buf[i * 4 + 1] = 0;
              buf[i * 4 + 2] = 0;
              buf[i * 4 + 3] = 255;
            }
            return buf;
          },
        },
        cacheDir,
      );
      assert.isTrue(existsSync(sprite.path));
      assert.strictEqual(sprite.sha256.length, 64);

      const base = resolveConfig({ output: { width: 320, height: 180, fps: 10 } });
      const overlayWhy = unsupportedByBlood(base, {
        width: 320,
        height: 180,
        content: { x: 0, y: 0, w: 320, h: 180 },
        window: { x: 0, y: 0, w: 320, h: 180 },
        bar: null,
        borderRadius: 0,
        uiBase: 1,
        shadow: false,
        cursor: { size: 20, style: "arrow", color: "#fff", clickScale: true },
        keys: { fontSize: 16, position: "bottom", offset: 0.1 },
        captions: { fontSize: 16, position: "bottom", offset: 0.1, maxWidth: 0.8 },
        font: "Inter",
        overlaySprites: [
          {
            key: sprite.key,
            path: sprite.path,
            at: sprite.at,
            until: sprite.until,
            rect: sprite.rect,
            opacity: sprite.opacity,
          },
        ],
      });
      assert.include(overlayWhy ?? "", "overlay sprite");
    }),
  );

  it.effect(
    "loads a plugin module with SHA-256 verification and invokes preset, exporter, overlay, frame, cursor & captureDriver plugins",
    () =>
      Effect.gen(function* () {
        const takeDir = makeSyntheticTake("plugin-take", 0.4);
        const cursorFile = join(root, "custom-cursor.png");
        writeFileSync(cursorFile, makeCursorPng());
        const badgeFile = join(root, "badge.png");
        writeFileSync(badgeFile, makeSolidPng(20, 20, "#00ff88"));

        const registry = new PluginRegistry();
        const plugin: ScreenplayPlugin = {
          manifest: {
            name: "full-suite",
            version: "0.1.0",
            apiVersion: PLUGIN_API_VERSION,
            capabilities: ["preset", "exporter", "overlay", "frame", "cursor", "captureDriver"],
            presets: ["tiny-social"],
            exporters: ["acme-json"],
            overlays: ["corner-badge"],
            frames: ["glass-card"],
            cursors: ["neon-arrow"],
            captureDrivers: ["stub-driver"],
          },
          presets: [
            {
              name: "tiny-social",
              description: "Compact 240x240 MP4 preset",
              config: {
                output: { width: 240, height: 240, fps: 10, format: "mp4", workers: 1 },
                frame: { fit: "contain" },
              },
            },
          ],
          exporters: [
            {
              name: "acme-json",
              description: "Writes take metadata as JSON",
              extensions: ["json"],
              run: async (ctx) => {
                const target = ctx.outFile ?? join(ctx.recordingDir, "acme-export.json");
                const payload = JSON.stringify({
                  frames: ctx.manifest.frames.length,
                  duration: ctx.manifest.duration,
                  width: ctx.config.output.width,
                });
                writeFileSync(target, payload);
                return {
                  file: target,
                  bytes: Buffer.byteLength(payload),
                  format: "acme-json",
                };
              },
            },
          ],
          overlays: [
            {
              name: "corner-badge",
              at: 0,
              until: 10,
              rect: { x: 8, y: 8, w: 20, h: 20 },
              opacity: 1,
              path: badgeFile,
            },
          ],
          frames: [
            {
              name: "glass-card",
              padding: { top: 20, right: 20, bottom: 20, left: 20 },
              borderRadius: 14,
              shadow: { blur: 12, offsetY: 4, color: "rgba(0,0,0,0.4)" },
              background: "#221133",
            },
          ],
          cursors: [
            {
              name: "neon-arrow",
              arrow: { path: cursorFile, hotspot: { x: 2, y: 2 }, width: 24, height: 24 },
            },
          ],
          captureDrivers: [
            {
              name: "stub-driver",
              start: async () => ({
                origin: 0,
                frameSize: { width: 320, height: 180 },
                now: () => 0,
                setWriting: () => {},
                written: Effect.succeed([]),
                stop: Effect.succeed([]),
              }),
            },
          ],
        };
        registry.register(plugin);
        assert.isDefined(registry.getCaptureDriver("stub-driver"));

        // Custom exporter invocation
        const expOut = join(root, "custom-export.json");
        const expRes = yield* render({
          recordingDir: takeDir,
          outFile: expOut,
          extraFormat: "acme-json",
          pluginRegistry: registry,
          noSaveLook: true,
        }).pipe(Effect.provide(RenderLayer));
        assert.strictEqual(expRes.outFile, expOut);
        assert.strictEqual(expRes.outputs[0].format, "acme-json");
        const expJson = JSON.parse(readFileSync(expOut, "utf8")) as { duration: number };
        assert.strictEqual(expJson.duration, 400);

        // Custom preset + overlay + frame + cursor rendering (Skia parity path)
        const videoOut = join(root, "plugin-out.mp4");
        const vidRes = yield* render({
          recordingDir: takeDir,
          outputs: [{ preset: "tiny-social", file: videoOut }],
          pluginRegistry: registry,
          framePlugin: "glass-card",
          cursorPack: "neon-arrow",
          noSaveLook: true,
          contactSheet: false,
        }).pipe(Effect.provide(RenderLayer));
        assert.strictEqual(vidRes.renderer, "native");
        assert.strictEqual(vidRes.outputs[0].preset, "tiny-social");
        assert.strictEqual(vidRes.outputs[0].width, 240);
        assert.strictEqual(vidRes.outputs[0].height, 240);
        assert.isTrue(existsSync(videoOut));

        // Dynamic module loading with SHA-256 verification
        const modFile = join(root, "dyn-plugin.mjs");
        const modSource = `export default {
  manifest: {
    name: "dyn-mod",
    version: "1.0.0",
    apiVersion: 1,
    capabilities: ["preset"],
    presets: ["dyn-hd"],
  },
  presets: [{ name: "dyn-hd", description: "Dynamic HD", config: { output: { width: 320, height: 180 } } }],
};\n`;
        writeFileSync(modFile, modSource);
        const modHash = createHash("sha256").update(modSource).digest("hex");

        const badLoad = yield* Effect.flip(
          registry.loadModuleEffect(modFile, { integrity: "f".repeat(64) }),
        );
        assert.strictEqual(badLoad._tag, "PluginError");
        assert.include(badLoad.message, "Integrity check failed");

        const loadedManifest = yield* registry.loadModuleEffect(modFile, { integrity: modHash });
        assert.strictEqual(loadedManifest.name, "dyn-mod");
        assert.isDefined(registry.getPreset("dyn-hd"));
      }),
  );
});
