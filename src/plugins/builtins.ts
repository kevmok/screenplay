/**
 * Built-in screenplay presets exposed through the same plugin lookup seam as external plugins.
 */
import { isPresetName, presetNames, presets, type Preset } from "../presets.js";
import { PLUGIN_API_VERSION, type ScreenplayPlugin } from "./abi.js";
import { defaultPluginRegistry, type PluginRegistry } from "./registry.js";

export const BUILTIN_PLUGIN_NAME = "screenplay-builtins" as const;

export const BUILTIN_PLUGIN: ScreenplayPlugin = {
  manifest: {
    name: BUILTIN_PLUGIN_NAME,
    version: "0.8.0",
    apiVersion: PLUGIN_API_VERSION,
    description: "Built-in output presets shipped with screenplay.",
    capabilities: ["preset"],
    presets: [...presetNames],
  },
  presets: presetNames.map((name) => ({
    name,
    description: presets[name].description,
    config: presets[name].config,
  })),
};

/** Register screenplay's built-in presets into a plugin registry if not already present. */
export function registerBuiltinPresets(registry: PluginRegistry = defaultPluginRegistry): boolean {
  if (registry.hasPlugin(BUILTIN_PLUGIN_NAME)) return false;
  registry.register(BUILTIN_PLUGIN);
  return true;
}

/**
 * Look up a preset by name across built-in presets and registered plugins.
 * Built-ins are always checked first so plugins cannot accidentally shadow standard preset names.
 */
export function getPresetWithPlugins(
  name: string,
  registry: PluginRegistry = defaultPluginRegistry,
): Preset | undefined {
  if (isPresetName(name)) return presets[name];
  const pluginPreset = registry.getPreset(name);
  if (!pluginPreset) return undefined;
  return { description: pluginPreset.description, config: pluginPreset.config };
}

/** List all available preset names from built-ins plus registered plugins. */
export function listPresetNamesWithPlugins(
  registry: PluginRegistry = defaultPluginRegistry,
): string[] {
  const seen = new Set<string>(presetNames);
  for (const p of registry.listPresets()) seen.add(p.name);
  return [...seen];
}

/** List all available presets with descriptions from built-ins plus registered plugins. */
export function getPresetDescriptionsWithPlugins(
  registry: PluginRegistry = defaultPluginRegistry,
): Array<{ name: string; description: string }> {
  const out: Array<{ name: string; description: string }> = presetNames.map((name) => ({
    name,
    description: presets[name].description,
  }));
  const seen = new Set<string>(presetNames);
  for (const p of registry.listPresets()) {
    if (seen.has(p.name)) continue;
    seen.add(p.name);
    out.push({ name: p.name, description: p.description });
  }
  return out;
}
