// The one reader for personal settings and secrets in this videos workspace.
//
// Settings live in config.local.json at the workspace root (ignored by Git). config.example.json,
// beside it, lists every key and what it means. Secrets live in _shared/auth/local/<name>.env as
// KEY=value lines, and nothing here prints them or copies them into process.env.
//
// From a script:    import { secrets, setting } from "<path to>/_shared/config.mjs";
// From a scenario:  import base, { config, secrets, setting } from "../../../_shared/base.js";
//
//   setting("personal.name")             a value by dotted key; throws if it's missing, empty, or still
//                                        the example's <placeholder>
//   setting("demoTag", "")               the same, with a fallback instead of the error
//   secrets("myapp", ["MYAPP_API_KEY"])  the KEY=value pairs in myapp.env; throws if the file
//                                        or a listed key is missing
//   tagged("demo")                       the name with "-<demoTag>" added when demoTag is set
//   workspacePath("personal.tasteFile")  a path setting, resolved from the workspace root
//   loadConfig()                         the whole parsed config
// Set VIDEOS_CONFIG to read another config file instead of config.local.json.
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const WORKSPACE = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
export const CONFIG_FILE = process.env.VIDEOS_CONFIG
  ? resolve(process.env.VIDEOS_CONFIG)
  : join(WORKSPACE, "config.local.json");
export const EXAMPLE_FILE = join(WORKSPACE, "config.example.json");
export const SECRETS_DIR = join(WORKSPACE, "_shared/auth/local");

// Paths in messages start at the workspace folder's name, such as videos/config.local.json.
const shown = (file) => {
  const inside = relative(dirname(WORKSPACE), file);
  return inside.startsWith("..") || isAbsolute(inside) ? file : inside;
};
const PLACEHOLDER = /<[^<>]+>/;

let cached;

/** The whole parsed config file. @returns {Record<string, any>} */
export function loadConfig() {
  if (cached) return cached;
  if (!existsSync(CONFIG_FILE)) {
    throw new Error(
      `Missing ${shown(CONFIG_FILE)}. Copy ${shown(EXAMPLE_FILE)} to ${basename(CONFIG_FILE)} and fill in your values.`,
    );
  }
  try {
    cached = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
  } catch (error) {
    throw new Error(`${shown(CONFIG_FILE)} isn't valid JSON: ${error.message}`);
  }
  return cached;
}

const findPlaceholder = (value) => {
  if (typeof value === "string") return PLACEHOLDER.test(value) ? value : null;
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) {
      const found = findPlaceholder(item);
      if (found) return found;
    }
  }
  return null;
};

/**
 * A config value by dotted key, such as "browser.chromeProfile".
 * @param {string} key
 * @param {any} [fallback] returned instead of an error when the value is missing or empty
 * @returns {any}
 */
export function setting(key, fallback) {
  let value = loadConfig();
  for (const part of key.split("."))
    value = value && typeof value === "object" ? value[part] : undefined;
  if (value === undefined || value === null || value === "") {
    if (fallback !== undefined) return fallback;
    throw new Error(
      `${shown(CONFIG_FILE)} has no value for "${key}". ${shown(EXAMPLE_FILE)} shows what it holds.`,
    );
  }
  const placeholder = findPlaceholder(value);
  if (placeholder)
    throw new Error(
      `"${key}" in ${shown(CONFIG_FILE)} still holds the example's placeholder ${placeholder.match(PLACEHOLDER)[0]}. Fill in your value.`,
    );
  return value;
}

/**
 * A path setting, such as "personal.tasteFile", resolved from the workspace root.
 * @param {string} key
 * @returns {string}
 */
export function workspacePath(key) {
  return resolve(WORKSPACE, setting(key));
}

/**
 * The name with the user's demoTag added, so people who share a demo environment keep their data apart.
 * With no demoTag it returns the name unchanged.
 * @param {string} name
 * @param {string} [separator]
 * @returns {string}
 */
export function tagged(name, separator = "-") {
  const tag = setting("demoTag", "");
  return tag ? `${name}${separator}${tag}` : name;
}

/**
 * The KEY=value pairs in _shared/auth/local/<name>.env. Values are never printed.
 * @param {string} name the file name without .env, such as "myapp"
 * @param {string[]} [required] keys that must have a value
 * @returns {Record<string, string>}
 */
export function secrets(name, required = []) {
  const file = join(SECRETS_DIR, `${name}.env`);
  if (!existsSync(file))
    throw new Error(
      `Missing ${shown(file)}. Create it from your terminal with KEY=value lines; never paste secrets into a chat.`,
    );
  const values = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z0-9_]+)=(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    )
      value = value.slice(1, -1);
    values[match[1]] = value;
  }
  for (const key of required) {
    if (!values[key]) throw new Error(`${key} is missing from ${shown(file)}`);
  }
  return values;
}
