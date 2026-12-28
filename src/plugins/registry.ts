/**
 * Capability-scoped Plugin Registry for screenplay v0.8.
 *
 * Manages registration, unregistration, dynamic loading, API-version & semver checks,
 * SHA-256 integrity verification, and lookup for all six extension points.
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Predicate } from "effect";
import { PluginError, messageOf } from "../errors.js";
import {
  PLUGIN_API_VERSION,
  validateCursorPack,
  validateFrameChrome,
  validateOverlayLayer,
  validatePluginManifest,
  verifyFileIntegrity,
  type CaptureDriverContribution,
  type CursorPackDescriptor,
  type ExporterPluginContribution,
  type FrameChromeDescriptor,
  type OverlayLayerSpec,
  type PluginCapability,
  type PluginManifest,
  type PresetPluginContribution,
  type ScreenplayPlugin,
} from "./abi.js";

export interface RegisteredPluginInfo {
  readonly name: string;
  readonly version: string;
  readonly apiVersion: number;
  readonly description?: string;
  readonly capabilities: ReadonlyArray<PluginCapability>;
  readonly presets: ReadonlyArray<string>;
  readonly exporters: ReadonlyArray<string>;
  readonly overlays: ReadonlyArray<string>;
  readonly frames: ReadonlyArray<string>;
  readonly cursors: ReadonlyArray<string>;
  readonly captureDrivers: ReadonlyArray<string>;
  readonly baseDir?: string;
}

export interface LoadPluginOptions {
  /** Base directory for resolving relative plugin paths. */
  readonly baseDir?: string;
  /** Optional expected SHA-256 digest of the plugin module file bytes. */
  readonly integrity?: string;
}

interface StoredPlugin {
  readonly plugin: ScreenplayPlugin;
  readonly manifest: PluginManifest;
  readonly presets: string[];
  readonly exporters: string[];
  readonly overlays: OverlayLayerSpec[];
  readonly frames: string[];
  readonly cursors: string[];
  readonly captureDrivers: string[];
}

function assertCapability(
  manifest: PluginManifest,
  capability: PluginCapability,
  detail: string,
): Effect.Effect<void, PluginError> {
  if (manifest.capabilities.includes(capability)) return Effect.void;
  return Effect.fail(
    new PluginError({
      plugin: manifest.name,
      capability,
      message: `Plugin "${manifest.name}" provides ${detail}, but "${capability}" is not declared in manifest.capabilities.`,
    }),
  );
}

/** Registry storing validated screenplay plugins keyed by plugin name and capability. */
export class PluginRegistry {
  private readonly plugins = new Map<string, StoredPlugin>();
  private readonly presets = new Map<string, { plugin: string; item: PresetPluginContribution }>();
  private readonly exporters = new Map<
    string,
    { plugin: string; item: ExporterPluginContribution }
  >();
  private readonly frames = new Map<
    string,
    { plugin: string; baseDir?: string; item: FrameChromeDescriptor }
  >();
  private readonly cursors = new Map<
    string,
    { plugin: string; baseDir?: string; item: CursorPackDescriptor }
  >();
  private readonly captureDrivers = new Map<
    string,
    { plugin: string; item: CaptureDriverContribution }
  >();
  private readonly overlays: Array<{
    plugin: string;
    baseDir?: string;
    item: OverlayLayerSpec;
  }> = [];

  /** Register a plugin after validating its manifest, API version, semver, integrity, and capabilities. */
  registerEffect(plugin: ScreenplayPlugin): Effect.Effect<PluginManifest, PluginError> {
    return Effect.gen({ self: this }, function* () {
      if (!Predicate.isObject(plugin) || !Predicate.isObject(plugin.manifest)) {
        return yield* new PluginError({
          message: "Plugin must be an object with a `manifest` property.",
        });
      }
      const manifest = yield* validatePluginManifest(plugin.manifest);
      if (this.plugins.has(manifest.name)) {
        return yield* new PluginError({
          plugin: manifest.name,
          message: `Plugin "${manifest.name}" is already registered. Unregister it first to replace it.`,
        });
      }

      const presetItems = plugin.presets ?? [];
      const exporterItems = plugin.exporters ?? [];
      const overlayItems = plugin.overlays ?? [];
      const frameItems = plugin.frames ?? [];
      const cursorItems = plugin.cursors ?? [];
      const driverItems = plugin.captureDrivers ?? [];

      if (presetItems.length) {
        yield* assertCapability(manifest, "preset", `${presetItems.length} preset(s)`);
      }
      if (exporterItems.length) {
        yield* assertCapability(manifest, "exporter", `${exporterItems.length} exporter(s)`);
      }
      if (overlayItems.length) {
        yield* assertCapability(manifest, "overlay", `${overlayItems.length} overlay layer(s)`);
      }
      if (frameItems.length) {
        yield* assertCapability(manifest, "frame", `${frameItems.length} frame(s)`);
      }
      if (cursorItems.length) {
        yield* assertCapability(manifest, "cursor", `${cursorItems.length} cursor pack(s)`);
      }
      if (driverItems.length) {
        yield* assertCapability(
          manifest,
          "captureDriver",
          `${driverItems.length} capture driver(s)`,
        );
      }

      // Validate entries before mutating registry state.
      for (const p of presetItems) {
        if (!p.name || !Predicate.isObject(p.config)) {
          return yield* new PluginError({
            plugin: manifest.name,
            capability: "preset",
            message: `Preset in plugin "${manifest.name}" must have a name and config object.`,
          });
        }
        if (this.presets.has(p.name)) {
          return yield* new PluginError({
            plugin: manifest.name,
            capability: "preset",
            message: `Preset "${p.name}" is already registered by plugin "${this.presets.get(p.name)!.plugin}".`,
          });
        }
      }
      for (const ex of exporterItems) {
        if (!ex.name || !Predicate.isFunction(ex.run)) {
          return yield* new PluginError({
            plugin: manifest.name,
            capability: "exporter",
            message: `Exporter in plugin "${manifest.name}" must have a name and run() function.`,
          });
        }
        if (this.exporters.has(ex.name)) {
          return yield* new PluginError({
            plugin: manifest.name,
            capability: "exporter",
            message: `Exporter "${ex.name}" is already registered by plugin "${this.exporters.get(ex.name)!.plugin}".`,
          });
        }
      }
      const validOverlays: OverlayLayerSpec[] = [];
      for (const ov of overlayItems) {
        validOverlays.push(yield* validateOverlayLayer(ov, manifest.name));
      }
      const validFrames: FrameChromeDescriptor[] = [];
      for (const fr of frameItems) {
        const valid = yield* validateFrameChrome(fr, manifest.name);
        if (this.frames.has(valid.name)) {
          return yield* new PluginError({
            plugin: manifest.name,
            capability: "frame",
            message: `Frame "${valid.name}" is already registered by plugin "${this.frames.get(valid.name)!.plugin}".`,
          });
        }
        validFrames.push(valid);
      }
      const validCursors: CursorPackDescriptor[] = [];
      for (const cu of cursorItems) {
        const valid = yield* validateCursorPack(cu, manifest.name);
        if (this.cursors.has(valid.name)) {
          return yield* new PluginError({
            plugin: manifest.name,
            capability: "cursor",
            message: `Cursor pack "${valid.name}" is already registered by plugin "${this.cursors.get(valid.name)!.plugin}".`,
          });
        }
        validCursors.push(valid);
      }
      for (const dr of driverItems) {
        if (!dr.name || !Predicate.isFunction(dr.start)) {
          return yield* new PluginError({
            plugin: manifest.name,
            capability: "captureDriver",
            message: `Capture driver in plugin "${manifest.name}" must have a name and start() function.`,
          });
        }
        if (this.captureDrivers.has(dr.name)) {
          return yield* new PluginError({
            plugin: manifest.name,
            capability: "captureDriver",
            message: `Capture driver "${dr.name}" is already registered by plugin "${this.captureDrivers.get(dr.name)!.plugin}".`,
          });
        }
      }

      for (const p of presetItems) this.presets.set(p.name, { plugin: manifest.name, item: p });
      for (const ex of exporterItems)
        this.exporters.set(ex.name, { plugin: manifest.name, item: ex });
      for (const ov of validOverlays)
        this.overlays.push({ plugin: manifest.name, baseDir: plugin.baseDir, item: ov });
      for (const fr of validFrames)
        this.frames.set(fr.name, { plugin: manifest.name, baseDir: plugin.baseDir, item: fr });
      for (const cu of validCursors)
        this.cursors.set(cu.name, { plugin: manifest.name, baseDir: plugin.baseDir, item: cu });
      for (const dr of driverItems)
        this.captureDrivers.set(dr.name, { plugin: manifest.name, item: dr });

      this.plugins.set(manifest.name, {
        plugin,
        manifest,
        presets: presetItems.map((p) => p.name),
        exporters: exporterItems.map((ex) => ex.name),
        overlays: validOverlays,
        frames: validFrames.map((f) => f.name),
        cursors: validCursors.map((c) => c.name),
        captureDrivers: driverItems.map((d) => d.name),
      });
      return manifest;
    });
  }

  /** Register a plugin synchronously (throws `PluginError` on validation failure). */
  register(plugin: ScreenplayPlugin): PluginManifest {
    return Effect.runSync(this.registerEffect(plugin));
  }

  /** Remove a plugin and all of its registered contributions. Returns true if it existed. */
  unregister(name: string): boolean {
    const entry = this.plugins.get(name);
    if (!entry) return false;
    for (const p of entry.presets) this.presets.delete(p);
    for (const ex of entry.exporters) this.exporters.delete(ex);
    for (const fr of entry.frames) this.frames.delete(fr);
    for (const cu of entry.cursors) this.cursors.delete(cu);
    for (const dr of entry.captureDrivers) this.captureDrivers.delete(dr);
    for (let i = this.overlays.length - 1; i >= 0; i--) {
      if (this.overlays[i].plugin === name) this.overlays.splice(i, 1);
    }
    this.plugins.delete(name);
    return true;
  }

  /** Clear all plugins from this registry. */
  clear(): void {
    this.plugins.clear();
    this.presets.clear();
    this.exporters.clear();
    this.frames.clear();
    this.cursors.clear();
    this.captureDrivers.clear();
    this.overlays.length = 0;
  }

  /** Dynamically import and register a `.ts`/`.js`/`.mjs` plugin module. */
  loadModuleEffect(
    specifier: string,
    opts: LoadPluginOptions = {},
  ): Effect.Effect<PluginManifest, PluginError> {
    return Effect.gen({ self: this }, function* () {
      const abs = opts.baseDir ? resolve(opts.baseDir, specifier) : resolve(specifier);
      if (!existsSync(abs)) {
        return yield* new PluginError({
          message: `Plugin module not found: ${abs}`,
        });
      }
      if (opts.integrity) {
        yield* verifyFileIntegrity(abs, opts.integrity);
      }
      const mod: unknown = yield* Effect.tryPromise({
        try: async () => import(pathToFileURL(abs).href),
        catch: (cause) =>
          new PluginError({
            message: `Could not load plugin module ${abs}: ${messageOf(cause)}`,
            cause,
          }),
      });
      const exports = Predicate.isObject(mod) ? mod : {};
      const cjs = Predicate.isObject(exports.default) ? exports.default : {};
      const candidate = [exports.default, exports.plugin, cjs.default, cjs.plugin].find(
        (item) => Predicate.isObject(item) && Predicate.isObject(item.manifest),
      );
      if (!candidate) {
        return yield* new PluginError({
          message: `Plugin module ${abs} must export a plugin object (default or named \`plugin\`) with a \`manifest\`.`,
        });
      }
      const plugin: ScreenplayPlugin = {
        ...(candidate as unknown as ScreenplayPlugin),
        baseDir: dirname(abs),
      };
      const manifest = yield* this.registerEffect(plugin);
      if (plugin.setup) {
        yield* Effect.tryPromise({
          try: async () => await plugin.setup!(),
          catch: (cause) =>
            new PluginError({
              plugin: manifest.name,
              message: `Plugin "${manifest.name}" setup() failed: ${messageOf(cause)}`,
              cause,
            }),
        }).pipe(Effect.tapError(() => Effect.sync(() => this.unregister(manifest.name))));
      }
      return manifest;
    });
  }

  loadModule(specifier: string, opts?: LoadPluginOptions): Promise<PluginManifest> {
    return Effect.runPromise(this.loadModuleEffect(specifier, opts));
  }

  listPlugins(): RegisteredPluginInfo[] {
    return [...this.plugins.values()].map((s) => ({
      name: s.manifest.name,
      version: s.manifest.version,
      apiVersion: s.manifest.apiVersion,
      ...(s.manifest.description ? { description: s.manifest.description } : {}),
      capabilities: [...s.manifest.capabilities],
      presets: [...s.presets],
      exporters: [...s.exporters],
      overlays: s.overlays.map((o) => o.name ?? "unnamed"),
      frames: [...s.frames],
      cursors: [...s.cursors],
      captureDrivers: [...s.captureDrivers],
      ...(s.plugin.baseDir ? { baseDir: s.plugin.baseDir } : {}),
    }));
  }

  hasPlugin(name: string): boolean {
    return this.plugins.has(name);
  }

  getPreset(name: string): PresetPluginContribution | undefined {
    return this.presets.get(name)?.item;
  }

  listPresets(): PresetPluginContribution[] {
    return [...this.presets.values()].map((v) => v.item);
  }

  getExporter(name: string): ExporterPluginContribution | undefined {
    return this.exporters.get(name)?.item;
  }

  listExporters(): ExporterPluginContribution[] {
    return [...this.exporters.values()].map((v) => v.item);
  }

  listOverlays(): ReadonlyArray<{
    readonly plugin: string;
    readonly baseDir?: string;
    readonly item: OverlayLayerSpec;
  }> {
    return [...this.overlays];
  }

  getFrame(
    name: string,
  ): { readonly item: FrameChromeDescriptor; readonly baseDir?: string } | undefined {
    const found = this.frames.get(name);
    return found ? { item: found.item, baseDir: found.baseDir } : undefined;
  }

  listFrames(): FrameChromeDescriptor[] {
    return [...this.frames.values()].map((v) => v.item);
  }

  getCursor(
    name: string,
  ): { readonly item: CursorPackDescriptor; readonly baseDir?: string } | undefined {
    const found = this.cursors.get(name);
    return found ? { item: found.item, baseDir: found.baseDir } : undefined;
  }

  listCursors(): CursorPackDescriptor[] {
    return [...this.cursors.values()].map((v) => v.item);
  }

  getCaptureDriver(name: string): CaptureDriverContribution | undefined {
    return this.captureDrivers.get(name)?.item;
  }

  listCaptureDrivers(): CaptureDriverContribution[] {
    return [...this.captureDrivers.values()].map((v) => v.item);
  }

  /** Create a child snapshot registry inheriting currently registered plugins. */
  clone(): PluginRegistry {
    const copy = new PluginRegistry();
    for (const stored of this.plugins.values()) {
      copy.register(stored.plugin);
    }
    return copy;
  }
}

export const defaultPluginRegistry = new PluginRegistry();

export function registerPlugin(plugin: ScreenplayPlugin): PluginManifest {
  return defaultPluginRegistry.register(plugin);
}

export function unregisterPlugin(name: string): boolean {
  return defaultPluginRegistry.unregister(name);
}

export function loadPluginModule(
  specifier: string,
  opts?: LoadPluginOptions,
): Promise<PluginManifest> {
  return defaultPluginRegistry.loadModule(specifier, opts);
}

export function listPlugins(): RegisteredPluginInfo[] {
  return defaultPluginRegistry.listPlugins();
}

export { PLUGIN_API_VERSION };
