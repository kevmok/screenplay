/**
 * Versioned Plugin ABI v1 for screenplay.
 *
 * All plugin manifests are validated with Effect `Schema` and scoped to six explicit capabilities:
 * `preset`, `exporter`, `overlay`, `frame`, `cursor`, and `captureDriver`.
 *
 * For Skia + Blood GPU parity, `overlay` plugins are always pre-rasterized to static RGBA sprite
 * layers before rendering rather than running arbitrary JavaScript per frame inside GPU workers.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Effect, Schema, type Scope } from "effect";
import type { Types } from "effect";
import {
  PluginError,
  messageOf,
  type BrowserError,
  type CaptureError,
  type RenderError,
} from "../errors.js";
import type { TakeCapture } from "../runner/capture.js";
import { describeIssue } from "../schema/issue.js";
import type { RecordingManifest, ScenarioConfig, UserScenarioConfig } from "../types.js";

export const PLUGIN_API_VERSION = 1 as const;

export const PluginCapability = Schema.Literals([
  "preset",
  "exporter",
  "overlay",
  "frame",
  "cursor",
  "captureDriver",
]);
export type PluginCapability = typeof PluginCapability.Type;

export const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export const Semver = Schema.String.check(
  Schema.isPattern(SEMVER_PATTERN, {
    expected: 'a semantic version such as "1.0.0"',
  }),
);

export const Sha256Hex = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{64}$/i, {
    expected: "a 64-character hexadecimal SHA-256 digest",
  }),
);

export const PluginName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/i, {
    expected: "a plugin name starting with a letter or digit (letters, digits, ., _, -)",
  }),
);

/** Schema-validated manifest declared by every screenplay plugin. */
export const PluginManifest = Schema.Struct({
  name: PluginName,
  version: Semver,
  apiVersion: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
  description: Schema.optional(Schema.String),
  author: Schema.optional(Schema.String),
  license: Schema.optional(Schema.String),
  capabilities: Schema.mutable(Schema.Array(PluginCapability)),
  /** Optional SHA-256 hex digest of the canonical manifest (excluding `integrity`). */
  integrity: Schema.optional(Sha256Hex),
  presets: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  exporters: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  overlays: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  frames: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  cursors: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
  captureDrivers: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
});
export interface PluginManifest extends Types.DeepMutable<typeof PluginManifest.Type> {}

export const OverlayRect = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  w: Schema.Finite.check(Schema.isGreaterThan(0)),
  h: Schema.Finite.check(Schema.isGreaterThan(0)),
});
export interface OverlayRect extends Types.DeepMutable<typeof OverlayRect.Type> {}

export const CursorHotspot = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
});
export interface CursorHotspot extends Types.DeepMutable<typeof CursorHotspot.Type> {}

export const CursorSprite = Schema.Struct({
  /** Path to a PNG or SVG sprite file. Relative paths resolve from the plugin module directory. */
  path: Schema.String,
  hotspot: CursorHotspot,
  width: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  height: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
});
export interface CursorSprite extends Types.DeepMutable<typeof CursorSprite.Type> {}

export const CursorPackDescriptor = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  arrow: CursorSprite,
  pointer: Schema.optional(CursorSprite),
  ibeam: Schema.optional(CursorSprite),
  grab: Schema.optional(CursorSprite),
});
export interface CursorPackDescriptor extends Types.DeepMutable<typeof CursorPackDescriptor.Type> {}

export const FrameChromePadding = Schema.Struct({
  top: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  right: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  bottom: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  left: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
});
export interface FrameChromePadding extends Types.DeepMutable<typeof FrameChromePadding.Type> {}

export const FrameChromeShadow = Schema.Union([
  Schema.Literal(false),
  Schema.Struct({
    blur: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    offsetY: Schema.Finite,
    color: Schema.String,
  }),
]);
export type FrameChromeShadow = Types.DeepMutable<typeof FrameChromeShadow.Type>;

export const FrameTopBar = Schema.Struct({
  height: Schema.Finite.check(Schema.isGreaterThan(0)),
  color: Schema.optional(Schema.String),
  rgbaPath: Schema.optional(Schema.String),
  svg: Schema.optional(Schema.String),
});
export interface FrameTopBar extends Types.DeepMutable<typeof FrameTopBar.Type> {}

export const FrameChromeDescriptor = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  padding: FrameChromePadding,
  borderRadius: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  shadow: FrameChromeShadow,
  background: Schema.optional(Schema.String),
  topBar: Schema.optional(FrameTopBar),
  bezelRgbaPath: Schema.optional(Schema.String),
  bezelSvg: Schema.optional(Schema.String),
});
export interface FrameChromeDescriptor extends Types.DeepMutable<
  typeof FrameChromeDescriptor.Type
> {}

/** Custom output/aspect preset contributed by a plugin. */
export interface PresetPluginContribution {
  readonly name: string;
  readonly description: string;
  readonly config: UserScenarioConfig;
}

/** Input handed to a custom exporter plugin. */
export interface ExporterContext {
  readonly recordingDir: string;
  readonly outFile?: string;
  readonly config: ScenarioConfig;
  readonly manifest: RecordingManifest;
  readonly log: (msg: string) => void;
}

/** Result returned by a custom exporter plugin. */
export interface ExporterResult {
  readonly file: string;
  readonly bytes: number;
  readonly format: string;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
}

/** Custom post-capture export format contributed by a plugin. */
export interface ExporterPluginContribution {
  readonly name: string;
  readonly description?: string;
  readonly extensions?: ReadonlyArray<string>;
  readonly run: (
    ctx: ExporterContext,
  ) => Promise<ExporterResult> | Effect.Effect<ExporterResult, RenderError>;
}

/** Raw RGBA pixel buffer for static overlay layers. */
export interface RgbaBuffer {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/**
 * Declarative or pre-rasterized RGBA overlay layer.
 * `drawRgba` runs ONCE before rendering to produce a static PNG sprite layer so Skia and Blood GPU
 * composite identical pixels without invoking arbitrary JavaScript inside GPU workers.
 */
export interface OverlayLayerSpec {
  readonly name?: string;
  /** Start time in seconds of output video. */
  readonly at: number;
  /** End time in seconds of output video. */
  readonly until: number;
  /** Destination box in output pixels. */
  readonly rect: OverlayRect;
  /** Layer opacity in `[0, 1]`. Default 1. */
  readonly opacity?: number;
  /** Static PNG or SVG sprite path. */
  readonly path?: string;
  /** Inline RGBA pixels to encode as a PNG sprite layer. */
  readonly rgba?: RgbaBuffer;
  /** Pure rasterizer invoked once before frame rendering to produce RGBA pixels of size `rect.w x rect.h`. */
  readonly drawRgba?: (ctx: { width: number; height: number }) => Uint8Array | Promise<Uint8Array>;
}

/** A pre-rasterized overlay sprite ready for both Skia and Blood GPU compositing. */
export interface RasterizedOverlaySprite {
  readonly key: string;
  readonly path: string;
  readonly at: number;
  readonly until: number;
  readonly rect: OverlayRect;
  readonly opacity: number;
  readonly sha256: string;
}

/** Input handed to a custom capture driver plugin. */
export interface CaptureDriverContext {
  readonly dir: string;
  readonly config: ScenarioConfig;
  readonly log?: (msg: string) => void;
}

/** Custom capture adapter conforming to `TakeCapture`. */
export interface CaptureDriverContribution {
  readonly name: string;
  readonly description?: string;
  readonly start: (
    ctx: CaptureDriverContext,
  ) => Promise<TakeCapture> | Effect.Effect<TakeCapture, CaptureError | BrowserError, Scope.Scope>;
}

/** Complete plugin object exported as default or `plugin` from a plugin module. */
export interface ScreenplayPlugin {
  readonly manifest: PluginManifest;
  readonly presets?: ReadonlyArray<PresetPluginContribution>;
  readonly exporters?: ReadonlyArray<ExporterPluginContribution>;
  readonly overlays?: ReadonlyArray<OverlayLayerSpec>;
  readonly frames?: ReadonlyArray<FrameChromeDescriptor>;
  readonly cursors?: ReadonlyArray<CursorPackDescriptor>;
  readonly captureDrivers?: ReadonlyArray<CaptureDriverContribution>;
  /** Absolute directory of the plugin module, set by `loadPluginModule`. */
  readonly baseDir?: string;
  readonly setup?: () => void | Promise<void>;
  readonly teardown?: () => void | Promise<void>;
}

/** Deterministic JSON serialization with recursively sorted object keys. */
export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v as Record<string, unknown>).sort()) {
        const val = (v as Record<string, unknown>)[key];
        if (val !== undefined) out[key] = sort(val);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(sort(value));
}

/** Compute the SHA-256 hex digest of a plugin manifest, excluding its `integrity` field. */
export function computePluginManifestIntegrity(
  manifest: Omit<PluginManifest, "integrity"> & { integrity?: string },
): string {
  const { integrity: _ignored, ...payload } = manifest;
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

/** Compute the SHA-256 hex digest of a file's raw bytes. */
export function computeFileIntegrity(filePath: string): string {
  return createHash("sha256")
    .update(readFileSync(resolve(filePath)))
    .digest("hex");
}

const decodeManifest = Schema.decodeUnknownEffect(PluginManifest);
const decodeFrame = Schema.decodeUnknownEffect(FrameChromeDescriptor);
const decodeCursor = Schema.decodeUnknownEffect(CursorPackDescriptor);
const decodeRect = Schema.decodeUnknownEffect(OverlayRect);

/** Validate a plugin manifest against the v1 ABI schema, API version, and integrity digest. */
export const validatePluginManifest = Effect.fnUntraced(function* (
  input: unknown,
  source = "Plugin manifest",
): Effect.fn.Return<PluginManifest, PluginError> {
  const manifest = yield* decodeManifest(input, { errors: "all", reportInput: true }).pipe(
    Effect.mapError((e) => {
      const { text } = describeIssue(e.issue);
      return new PluginError({ message: `${source} is not valid: ${text}.` });
    }),
  );
  if (manifest.apiVersion !== PLUGIN_API_VERSION) {
    return yield* new PluginError({
      plugin: manifest.name,
      message: `Plugin "${manifest.name}" targets API version ${manifest.apiVersion}, but this screenplay requires API version ${PLUGIN_API_VERSION}.`,
    });
  }
  if (manifest.integrity !== undefined) {
    const actual = computePluginManifestIntegrity(manifest);
    if (manifest.integrity.toLowerCase() !== actual.toLowerCase()) {
      return yield* new PluginError({
        plugin: manifest.name,
        message: `Plugin "${manifest.name}" integrity check failed: expected SHA-256 ${manifest.integrity}, got ${actual}.`,
      });
    }
  }
  return manifest;
});

/** Validate a frame chrome descriptor. */
export const validateFrameChrome = Effect.fnUntraced(function* (
  input: unknown,
  pluginName: string,
): Effect.fn.Return<FrameChromeDescriptor, PluginError> {
  return yield* decodeFrame(input, { errors: "all", reportInput: true }).pipe(
    Effect.mapError(
      (e) =>
        new PluginError({
          plugin: pluginName,
          capability: "frame",
          message: `Frame descriptor in plugin "${pluginName}" is not valid: ${describeIssue(e.issue).text}.`,
        }),
    ),
  );
});

/** Validate a cursor pack descriptor. */
export const validateCursorPack = Effect.fnUntraced(function* (
  input: unknown,
  pluginName: string,
): Effect.fn.Return<CursorPackDescriptor, PluginError> {
  return yield* decodeCursor(input, { errors: "all", reportInput: true }).pipe(
    Effect.mapError(
      (e) =>
        new PluginError({
          plugin: pluginName,
          capability: "cursor",
          message: `Cursor pack in plugin "${pluginName}" is not valid: ${describeIssue(e.issue).text}.`,
        }),
    ),
  );
});

/** Validate an overlay layer spec's rectangle and timing bounds. */
export const validateOverlayLayer = Effect.fnUntraced(function* (
  layer: OverlayLayerSpec,
  pluginName: string,
): Effect.fn.Return<OverlayLayerSpec, PluginError> {
  yield* decodeRect(layer.rect, { errors: "all", reportInput: true }).pipe(
    Effect.mapError(
      (e) =>
        new PluginError({
          plugin: pluginName,
          capability: "overlay",
          message: `Overlay rect in plugin "${pluginName}" is not valid: ${describeIssue(e.issue).text}.`,
        }),
    ),
  );
  if (!Number.isFinite(layer.at) || !Number.isFinite(layer.until) || layer.until < layer.at) {
    return yield* new PluginError({
      plugin: pluginName,
      capability: "overlay",
      message: `Overlay timing in plugin "${pluginName}" requires finite values with until >= at (got at=${layer.at}, until=${layer.until}).`,
    });
  }
  const sourceCount = (layer.path ? 1 : 0) + (layer.rgba ? 1 : 0) + (layer.drawRgba ? 1 : 0);
  if (sourceCount === 0) {
    return yield* new PluginError({
      plugin: pluginName,
      capability: "overlay",
      message: `Overlay layer "${layer.name ?? "unnamed"}" in plugin "${pluginName}" must provide path, rgba, or drawRgba.`,
    });
  }
  return layer;
});

/**
 * Pre-rasterize an overlay layer to a content-addressed static PNG file so both Skia and Blood GPU
 * composite the exact same RGBA pixels without running arbitrary JS in render workers.
 */
export const rasterizeOverlayLayer = Effect.fnUntraced(function* (
  layer: OverlayLayerSpec,
  cacheDir: string,
  baseDir?: string,
): Effect.fn.Return<RasterizedOverlaySprite, PluginError> {
  const opacity = layer.opacity === undefined ? 1 : Math.max(0, Math.min(1, layer.opacity));
  if (layer.path) {
    const abs = baseDir ? resolve(baseDir, layer.path) : resolve(layer.path);
    if (!existsSync(abs)) {
      return yield* new PluginError({
        capability: "overlay",
        message: `Overlay sprite file not found: ${abs}`,
      });
    }
    const bytes = readFileSync(abs);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return {
      key: `overlay-${sha256.slice(0, 16)}`,
      path: abs,
      at: layer.at,
      until: layer.until,
      rect: { ...layer.rect },
      opacity,
      sha256,
    };
  }

  let width: number;
  let height: number;
  let pixels: Uint8Array;
  if (layer.rgba) {
    width = Math.max(1, Math.round(layer.rgba.width));
    height = Math.max(1, Math.round(layer.rgba.height));
    pixels = layer.rgba.data;
  } else if (layer.drawRgba) {
    width = Math.max(1, Math.round(layer.rect.w));
    height = Math.max(1, Math.round(layer.rect.h));
    pixels = yield* Effect.tryPromise({
      try: async () => await layer.drawRgba!({ width, height }),
      catch: (cause) =>
        new PluginError({
          capability: "overlay",
          message: `Overlay drawRgba failed for "${layer.name ?? "unnamed"}": ${messageOf(cause)}`,
          cause,
        }),
    });
  } else {
    return yield* new PluginError({
      capability: "overlay",
      message: `Overlay layer "${layer.name ?? "unnamed"}" must provide path, rgba, or drawRgba.`,
    });
  }

  const expected = width * height * 4;
  if (pixels.byteLength !== expected) {
    return yield* new PluginError({
      capability: "overlay",
      message: `Overlay "${layer.name ?? "unnamed"}" produced ${pixels.byteLength} bytes, expected ${expected} bytes (${width}x${height} RGBA).`,
    });
  }

  const sha256 = createHash("sha256")
    .update(String(width))
    .update("x")
    .update(String(height))
    .update("\0")
    .update(pixels)
    .digest("hex");
  const outPath = join(resolve(cacheDir), `overlay-${sha256.slice(0, 24)}.png`);
  if (!existsSync(outPath)) {
    const png = yield* Effect.tryPromise({
      try: async () => {
        const { createCanvas } = await import("@napi-rs/canvas");
        const canvas = createCanvas(width, height);
        const ctx = canvas.getContext("2d");
        const imgData = ctx.createImageData(width, height);
        imgData.data.set(pixels);
        ctx.putImageData(imgData, 0, 0);
        return canvas.toBuffer("image/png");
      },
      catch: (cause) =>
        new PluginError({
          capability: "overlay",
          message: `Could not encode overlay PNG for "${layer.name ?? "unnamed"}": ${messageOf(cause)}`,
          cause,
        }),
    });
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, png);
  }

  return {
    key: `overlay-${sha256.slice(0, 16)}`,
    path: outPath,
    at: layer.at,
    until: layer.until,
    rect: { ...layer.rect },
    opacity,
    sha256,
  };
});

/** Convenience helper to verify a plugin module file's SHA-256 against an expected digest. */
export const verifyFileIntegrity = Effect.fnUntraced(function* (
  filePath: string,
  expectedSha256: string,
): Effect.fn.Return<string, PluginError> {
  if (!/^[0-9a-f]{64}$/i.test(expectedSha256)) {
    return yield* new PluginError({
      message: `Expected SHA-256 integrity digest must be 64 hex characters, got "${expectedSha256}".`,
    });
  }
  const actual = yield* Effect.try({
    try: () => computeFileIntegrity(filePath),
    catch: (cause) =>
      new PluginError({
        message: `Could not read plugin file ${filePath} for integrity verification: ${messageOf(cause)}`,
        cause,
      }),
  });
  if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
    return yield* new PluginError({
      message: `Integrity check failed for ${filePath}: expected SHA-256 ${expectedSha256}, got ${actual}.`,
    });
  }
  return actual;
});
